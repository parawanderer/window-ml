// redteam-session-folder.test.mjs — ADVERSARIAL: a session's own folder under a workspace's `window-ml-files/`
// (src/shell/session-folder.ts, src/sw/sw-session-folder.ts) as a hostile page, a hostile title and a hostile session id
// would have it. FILE_ATTACHMENTS.md, "One folder per session" and H16; the slice's own rows, which say what the folder
// DOES, are tests/session-folder.test.mjs.
//
// What this file holds the folder to, from the attacker's side:
//   1. A page cannot make, name, mount or read one: no page-started or relayed message type reaches the mount, and the
//      worker's binding has no importer on the message path at all (enumerated from page-relay.ts and src, not sampled).
//   2. A hostile session TITLE shapes nothing: every name the worker sends the host is ONE component of letters, digits
//      and `-`, and the host's own uploads regex is never something the extension makes it enforce.
//   3. A hostile session ID (a page chooses its run's id: run-payload-check.ts admits `[A-Za-z0-9_.-]{1,128}`) is
//      reduced to `[a-z0-9]{0,6}` in the name and never escapes the storage key's prefix; two ids that collapse to one
//      id6 stay two sessions (different record, different key), and a name the host renamed is the name recorded.
//   4. A registered secret's value in the title reaches no name, mount argument, stored record, note or run-log record —
//      measured with the real `forModel`, not a stub.
//   5. The folder's storage key has two homes and no page-started type writes it; GET_CONFIG carries no folder.
//   6. Who started the run. The session's IDENTITY is its hash and a page may choose its run's hash, so the rule lives in
//      the function: `startedBy` is required, and anything but "person" mounts nothing and reads no record — kept or on
//      the saved row — for a run whose id names a folder. The worker's fact, `runStartedBy`, says "person" only for a run
//      the worker minted, and "page" for a page's own run, a run handed over from one, and an id it does not know.
//      The mount it guards, `mountSessionFolder`, is unchanged and trusts its caller: the gate, not the record, is the
//      defence.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { jsonResponse, loadBackground } from "./helpers.js";
import { HANDLE_MAP, PAGE_STARTED_TYPES } from "../src/page-relay.ts";
import { folderBaseName, folderId6, FOLDER_KEY, mountSessionFolder, sessionFolders, SESSIONS_DIR } from "../src/shell/session-folder.ts";
import { HostError } from "../src/shell/host-protocol.ts";

const WS = "/Users/p/git/proj";
const HELLO = { sessionFolders: true };
const CREATED = new Date(2026, 10, 20, 12).getTime();
/** The host's rule for `uploads` (window-ml-host's arg check; the fake in tests/session-folder.test.mjs restates it). */
const UPLOADS_OK = /^window-ml-files\/[^/\\\0]+$/;
const NAME_OK = /^[0-9a-z-]+$/;
const baseConfig = (o = {}) => ({ chatUrl: "http://host/api/chat/completions", apiKey: "sk-SECRET-KEY", model: "default-model", apiFormat: "openai", ocrModel: "", ...o });
const hostilePage = (id = 9, url = "https://evil.example/attack") => ({ tab: { id, url }, url });
const tick = () => new Promise((r) => setTimeout(r, 5));

/** Send `type` from `sender` with a payload every handler accepts as a shape, and report what reached the host. */
async function attempt(bg, type, sender) {
    return bg.send({ type, payload: { messages: [{ role: "user", content: "hi" }], url: "https://example.com/", runId: "run-x" }, requestId: "r1", event: { kind: "chat", id: "x", ts: 1, session: { hash: "x", turn: 0 } } }, sender);
}

