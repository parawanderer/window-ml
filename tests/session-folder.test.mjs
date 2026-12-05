// session-folder.test.mjs — a session's own folder under a workspace's window-ml-files/ (src/shell/session-folder.ts):
// its name, the mount that makes it or mounts it again against a fake host, where its record is kept, and what the
// person is told (FILE_ATTACHMENTS.md, "One folder per session", H16).

import { test } from "node:test";
import assert from "node:assert/strict";
import { folderSlug, folderBaseName, mountSessionFolder, sessionFolders, hostMakesSessionFolders, FOLDER_KEY } from "../src/shell/session-folder.ts";
import { folderId6, folderRecordFits, FOLDER_SUFFIX_MAX } from "../src/archive/folder-record.ts";
import { HostError } from "../src/shell/host-protocol.ts";
import { SessionStore } from "../src/session/session-store.ts";

const WS = "/Users/p/git/proj";
const HELLO = { sessionFolders: true };
/** 2026-11-20 at noon, local time, so the date part does not depend on the zone the test runs in. */
const CREATED = new Date(2026, 10, 20, 12).getTime();

/**
 * A host that holds folders per workspace, answering `mount` as host slice 1 does: `create` makes the folder or is
 * `Exists`; a remount of a missing one is `FolderGone`; a malformed `uploads` is `BadRequest`; `create` read-only is
 * `EROFS`.
 */
function fakeHost({ dirs = [], readOnly = false } = {}) {
    const disk = new Set(dirs);
    const calls = [];
    return {
        calls, disk,
        async mount(a) {
            calls.push({ ...a });
            const base = { id: `m${calls.length}`, path: a.path, root: a.path, mode: a.mode, uploads: a.uploads ?? null };
            if (a.uploads === undefined) { if (a.create) throw new HostError("BadRequest", "create with no uploads"); return base; }
            if (!/^window-ml-files\/[^/\\\0]+$/.test(a.uploads) || /^window-ml-files\/\.+$/.test(a.uploads)) throw new HostError("BadRequest", "bad uploads");
            const key = `${a.path}/${a.uploads}`;
            if (a.create) {
                if (a.mode === "ro" || readOnly) throw new HostError("EROFS", "read-only");
                if (disk.has(key)) throw new HostError("Exists", `${a.uploads} already exists`);
                disk.add(key);
                return base;
            }
            if (!disk.has(key)) throw new HostError("FolderGone", `${a.uploads} is gone`);
            return base;
        },
    };
}

/** A world over in-memory stores: a saved-session store (or none), session storage, an index and the outputs. */
function world({ store = null, title = "Q3 sales", createdTs = CREATED, cuts = () => false, storage = new Map() } = {}) {
    const notes = [], logs = [];
    const titles = new Map();
    const w = {
        store,
        kept: { get: async (k) => storage.get(k), set: async (k, v) => { storage.set(k, v); }, remove: async (k) => { storage.delete(k); } },
        session: (hash) => ({ title: titles.has(hash) ? titles.get(hash) : title, createdTs }),
        scrubCuts: async (t) => cuts(t),
        note: (hash, text) => notes.push({ hash, text }),
        log: (hash, kind, path) => logs.push({ hash, kind, path }),
        now: () => CREATED,
    };
    return { w, f: sessionFolders(w), notes, logs, storage, titles };
}

/** A saved-session store over a backend in memory, holding the sessions `saved` names. */
async function savedStore(saved = [], rows = []) {
    const map = new Map(rows.map((r) => [r.hash, r]));
    const be = {
        rows: async () => [...map.values()].map((r) => structuredClone(r)),
        append: async (row) => { map.set(row.hash, structuredClone(row)); },
        events: async () => [], historyRange: async () => [], runMeta: async () => null, noteNsDropped: async () => {}, remove: async (hs) => { for (const h of hs) map.delete(h); },
    };
    const store = new SessionStore(be, { flushMs: 0 });
    for (const hash of saved) store.putSummary({ id: { runtime: "local", hash }, kind: "chat", status: "done", createdTs: CREATED, lastTs: CREATED, pendingApprovals: 0, saved: true });
    await store.flush();
    return { store, map, be };
}

// --- the name ---