/**
 * The host the worker sees, answering `mount` like host slice 1 does. `create` makes the folder or is `Exists`; a remount
 * of a missing one is `FolderGone`; a malformed `uploads` is `BadRequest`; `create` read-only is `EROFS`.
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
            if (!UPLOADS_OK.test(a.uploads) || /^window-ml-files\/\.+$/.test(a.uploads)) throw new HostError("BadRequest", "bad uploads");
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

/** A world over in-memory stores, as the worker binds one (sw-session-folder.ts): the index's title, the scrub, the two outputs. */
function world({ store = null, title = "Q3 sales", createdTs = CREATED, cuts = () => false, storage = new Map() } = {}) {
    const notes = [], logs = [];
    const w = {
        store: store && { folder: (h) => store.folder(h), setFolder: (h, f) => store.setFolder(h, f) },
        kept: { get: async (k) => storage.get(k), set: async (k, v) => { storage.set(k, v); }, remove: async (k) => { storage.delete(k); } },
        session: () => ({ title, createdTs }),
        scrubCuts: async (t) => cuts(t),
        note: (hash, text) => notes.push({ hash, text }),
        log: (hash, kind, path) => logs.push({ hash, kind, path }),
        now: () => CREATED,
    };
    return { w, f: sessionFolders(w), notes, logs, storage };
}

/** A `mount` this file's own assertions can call: one that names what it was asked, and never touches a disk. */
const renamingHost = (answers) => {
    const calls = [];
    return { calls, mount: async (a) => { calls.push({ ...a }); return { id: `m${calls.length}`, path: a.path, root: a.path, mode: a.mode, uploads: answers(a) }; } };
};

// --- 1. reach: nothing a page sends makes, names, mounts or reads a session folder ---

test("GAIN blocked — no page-started or relayed message type names a mount or a session folder", () => {
    assert.ok(PAGE_STARTED_TYPES.size >= 30, `enumerated ${PAGE_STARTED_TYPES.size} page-started types — the relay list was not read`);
    const named = [...Object.keys(HANDLE_MAP), ...PAGE_STARTED_TYPES];
    for (const t of named) assert.doesNotMatch(t, /MOUNT|FOLDER|UPLOADS/, `${t} names the mount path; this list and what a page gets from it must be re-read`);
    // The one shape a folder would arrive in on this wire, checked where it would be read rather than by name.
    for (const e of Object.values(HANDLE_MAP)) assert.notEqual(e?.type, "MOUNT");
});

test("GAIN blocked — the worker's session-folder binding has no importer on any message path", () => {
    // The binding is the worker's only route to a mount that carries a folder. An importer added here is the moment a
    // page-started type could reach it: name it below, and assert below it what a page still cannot do.
    assert.deepEqual(srcFilesImporting(/from\s+"[^"]*sw-session-folder"/), []);
});

test("GAIN blocked — EVERY page-started message type, approved origin or not, mounts nothing and records no folder", async () => {
    const extensionPage = { id: "test", url: "chrome-extension://test/sidebar.html" };
    for (const [label, local, sender] of [
        ["unapproved", {}, hostilePage()],
        ["approved", { ml_site_always: ["https://evil.example"] }, hostilePage()],
    ]) {
        const host = spyHost();
        // ml.sh is ON, so the worker keeps a live port whose hello ALSO offers mounts and session folders: a mount the
        // worker decided to make would be one call on this same connection.
        const bg = loadBackground({ config: baseConfig({ shellEnabled: true, shellRoots: ["/w/proj"] }), siteGate: true, local, onNative: host.onNative, onFetch: () => jsonResponse({ choices: [{ message: { content: "ok" } }] }) });
        await bg.send({ type: "SHELL_STATUS", payload: { refresh: true } }, extensionPage);
        await tick();
        assert.ok(host.calls.some((c) => c.call === "hello"), `${label}: positive control: the port is live`);
        for (const type of PAGE_STARTED_TYPES) await attempt(bg, type, sender);
        await tick();
        assert.deepEqual(host.calls.filter((c) => /^(mount|unmount|stat|list)$/.test(c.call)), [], `${label}: a page-started type reached the mount calls`);
        assert.deepEqual(folderKeys(bg.sessionStore), [], `${label}: a page-started type wrote an unsaved session's folder`);
        assert.deepEqual(folderKeys(bg.localStore), [], `${label}: a page-started type wrote a folder to local storage`);
    }
});

// --- 2. the name: a hostile title shapes nothing ---

test("GAIN blocked — a hostile title never escapes the uploads name rule, and never the one component", async () => {
    const titles = [
        "/", "\\", "..", ".", "../../../etc/passwd", "a/b/c", "a\\b", "a\0b", "\u202eabc", "x".repeat(200),
        "%2F..%2Fetc", "%00", "window-ml-files", "window-ml-files/x", "..\\..\\windows\\system32",
        "2026-11-20-q3-sales-7c41e2",   // a title that already looks like a folder of this session's
        "İstanbul", "K", "ẞ", "😀😀", "\u0000", "\ufeff",
    ];
    for (const title of titles) {
        const host = fakeHost();
        const { f } = world({ title });
        const r = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw", startedBy: "person" });
        const sent = host.calls.filter((c) => c.uploads !== undefined);
        assert.equal(sent.length, 1, `title ${JSON.stringify(title)}: one create, got ${sent.length}`);
        const uploads = sent[0].uploads;
        assert.match(uploads, UPLOADS_OK, `title ${JSON.stringify(title)}: ${uploads}`);
        assert.equal(uploads.split("/").length, 2, `title ${JSON.stringify(title)}: more than one component — ${uploads}`);
        assert.notEqual(uploads.split("/")[1], ".", `title ${JSON.stringify(title)}: the uploads folder is the directory itself`);
        assert.notEqual(uploads.split("/")[1], "..", `title ${JSON.stringify(title)}: the uploads folder escapes upward`);
        assert.ok(uploads.length <= 255, `title ${JSON.stringify(title)}: ${uploads.length} bytes in one name`);
        assert.match(r.folder.name, NAME_OK, `title ${JSON.stringify(title)}: the name has a character the design does not need — ${r.folder.name}`);
        // Always the date and the id: a title can add text, never remove what tells two folders apart.
        assert.ok(r.folder.name.startsWith(`${folderBaseName(CREATED, "", "7c41e2aa").slice(0, 10)}-`), `title ${JSON.stringify(title)}: no date — ${r.folder.name}`);
        assert.ok(r.folder.name.endsWith("-7c41e2"), `title ${JSON.stringify(title)}: the id is not the last part — ${r.folder.name}`);
    }
});

// --- 3. the id: a page chooses it, so it is the part that must not shape anything ---

test("GAIN blocked — a hostile session id is reduced to [a-z0-9]{0,6} in the name, and never escapes the kept record's key", async () => {
    const ids = ["7c41e2aa00ff", "AbC_12x", "abc12x", "..", ".", "____", "-", "_", "a.b", "a-b_c.9", "0", "zzzzzzz", "x".repeat(128), "İ", "…", "%2F", "\0", "..\\.."];
    for (const id of ids) {
        assert.match(folderId6(id), /^[a-z0-9]{0,6}$/, `id ${JSON.stringify(id)}: ${folderId6(id)}`);
        assert.equal(FOLDER_KEY(id), `ml_session_folder:${id}`, `id ${JSON.stringify(id)}: the key is not the literal prefix and the id`);
        assert.ok(FOLDER_KEY(id).startsWith("ml_session_folder:"), `id ${JSON.stringify(id)}: the key left its prefix`);
        const host = fakeHost();
        const { f } = world({ title: "Q3 sales" });
        const r = await f.mount(host, HELLO, { session: id, workspace: WS, mode: "rw", startedBy: "person" });
        assert.match(r.folder.name, NAME_OK, `id ${JSON.stringify(id)}: ${r.folder.name}`);
        assert.match(host.calls[0].uploads, UPLOADS_OK, `id ${JSON.stringify(id)}: ${host.calls[0].uploads}`);
    }
    // Distinct ids, distinct keys: the id6 collision is what makes two folders, never what shares one record.
    assert.notEqual(FOLDER_KEY("AbC_12x"), FOLDER_KEY("abc12x"));
    assert.notEqual(FOLDER_KEY(".."), FOLDER_KEY(""));
});

test("two ids a page picks to collide end in two folders, each recording the one the host made", async () => {
    const host = fakeHost();
    const { f } = world({ title: "" });
    const a = await f.mount(host, HELLO, { session: "AbC_12x", workspace: WS, mode: "rw", startedBy: "person" });
    const b = await f.mount(host, HELLO, { session: "abc12x", workspace: WS, mode: "rw", startedBy: "person" });
    assert.notEqual(a.folder.name, b.folder.name, "the second session took the first one's folder");
    assert.equal(a.folder.name, folderBaseName(CREATED, "", "AbC_12x"));
    assert.equal(b.folder.name, `${folderBaseName(CREATED, "", "abc12x")}-2`);
    assert.deepEqual(await f.get("AbC_12x"), a.folder);
    assert.deepEqual(await f.get("abc12x"), b.folder);
});

test("the name recorded is the host's answer, and the next mount follows that answer — never the title or the name tried", async () => {
    const host = renamingHost((a) => (a.create ? `${SESSIONS_DIR}/host-chose-this` : a.uploads));
    const { f } = world({ title: "Q3 sales" });
    const r = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw", startedBy: "person" });
    assert.equal(r.folder.name, "host-chose-this", "the record is not what the host answered");
    assert.deepEqual(await f.get("7c41e2aa"), { root: WS, name: "host-chose-this" });
    assert.equal(host.calls[0].create, true, "positive control: the rename came from a create");
    host.calls.length = 0;
    await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw", startedBy: "person" });
    assert.deepEqual(host.calls, [{ session: "7c41e2aa", path: WS, mode: "rw", uploads: `${SESSIONS_DIR}/host-chose-this` }], "the remount did not name the recorded folder");
});

// --- 4. the scrub: a registered value in the title reaches no name, argument, record or line ---

test("GAIN blocked — a registered secret in the title reaches no folder name, mount argument, stored record, note or run-log record", async () => {
    installWorkerChrome();
    const { forModel } = await import("../src/sw/sw-scrub.ts");
    const { _setRegistryForTest } = await import("../src/sw/sw-secret-registry.ts");
    const VALUE = "SESSION-FOLDER-SECRET-5c31-8ab";
    const FRONT = VALUE.slice(0, 10);
    const NAME = "SESSION_TOKEN";
    _setRegistryForTest([{ name: NAME, value: VALUE }]);
    const cuts = async (t) => (await forModel(t)).changed;
    try {
        // The control: the scrub DOES see the value in the title, so a slug left in the name would be a leak.
        assert.equal(await cuts(`Plan the deploy with ${VALUE}`), true, "positive control: the registry scrub does not see the value");
        for (const title of [`Plan the deploy with ${VALUE}`, VALUE, `${VALUE} and more`, `[REDACTED:${NAME}] ${VALUE}`]) {
            const host = fakeHost();
            const { f, notes, logs, storage } = world({ title, cuts });
            await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw", startedBy: "person" });
            assert.equal((await f.get("7c41e2aa")).name, folderBaseName(CREATED, "", "7c41e2aa"), "the title's slug survived the scrub's cut");
            const seen = [JSON.stringify(host.calls), JSON.stringify([...storage.entries()]), JSON.stringify(notes), JSON.stringify(logs)];
            for (const [i, s] of seen.entries()) {
                for (const leak of [VALUE, FRONT]) assert.ok(!s.includes(leak), `title ${JSON.stringify(title)}: ${["mount calls", "kept record", "notes", "run-log records"][i]} carry ${JSON.stringify(leak)} — ${s}`);
            }
        }
        // A title the scrub already redacted (the row's title is scrubbed before it is stored): its slug may name the
        // SECRET'S NAME, which the model reads anyway, never its value.
        const redacted = world({ title: `[REDACTED:${NAME}] plan`, cuts });
        await redacted.f.mount(fakeHost(), HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw", startedBy: "person" });
        assert.match((await redacted.f.get("7c41e2aa")).name, /redacted-session-token/, "the already-redacted title's text is the slug, not the value");
        assert.ok(!(await redacted.f.get("7c41e2aa")).name.includes(VALUE));
    } finally { _setRegistryForTest([]); }
});

// --- 5. the storage key, and the surfaces that must not carry a folder ---

test("the folder's storage key has exactly two homes in src, and no page-started type writes it", () => {
    // A third mention is a third writer or a second definition: read it, then add it here deliberately.
    assert.deepEqual(srcFilesMentioning("ml_session_folder"), ["backup/backup-inventory.ts", "shell/session-folder.ts"]);
});

test("GET_CONFIG carries no folder, and the session summary a client reads does not either", async () => {
    const bg = loadBackground({ config: baseConfig() });
    const res = await bg.send({ type: "GET_CONFIG", payload: {} }, hostilePage());
    const data = res?.data || {};
    assert.ok(Object.keys(data).length > 0, "positive control: GET_CONFIG answers");
    for (const k of Object.keys(data)) assert.doesNotMatch(k, /folder|uploads|mount/i, `GET_CONFIG carries ${k}`);
    assert.ok(!JSON.stringify(data).includes("window-ml-files"), "GET_CONFIG carries the sessions directory");

    const { SessionStore } = await import("../src/session/session-store.ts");
    const map = new Map([["7c41e2aa", { hash: "7c41e2aa", summary: { id: { runtime: "local", hash: "7c41e2aa" }, kind: "chat", status: "done", createdTs: CREATED, lastTs: CREATED, pendingApprovals: 0, saved: true }, lastTs: CREATED, createdTs: CREATED, bytes: 1, count: 1, form: 2 }]]);
    const be = { rows: async () => [...map.values()].map((r) => structuredClone(r)), append: async (r) => { map.set(r.hash, structuredClone(r)); }, events: async () => [], historyRange: async () => [], runMeta: async () => null, noteNsDropped: async () => {}, remove: async () => {} };
    const store = new SessionStore(be, { flushMs: 0 });
    const [opened] = await store.open();
    await store.setFolder("7c41e2aa", { root: WS, name: "q3" });
    await store.flush();
    assert.deepEqual(await store.folder("7c41e2aa"), { root: WS, name: "q3" }, "positive control: the row holds the folder");
    const row = opened;
    assert.equal("folder" in row.summary, false, "a summary a client reads carries the folder");
    assert.ok(!JSON.stringify(row.summary).includes("window-ml-files"));
});

// --- 6. who started the run: the gate that makes a page-chosen id harmless ---

/**
 * A world that spies on everything the gate must not do: the row's `folder`/`setFolder`, the kept store's get/set/
 * remove, the note and the log all record a call, and the host records every mount. Both stores hold a folder under
 * the id, so a mount that read either would find one and name it.
 */
function gateProbe() {
    const reads = [], writes = [], storage = new Map([[FOLDER_KEY("7c41e2aa"), { root: WS, name: "kept-folder" }]]);
    const w = {
        store: {
            folder: async (h) => { reads.push(["row", h]); return { root: WS, name: "saved-row-folder" }; },
            setFolder: async (h, f) => { writes.push(["row", h, f]); return true; },
        },
        kept: {
            get: async (k) => { reads.push(["kept", k]); return storage.get(k); },
            set: async (k, v) => { writes.push(["kept", k, v]); storage.set(k, v); },
            remove: async (k) => { writes.push(["kept-remove", k]); storage.delete(k); },
        },
        session: () => ({ title: "Q3 sales", createdTs: CREATED }),
        scrubCuts: async () => false,
        note: (hash, text) => { writes.push(["note", hash, text]); },
        log: (hash, kind, path) => { writes.push(["log", hash, kind, path]); },
        now: () => CREATED,
    };
    const host = {
        calls: [],
        mount: async (a) => { host.calls.push({ ...a }); return { id: `m${host.calls.length}`, path: a.path, root: a.path, mode: a.mode, uploads: a.uploads ?? null }; },
    };
    return { f: sessionFolders(w), host, reads, writes, storage };
}

test("GAIN blocked — a page-started run whose id names a folder, on the saved row or kept, mounts nothing, reads nothing and writes nothing", async () => {
    for (const startedBy of ["page", undefined, "Person", "PERSON", " person", "person ", true, false, null, "", 1, {}]) {
        for (const mode of ["rw", "ro"]) {
            const { f, host, reads, writes, storage } = gateProbe();
            const kept = JSON.stringify([...storage]);
            const r = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode, startedBy });
            assert.deepEqual(r, { mount: null, folder: null, pageStarted: true }, `${String(startedBy)}/${mode}: ${JSON.stringify(r)}`);
            assert.deepEqual(host.calls, [], `${String(startedBy)}/${mode}: the host was asked`);
            assert.deepEqual(reads, [], `${String(startedBy)}/${mode}: a record was read (${JSON.stringify(reads)})`);
            assert.deepEqual(writes, [], `${String(startedBy)}/${mode}: something was written (${JSON.stringify(writes)})`);
            assert.equal(JSON.stringify([...storage]), kept, `${String(startedBy)}/${mode}: the kept record changed`);
        }
    }
    // Positive control: the same id from a run the person started mounts the row's folder — so the gate, not an empty
    // world, is what refused above.
    const { f, host, reads } = gateProbe();
    const r = await f.mount(host, HELLO, { session: "7c41e2aa", workspace: WS, mode: "rw", startedBy: "person" });
    assert.deepEqual(r.folder, { root: WS, name: "saved-row-folder" });
    assert.deepEqual(host.calls, [{ session: "7c41e2aa", path: WS, mode: "rw", uploads: "window-ml-files/saved-row-folder" }]);
    assert.deepEqual(reads.map(([where]) => where), ["row"], "positive control: the row is read for the person's run");
});