test("the slug: lowercased, runs outside a-z0-9 one '-', trimmed, cut to 32 at a '-'", () => {
    assert.equal(folderSlug("Q3 sales"), "q3-sales");
    assert.equal(folderSlug("  --Hello,   World!!  "), "hello-world");
    assert.equal(folderSlug("Café über naïve"), "caf-ber-na-ve");
    assert.equal(folderSlug("../../etc/passwd"), "etc-passwd");
    assert.equal(folderSlug("!!!"), "");
    assert.equal(folderSlug(""), "");
    // 40 characters with a '-' at 30: cut there, not mid-word.
    assert.equal(folderSlug("abcdefghijklmnopqrstuvwxyz1234 abcdefghij"), "abcdefghijklmnopqrstuvwxyz1234");
    // A '-' at exactly 32: the cut keeps all 32.
    assert.equal(folderSlug(`${"a".repeat(32)} b`), "a".repeat(32));
    // No '-' inside the first 32: a hard cut at 32.
    assert.equal(folderSlug("x".repeat(50)), "x".repeat(32));
    for (const t of ["a/b", "a\\b", "a\0b", "‮abc", "a​b", "😀 smile", "x".repeat(200)]) {
        const s = folderSlug(t);
        assert.match(s, /^([a-z0-9]+(-[a-z0-9]+)*)?$/, t);
        assert.ok(s.length <= 32, t);
    }
});

test("id6: the session id's first six hex characters; an id that is not hex is lowercased and stripped first", () => {
    assert.equal(folderId6("7c41e2aa00ff00ff00ff00ff00ff00ff"), "7c41e2");
    assert.equal(folderId6("AbC_12x"), "abc12x");
    assert.equal(folderId6("abc12x"), "abc12x");
    assert.equal(folderId6("____"), "");
    assert.equal(folderId6("--..-"), "");
    assert.equal(folderId6("embed1a2b3c"), "embed1");
});

test("the base name: <date>-<slug>-<id6>, the date local, an empty part omitted with its '-'", () => {
    assert.equal(folderBaseName(CREATED, "q3-sales", "7c41e2aa"), "2026-11-20-q3-sales-7c41e2");
    assert.equal(folderBaseName(CREATED, "", "7c41e2aa"), "2026-11-20-7c41e2");
    assert.equal(folderBaseName(CREATED, "q3", "____"), "2026-11-20-q3");
    assert.equal(folderBaseName(new Date(2026, 0, 5, 23, 59).getTime(), "", "____"), "2026-01-05");
});

// --- a record read back from outside the live store (the archive, a month file, a backup) ---

test("folderRecordFits takes every name this session's base name and suffix rule make, and nothing else", () => {
    const h = "7c41e2aa";
    // Every name the worker can record for this session: each slug shape, no slug, and every suffix it tries.
    const bases = [folderBaseName(CREATED, "q3-sales", h), folderBaseName(CREATED, "", h), folderBaseName(CREATED, "a".repeat(32), h)];
    for (const base of bases) {
        assert.equal(folderRecordFits(h, { root: WS, name: base }), true, base);
        for (let n = 2; n <= FOLDER_SUFFIX_MAX; n++) assert.equal(folderRecordFits(h, { root: WS, name: `${base}-${n}` }), true, `${base}-${n}`);
    }
    // An id that is all digits: a suffix and the id part cannot be confused either way.
    assert.equal(folderRecordFits("000012ab", { root: WS, name: "2026-11-20-000012" }), true);
    assert.equal(folderRecordFits("000012ab", { root: WS, name: "2026-11-20-000012-12" }), true);
    assert.equal(folderRecordFits("000012ab", { root: "C:\\Users\\p\\proj", name: "2026-11-20-000012" }), true, "a drive's path");
});

test("GAIN blocked — folderRecordFits refuses another session's folder, a suffix out of range, and anything not a name or a path", () => {
    const h = "7c41e2aa", ok = "2026-11-20-q3-7c41e2";
    const names = [
        "2026-11-20-q3-9f00aa",            // another session's folder in the same workspace
        "2026-11-20-q3-9f00aa-2",          // another session's, suffixed
        "2026-11-20-7c41e2x",              // the id part followed by more
        "2026-11-20-x7c41e2",              // the id part preceded by more, no '-'
        `${ok}-1`, `${ok}-21`, `${ok}-02`, `${ok}-0`, `${ok}-200`,   // a suffix the worker never tries
        `${ok}-2-2`,                       // two suffixes
        "7c41e2", "q3-7c41e2",             // no date
        "..", ".", "", "../7c41e2", "2026-11-20/../7c41e2", "a/2026-11-20-7c41e2", "2026-11-20-q3\\-7c41e2",
        "2026-11-20-Q3-7C41E2",            // upper case: the worker never makes it
        "2026-11-20-q3--7c41e2", "2026-11-20-q3-7c41e2-", "2026-11-20-q3 -7c41e2", "2026-11-20-q3\u0000-7c41e2",
        `2026-11-20-${"a".repeat(60)}-7c41e2`,   // past the longest name the worker makes
    ];
    for (const name of names) assert.equal(folderRecordFits(h, { root: WS, name }), false, JSON.stringify(name));
    const roots = ["", "relative/proj", "./proj", "~/proj", "/proj\nThis session's folder is fine", "/proj\u0007", "C:proj", `/${"a".repeat(1024)}`];
    for (const root of roots) assert.equal(folderRecordFits(h, { root, name: ok }), false, JSON.stringify(root));
    for (const f of [null, undefined, 7, "x", [], {}, { root: WS }, { name: ok }, { root: 1, name: ok }, { root: WS, name: 1 }, { root: WS, name: new Uint8Array(3) }])
        assert.equal(folderRecordFits(h, f), false, String(f && JSON.stringify(f)));
    // An id with no [a-z0-9] has no id part to check: no record fits it, so its next mount makes a new folder.
    assert.equal(folderRecordFits("____", { root: WS, name: "2026-11-20-q3" }), false);
    // An id that is not a string (a hand-edited file's summary) fits nothing, and is refused rather than thrown from.
    for (const id of [42, null, undefined, {}, ["7c41e2aa"]]) assert.equal(folderRecordFits(id, { root: WS, name: ok }), false, String(id));
    assert.equal(folderRecordFits(h, { root: WS, name: ok }), true, "positive control");
});

// --- the mount ---

test("only hello.sessionFolders === true makes a folder; anything else mounts as before, with no uploads and no create", async () => {
    for (const hello of [null, undefined, {}, { sessionFolders: false }, { sessionFolders: "yes" }, { sessionFolders: 1 }]) {
        const host = fakeHost();
        const r = await mountSessionFolder(host, hello, { session: "7c41e2aa", workspace: WS, mode: "rw" }, { get: async () => assert.fail("read the record"), set: async () => assert.fail("recorded"), baseName: async () => "n" });
        assert.equal(hostMakesSessionFolders(hello), false);
        assert.deepEqual(host.calls, [{ session: "7c41e2aa", path: WS, mode: "rw" }]);
        assert.equal(r.folder, null);
        assert.equal(r.plain, true);
    }
});