test("runStartedBy: the fact decides — a page's id, an old snapshot, a hand-over and an unknown id are the page's; a person's run stays the person's through a hand-over", async () => {
    // The worker's own chrome, holding two resumable snapshots as a restore leaves them: the person's (the fact, written
    // where the id was minted) and a page's, and the hand-over list naming neither. The restore's read is HELD, so the
    // first call is made while it is in flight: `runStartedBy` must wait for it rather than read the maps as empty.
    let open;
    const gate = new Promise((r) => { open = r; });
    installWorkerChrome({
        local: {
            "ml_bgrun_wmlworker": { tabId: 3, p: { runId: "wmlworker", builtBy: "worker", startedBy: "person" }, messages: [] },
            "ml_bgrun_pagerun": { tabId: 3, p: { runId: "pagerun" }, messages: [] },
        },
        gate,
    });
    const runs = await import("../src/sw/sw-runs.ts");
    const first = runs.runStartedBy("wmlworker");
    let settled = false;
    first.then(() => { settled = true; }, () => { settled = true; });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(settled, false, "runStartedBy answered before the restore it must wait for landed");
    open();
    assert.equal(await first, "person", "a worker-minted run read before the restore landed");
    assert.equal(await runs.runStartedBy("pagerun"), "page", "a page's own run");
    assert.equal(await runs.runStartedBy("nobody-named-this"), "page", "an id the worker does not know");
    assert.equal(await runs.runStartedBy("__proto__"), "page");
    // A run handed over from its page keeps the page's id: it is the page's, even though the worker drives it now.
    runs.makeWorkerRun("pagerun");
    assert.equal(await runs.runStartedBy("pagerun"), "page", "a hand-over is not the person's");
    // A hand-over never writes the fact: the person's run stays the person's, though the worker drives it now.
    runs.makeWorkerRun("wmlworker");
    assert.equal(await runs.runStartedBy("wmlworker"), "person", "a hand-over rewrote the fact a worker-built run minted");
});