test("no record: create, then the record is the name the host answered with", async () => {
    const host = fakeHost();
    const { f, logs, notes } = world();
    const r = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    assert.deepEqual(host.calls, [{ session: "7c41e2aa", path: WS, mode: "rw", uploads: "window-ml-files/2026-11-20-q3-sales-7c41e2", create: true }]);
    assert.deepEqual(r.folder, { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
    assert.equal(r.made, true);
    assert.deepEqual(await f.get("7c41e2aa"), { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
    assert.deepEqual(logs, [{ hash: "7c41e2aa", kind: "folder-made", path: `${WS}/window-ml-files/2026-11-20-q3-sales-7c41e2` }]);
    assert.deepEqual(notes, []);
});

test("a record: a remount with no create, and nothing new recorded or said", async () => {
    const host = fakeHost();
    const { f, logs, notes } = world();
    await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    host.calls.length = 0; logs.length = 0;
    const r = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    assert.deepEqual(host.calls, [{ session: "7c41e2aa", path: WS, mode: "rw", uploads: "window-ml-files/2026-11-20-q3-sales-7c41e2" }]);
    assert.equal(r.made, undefined);
    assert.deepEqual(logs, []);
    assert.deepEqual(notes, []);
});

test("a rename after the folder was made changes nothing on disk: the remount names the recorded folder", async () => {
    const host = fakeHost();
    const { f, titles } = world();
    await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    titles.set("7c41e2aa", "Something else entirely");
    host.calls.length = 0;
    await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    assert.equal(host.calls[0].uploads, "window-ml-files/2026-11-20-q3-sales-7c41e2");
});

test("Exists takes the next suffix, -2 to -20, and records it; past -20 it fails naming the names tried", async () => {
    const base = "2026-11-20-q3-sales-7c41e2";
    const host = fakeHost({ dirs: [`${WS}/window-ml-files/${base}`, `${WS}/window-ml-files/${base}-2`] });
    const { f } = world();
    const r = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    assert.deepEqual(host.calls.map((c) => c.uploads), [base, `${base}-2`, `${base}-3`].map((n) => `window-ml-files/${n}`));
    assert.ok(host.calls.every((c) => c.create === true));
    assert.deepEqual(r.folder, { root: WS, name: `${base}-3` });

    const full = fakeHost({ dirs: [base, ...Array.from({ length: FOLDER_SUFFIX_MAX - 1 }, (_, i) => `${base}-${i + 2}`)].map((n) => `${WS}/window-ml-files/${n}`) });
    const w2 = world();
    await assert.rejects(w2.f.mount(full, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" }), (e) => {
        assert.ok(e instanceof HostError);
        assert.equal(e.code, "Exists");
        assert.equal(e.message, `No free folder name for this session under ${WS}/window-ml-files (tried ${base} to ${base}-20).`);
        return true;
    });
    assert.equal(full.calls.length, FOLDER_SUFFIX_MAX);
    assert.equal(await w2.f.get("7c41e2aa"), null);
});

test("two ids that collapse to one id6 end in two folders, each recording the one the host made", async () => {
    const host = fakeHost();
    const { f } = world({ title: "" });
    const a = await f.mount(host, HELLO, { session: "AbC_12x", workspace: WS, mode: "rw" , startedBy: "person" });
    const b = await f.mount(host, HELLO, { session: "abc12x", workspace: WS, mode: "rw" , startedBy: "person" });
    assert.equal(a.folder.name, "2026-11-20-abc12x");
    assert.equal(b.folder.name, "2026-11-20-abc12x-2");
    assert.deepEqual(await f.get("AbC_12x"), a.folder);
    assert.deepEqual(await f.get("abc12x"), b.folder);
});

test("FolderGone: a new folder is made and recorded, the spec's line is said once, and the run log has both records", async () => {
    const host = fakeHost();
    const { f, notes, logs } = world();
    await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    host.disk.clear();   // the person moved it in Finder
    logs.length = 0;
    const r = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    assert.deepEqual(r.gone, { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
    assert.equal(r.made, true);
    // The old name is free again on disk, so the new folder takes it: the record says which folder is the session's.
    assert.deepEqual(r.folder, { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
    assert.deepEqual(notes, [{ hash: "7c41e2aa", text: `This session's folder 2026-11-20-q3-sales-7c41e2 is gone from ${WS}/window-ml-files; a new one was made.` }]);
    assert.deepEqual(logs.map((l) => l.kind), ["folder-gone", "folder-made"]);
    assert.equal(logs[0].path, `${WS}/window-ml-files/2026-11-20-q3-sales-7c41e2`);
});

test("read-only: never a create; with no record no folder, and a gone one is said and made at the next read-write mount", async () => {
    const host = fakeHost();
    const { f, notes } = world();
    const r = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "ro" , startedBy: "person" });
    assert.deepEqual(host.calls, [{ session: "7c41e2aa", path: WS, mode: "ro" }]);
    assert.equal(r.folder, null);
    assert.equal(await f.get("7c41e2aa"), null);

    await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    host.disk.clear(); host.calls.length = 0;
    const g = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "ro" , startedBy: "person" });
    assert.ok(host.calls.every((c) => !c.create));
    assert.equal(g.folder, null);
    assert.deepEqual(g.gone, { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
    assert.equal(notes.at(-1).text, `This session's folder 2026-11-20-q3-sales-7c41e2 is gone from ${WS}/window-ml-files; a new one is made at the next read-write mount.`);
    assert.deepEqual(await f.get("7c41e2aa"), { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
});

test("EROFS on a read-only remount (a missing attached/ or agent/ it cannot remake): no folder this time, and the record stays", async () => {
    const host = fakeHost();
    const { f, notes } = world();
    await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    const remount = host.mount;
    host.mount = async (a) => { if (a.mode === "ro" && a.uploads) { host.calls.push({ ...a }); throw new HostError("EROFS", "agent/ is missing"); } return remount(a); };
    host.calls.length = 0;
    const r = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "ro" , startedBy: "person" });
    assert.deepEqual(host.calls, [{ session: "7c41e2aa", path: WS, mode: "ro", uploads: "window-ml-files/2026-11-20-q3-sales-7c41e2" }, { session: "7c41e2aa", path: WS, mode: "ro" }]);
    assert.equal(r.folder, null);
    assert.deepEqual(await f.get("7c41e2aa"), { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
    assert.deepEqual(notes, []);
    // A read-write EROFS is not this case: it passes through.
    host.mount = async () => { throw new HostError("EROFS", "read-only file system"); };
    await assert.rejects(f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" }), (e) => e.code === "EROFS");
});

test("EROFS on a create (the host holds the workspace read-only): no folder, /files stays the browser copy, nothing recorded", async () => {
    const host = fakeHost({ readOnly: true });
    const { f, logs } = world();
    const r = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    assert.equal(r.folder, null);
    assert.equal(r.plain, true);
    assert.deepEqual(host.calls.at(-1), { session: "7c41e2aa", path: WS, mode: "rw" });
    assert.equal(await f.get("7c41e2aa"), null);
    assert.deepEqual(logs, []);
});

test("a folder recorded in another workspace: that workspace mounts with no uploads, and one line says where the folder is", async () => {
    const host = fakeHost();
    const { f, notes } = world();
    await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    host.calls.length = 0;
    const other = "/Users/p/git/other";
    const r = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: other, mode: "rw" , startedBy: "person" });
    await f.mount(host, HELLO, { session: "7c41e2aa", workspace: other, mode: "rw" , startedBy: "person" });
    assert.deepEqual(host.calls, [{ session: "7c41e2aa", path: other, mode: "rw" }, { session: "7c41e2aa", path: other, mode: "rw" }]);
    assert.equal(r.folder, null);
    assert.deepEqual(r.elsewhere, { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
    assert.deepEqual(notes, [{ hash: "7c41e2aa", text: `This session's folder is ${WS}/window-ml-files/2026-11-20-q3-sales-7c41e2; in ${other}, /files is the browser copy, not a folder on disk.` }]);
    assert.deepEqual(await f.get("7c41e2aa"), { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
});

test("a run a page started, or anything but startedBy 'person': no mount call, no record read or written, even for an id with a folder", async () => {
    const storage = new Map([[FOLDER_KEY("7c41e2aa"), { root: WS, name: "2026-11-20-q3-sales-7c41e2" }]]);
    for (const startedBy of ["page", undefined, "Person", true, null]) {
        const host = fakeHost({ dirs: [`${WS}/window-ml-files/2026-11-20-q3-sales-7c41e2`] });
        const reads = [];
        const { w, notes, logs } = world({ storage });
        const get = w.kept.get;
        w.kept.get = async (k) => { reads.push(k); return get(k); };
        const r = await sessionFolders(w).mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw", startedBy });
        assert.deepEqual(r, { mount: null, folder: null, pageStarted: true }, String(startedBy));
        assert.deepEqual(host.calls, []);
        assert.deepEqual(notes, []);
        assert.deepEqual(logs, []);
        assert.equal(reads.length, 0);
    }
    assert.deepEqual([...storage.keys()], [FOLDER_KEY("7c41e2aa")]);
    // The same id for a run the person started mounts the recorded folder.
    const host = fakeHost({ dirs: [`${WS}/window-ml-files/2026-11-20-q3-sales-7c41e2`] });
    const r = await world({ storage }).f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw", startedBy: "person" });
    assert.deepEqual(r.folder, { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
    assert.deepEqual(host.calls, [{ session: "7c41e2aa", path: WS, mode: "rw", uploads: "window-ml-files/2026-11-20-q3-sales-7c41e2" }]);
});

test("every other refusal passes through and records nothing", async () => {
    for (const code of ["MountRefused", "BadRequest", "OutsideRoots", "Disconnected"]) {
        const host = { mount: async () => { throw new HostError(code, "no"); } };
        const { f, logs } = world();
        await assert.rejects(f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" }), (e) => e.code === code);
        assert.equal(await f.get("7c41e2aa"), null);
        assert.deepEqual(logs, []);
    }
});

// --- the title and the scrub ---

test("a title the registry scrub cuts gives no slug, and so does a scrub that cannot say", async () => {
    for (const cuts of [() => true, () => { throw new Error("registry unreadable"); }]) {
        const host = fakeHost();
        const { f } = world({ title: "deploy with sk-live-abc", cuts });
        const r = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
        assert.equal(r.folder.name, "2026-11-20-7c41e2");
        assert.ok(host.calls.every((c) => !/sk-live|deploy/.test(JSON.stringify(c))));
    }
});

test("no title yet: the name has no slug", async () => {
    const host = fakeHost();
    const { f } = world({ title: null });
    assert.equal((await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" })).folder.name, "2026-11-20-7c41e2");
});

// --- where the record is kept ---

test("an unsaved session's folder is kept in session storage: a worker evicted between two mounts sends no create the second time", async () => {
    const storage = new Map();
    const host = fakeHost();
    await world({ storage }).f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    assert.deepEqual(storage.get(FOLDER_KEY("7c41e2aa")), { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
    host.calls.length = 0;
    // A new worker: new instance, same session storage.
    const r = await world({ storage }).f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    assert.deepEqual(host.calls, [{ session: "7c41e2aa", path: WS, mode: "rw", uploads: "window-ml-files/2026-11-20-q3-sales-7c41e2" }]);
    assert.equal(r.made, undefined);
});

test("a saved session's folder is on its row, survives a new store over the same disk, and is not in session storage", async () => {
    const { store, be, map } = await savedStore(["7c41e2aa"]);
    const { f, storage } = world({ store });
    await f.mount(fakeHost(), HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    await store.flush();
    assert.deepEqual(map.get("7c41e2aa").folder, { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
    assert.equal(storage.size, 0);
    const again = new SessionStore(be, { flushMs: 0 });
    assert.deepEqual(await again.folder("7c41e2aa"), { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
    // Never on the summary a client reads.
    assert.equal("folder" in map.get("7c41e2aa").summary, false);
});

test("an unsaved session saved later: the row takes the kept folder, session storage lets it go, and the row wins after", async () => {
    const storage = new Map([[FOLDER_KEY("7c41e2aa"), { root: WS, name: "2026-11-20-q3-sales-7c41e2" }]]);
    const { store, map } = await savedStore(["7c41e2aa"]);
    const { f } = world({ store, storage });
    assert.deepEqual(await f.get("7c41e2aa"), { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
    await store.flush();
    assert.deepEqual(map.get("7c41e2aa").folder, { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
    assert.equal(storage.has(FOLDER_KEY("7c41e2aa")), false);
    storage.set(FOLDER_KEY("7c41e2aa"), { root: WS, name: "other" });
    assert.deepEqual(await f.get("7c41e2aa"), { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
});

test("a kept value that is not a folder reads as none", async () => {
    for (const v of [null, "x", 3, {}, { root: WS }, { name: "n" }, { root: "", name: "n" }, { root: WS, name: 4 }]) {
        const { f } = world({ storage: new Map([[FOLDER_KEY("h"), v]]) });
        assert.equal(await f.get("h"), null);
    }
});

test("setFolder on a session the store does not hold is refused, so the caller keeps it elsewhere", async () => {
    const { store } = await savedStore([]);
    assert.equal(await store.setFolder("nope", { root: WS, name: "n" }), false);
    assert.equal(await store.folder("nope"), null);
});

// --- the upgrade ---

test("UPGRADE: a row saved before the field existed reads as never mounted, and its first mount makes and records the folder", async () => {
    const old = { hash: "7c41e2aa", summary: { id: { runtime: "local", hash: "7c41e2aa" }, kind: "chat", status: "done", title: "Q3 sales", createdTs: CREATED, lastTs: CREATED, pendingApprovals: 0, saved: true }, lastTs: CREATED, createdTs: CREATED, bytes: 10, count: 1, form: 2 };
    const { store, map } = await savedStore([], [old]);
    assert.equal(await store.folder("7c41e2aa"), null);
    const host = fakeHost();
    const { f } = world({ store });
    await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    assert.deepEqual(host.calls, [{ session: "7c41e2aa", path: WS, mode: "rw", uploads: "window-ml-files/2026-11-20-q3-sales-7c41e2", create: true }]);
    await store.flush();
    assert.deepEqual(map.get("7c41e2aa").folder, { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
    assert.equal(map.get("7c41e2aa").bytes, 10);
    assert.equal(map.get("7c41e2aa").count, 1);
});

test("UPGRADE: an old row renamed since it was made is named from the title at the first mount", async () => {
    const old = { hash: "7c41e2aa", summary: { id: { runtime: "local", hash: "7c41e2aa" }, kind: "chat", status: "done", title: "First name", renamed: true, createdTs: CREATED, lastTs: CREATED, pendingApprovals: 0, saved: true }, lastTs: CREATED, createdTs: CREATED, bytes: 1, count: 1, form: 2 };
    const { store } = await savedStore([], [old]);
    const { f, titles } = world({ store });
    titles.set("7c41e2aa", "Renamed later");
    const r = await f.mount(fakeHost(), HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    assert.equal(r.folder.name, "2026-11-20-renamed-later-7c41e2");
});

// --- archived and brought back ---

test("an archived session brought back keeps its record, so its next mount is the same folder: no -2, nothing made", async () => {
    const { store } = await savedStore(["7c41e2aa"]);
    const host = fakeHost();
    const { f } = world({ store });
    await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    await store.flush();
    // The archive's put carries the row's folder beside the summary, events and history (sw-sessions.ts), and
    // unarchive hands it to restoreSession.
    const kept = await store.folder("7c41e2aa");
    assert.deepEqual(kept, { root: WS, name: "2026-11-20-q3-sales-7c41e2" });
    await store.forget(["7c41e2aa"]);
    await store.restoreSession({ id: { runtime: "local", hash: "7c41e2aa" }, kind: "chat", status: "done", createdTs: CREATED, lastTs: CREATED, pendingApprovals: 0, saved: true }, [], null, CREATED, kept);
    await store.flush();
    const made = host.calls.filter((c) => c.create).length;
    const r = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    assert.equal(r.folder.name, "2026-11-20-q3-sales-7c41e2");
    assert.equal(host.calls.filter((c) => c.create).length, made, "the remount makes nothing");
    assert.ok(![...host.disk].some((d) => d.endsWith("-7c41e2-2")));
});

test("LIMIT: a session archived by a build before the archive carried the record has none, so its next mount makes <name>-2 and the old folder stays", async () => {
    const { store } = await savedStore(["7c41e2aa"]);
    const host = fakeHost();
    const { f } = world({ store });
    await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    await store.flush();
    await store.forget(["7c41e2aa"]);
    await store.restoreSession({ id: { runtime: "local", hash: "7c41e2aa" }, kind: "chat", status: "done", createdTs: CREATED, lastTs: CREATED, pendingApprovals: 0, saved: true }, [], null, CREATED);
    const r = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw" , startedBy: "person" });
    assert.equal(r.folder.name, "2026-11-20-q3-sales-7c41e2-2");
    assert.ok(host.disk.has(`${WS}/window-ml-files/2026-11-20-q3-sales-7c41e2`));
});

test("one folder, one session: a session brought back with a folder a live session records comes back with none; with no other holder it keeps its own", async () => {
    const sum = (hash) => ({ id: { runtime: "local", hash }, kind: "chat", status: "done", createdTs: CREATED, lastTs: CREATED, pendingApprovals: 0, saved: true });
    const A = { root: WS, name: "2026-11-20-q3-sales-7c41e2" }, A2 = { root: WS, name: "2026-11-20-q3-sales-7c41e2-2" };
    const { store } = await savedStore(["7c41e2aa"]);
    await store.setFolder("7c41e2aa", A);
    await store.restoreSession(sum("7c41e2bb"), [], null, CREATED, A);
    assert.equal(await store.folder("7c41e2bb"), null, "another session's recorded folder is not taken");
    assert.deepEqual(await store.folder("7c41e2aa"), A, "the live session's own record stands");
    // The honest pair: two ids sharing an id6 hold two names, and each comes back with its own.
    await store.forget(["7c41e2bb"]);
    await store.restoreSession(sum("7c41e2bb"), [], null, CREATED, A2);
    assert.deepEqual(await store.folder("7c41e2bb"), A2);
    // The same folder under another workspace is another folder.
    await store.restoreSession(sum("7c41e2cc"), [], null, CREATED, { root: "/Users/p/git/other", name: A.name });
    assert.deepEqual(await store.folder("7c41e2cc"), { root: "/Users/p/git/other", name: A.name });
});