// --- the two scanners, and the host that spies on the mount calls ---

/**
 * Every hand-written `.ts`/`.tsx` under src whose text matches `re`, named relative to src and sorted. A `*.gen.ts` is
 * generated (it embeds other files' text, a build artifact, and is not in a commit): not a writer, so not a home.
 */
function srcFilesMatching(re) {
    const root = fileURLToPath(new URL("../src/", import.meta.url));
    const out = [];
    const walk = (dir) => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
            const p = join(dir, e.name);
            if (e.isDirectory()) { if (e.name !== "node_modules") walk(p); } else if (/\.tsx?$/.test(e.name) && !/\.gen\.tsx?$/.test(e.name) && re.test(readFileSync(p, "utf8"))) out.push(relative(root, p));
        }
    };
    walk(root);
    return out.sort();
}
const srcFilesMentioning = (s) => srcFilesMatching(new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
const srcFilesImporting = (re) => srcFilesMatching(re);

/** The `ml_session_folder:` keys in a storage area. */
const folderKeys = (area) => Object.keys(area).filter((k) => k.startsWith("ml_session_folder:"));

/**
 * The host the worker's port talks to, offering MORE than the real one: `mounts` and `sessionFolders` are true, so a
 * mount the worker decided to make would be one call here rather than one it never tried. Its hello and configure are
 * the host's; a mount is refused, and recorded, so a page's reach would be visible.
 */
function spyHost() {
    const calls = [];
    const reply = (end, m) => end.send(m);
    return {
        calls,
        onNative: (name, end) => {
            if (name !== "com.parawanderer.window_ml_host") return null;
            return (msg) => {
                calls.push(msg);
                const { seq, call, args = {} } = msg;
                if (call === "hello") return reply(end, { seq, value: { host: "window-ml-host", version: "0.9.0", protocol: 1, platform: "macos", sandbox: { kind: "seatbelt", available: true }, modes: ["host"], mounts: true, sessionFolders: true, filesArgv: true } });
                if (call === "configure") return reply(end, { seq, value: { roots: (args.roots || []).map((r) => ({ given: r, path: r })), sandboxed: true } });
                if (call === "mount") return reply(end, { seq, error: { code: "BadRequest", message: "no mount for a page" } });
                return reply(end, { seq, error: { code: "UnknownCall", message: `${call} is not this fake's` } });
            };
        },
    };
}

/**
 * The worker's `chrome` for a module imported directly (sw-scrub.ts, sw-secret-registry.ts): a stored config whose
 * secrets are the backend's own, and storage areas nothing reads twice. The scrubbed VALUE below is registered after
 * this, from the registry's own test hook.
 */
function installWorkerChrome({ local = {}, gate = null } = {}) {
    // Replacing is deliberate: a test that seeds `local` (or holds the read) needs a chrome whose storage answers that
    // way, and modules that read it later (sw-runs at its import) are the ones it is for.
    if (globalThis.chrome && !Object.keys(local).length && !gate) return;
    const get = async (d) => {
        if (gate) await gate;
        if (d == null) return structuredClone(local);
        const keys = typeof d === "string" ? [d] : Array.isArray(d) ? d : Object.keys(d);
        const out = typeof d === "string" || Array.isArray(d) ? {} : { ...d };
        for (const k of keys) if (k in local) out[k] = structuredClone(local[k]);
        return out;
    };
    globalThis.chrome = {
        runtime: { id: "ext-id", lastError: undefined, onMessage: { addListener() {} }, getURL: (p) => p },
        storage: {
            local: { get, set: async () => {}, remove: async () => {} },
            sync: { get: async (d) => ({ ...(d ?? {}), chatUrl: "http://host/api/chat/completions", apiKey: "sk-test-config-key" }), set: async () => {} },
            session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
            onChanged: { addListener() {} },
        },
    };
}
