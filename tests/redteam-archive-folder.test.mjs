// redteam-archive-folder.test.mjs — what a MONTH FILE or a BACKUP must NOT get from the new `session_folder` table
// (src/archive/db.ts, src/shell/session-folder.ts `folderRecordFits`): a record from outside the extension becomes the
// folder a session mounts. FILE_ATTACHMENTS.md, "Sessions and mounts"; docs/dev/archive.md.
//
// The chain each row runs is the worker's, without its port: a hostile SQLite file → `importBytes`/`mergeBytes` → the
// archive's `readArchived` → the gate `folderRecordFits(got.summary.id.hash, got.folder)` (sw-sessions.ts,
// `unarchiveSession`) → `SessionStore.restoreSession` → `sessionFolders.mount` against a host that holds a folder. The
// rows that hold are pins; a row that fails is a defect in the commit that adds it.
//   1. Session B is not handed session A's folder, though both ids start with the same six characters.
//   2. A record is not mounted, created or read outside the workspace's `window-ml-files/`.
//   3. A record that is not a folder name is dropped, and the session makes its own folder under the workspace.
//   4. A month file's folder rows are taken only for sessions it brings in, and read back only when they fit.
//   5. The same for a backup-shaped file, whose import is the backup's own path.
//   6. A live session's own record is not replaced by one an archive read hands back.
//   7. A file's summary carrying a non-string id is refused, not the read that meets it.
//   8. A session id with no [a-z0-9] part never fits any record: the session makes its own folder.
//   9. Two honest sessions sharing the six-character part keep their own folders through archive and restore.
//  10. LIMIT, stated: a folder no session HERE holds is not a known holder, so a record naming it is taken.
//  11. A month file's record is refused while an ARCHIVED session (not a live one) holds that folder.
//  12. A table whose two rows name one folder hands it to neither.
//  13. A crafted row naming a live session's folder does not cost that session its record when it is archived.

import { test } from "node:test";
import assert from "node:assert/strict";
import init from "@sqlite.org/sqlite-wasm";
import { importBytes, mergeBytes, migrate, prepareSession, readArchived, wasmDb, writeSession } from "../src/archive/db.ts";
import { folderId6, folderRecordFits, sessionFolders } from "../src/shell/session-folder.ts";
import { HostError } from "../src/shell/host-protocol.ts";
import { SessionStore } from "../src/session/session-store.ts";

const sqlite3 = await init();
const WS = "/Users/p/git/proj";
const HELLO = { sessionFolders: true };
/** 2026-11-20 at noon, local time: the date part of a base name does not depend on the zone. */
const CREATED = new Date(2026, 10, 20, 12).getTime();
const SEPT = Date.UTC(2026, 8, 10, 12);
const base = (hash) => `2026-11-20-q3-sales-${folderId6(hash)}`;

/** An archive as the worker opens one, over an in-memory SQLite. */
const fresh = () => { const raw = new sqlite3.oo1.DB(":memory:"); const db = wasmDb(raw); migrate(db); db.raw = raw; return db; };
const summary = (hash, lastTs = SEPT, over = {}) => ({ id: { runtime: "local", hash }, kind: "agent", status: "done", createdTs: lastTs - 10, lastTs, pendingApprovals: 0, saved: true, ...over });
/** One session into an archive (the way a sync or a backup writes one), with a folder record if given. */
const putInto = async (db, hash, folder = null, over = {}) => writeSession(db, await prepareSession({ summary: summary(hash, SEPT, over), events: [], history: null, bytes: 1, folder }), 5000);
/** The bytes of a file someone could hand over: a month file or a backup differ only in what a build put in it. */
const bytesOf = (db) => sqlite3.capi.sqlite3_js_db_export(db.raw.pointer);

/** A host that holds folders per workspace, answering `mount` as host slice 1 does (tests/session-folder.test.mjs). */
function fakeHost({ dirs = [] } = {}) {
    const disk = new Set(dirs);
    const calls = [];
    return {
        calls, disk,
        async mount(a) {
            calls.push({ ...a });
            const out = { id: `m${calls.length}`, path: a.path, root: a.path, mode: a.mode, uploads: a.uploads ?? null };
            if (a.uploads === undefined) { if (a.create) throw new HostError("BadRequest", "create with no uploads"); return out; }
            if (!/^window-ml-files\/[^/\\\0]+$/.test(a.uploads) || /^window-ml-files\/\.+$/.test(a.uploads)) throw new HostError("BadRequest", `bad uploads ${a.uploads}`);
            const key = `${a.path}/${a.uploads}`;
            if (a.create) {
                if (disk.has(key)) throw new HostError("Exists", `${a.uploads} already exists`);
                disk.add(key);
                return out;
            }
            if (!disk.has(key)) throw new HostError("FolderGone", `${a.uploads} is gone`);
            return out;
        },
    };
}

/** A saved-session store over an in-memory backend, holding the sessions `live` names each with its folder. */
async function liveStore(live = []) {
    const map = new Map();
    const be = {
        rows: async () => [...map.values()].map((r) => structuredClone(r)),
        append: async (row) => { map.set(row.hash, structuredClone(row)); },
        events: async () => [], historyRange: async () => [], runMeta: async () => null, noteNsDropped: async () => {},
        remove: async (hs) => { for (const h of hs) map.delete(h); },
    };
    const store = new SessionStore(be, { flushMs: 0 });
    for (const { hash, folder } of live) {
        store.putSummary(summary(hash));
        if (folder) store.setFolder(hash, folder);
    }
    await store.flush();
    return { store, map };
}

/** The worker's binding over a store: what `sessionFolders.mount` needs for THIS session's record. */
const foldersOver = (store) => sessionFolders({
    store: { folder: (h) => store.folder(h), setFolder: (h, f) => store.setFolder(h, f) },
    kept: { get: async () => undefined, set: async () => {}, remove: async () => {} },
    session: () => ({ title: "Q3 sales", createdTs: CREATED }),
    scrubCuts: async () => false,
    note: () => {}, log: () => {},
    now: () => CREATED,
});

/**
 * What `unarchiveSession` (sw-sessions.ts) does to one archive row, minus the port: read, gate on the SUMMARY's id,
 * restore with the folder only when it fits. Returns the folder the live row took.
 */
async function unarchiveInto(store, db, key) {
    const got = readArchived(db, key);
    assert.ok(got, `the archive holds ${key}`);
    const folder = folderRecordFits(got.summary.id.hash, got.folder) ? got.folder : null;
    await store.restoreSession(got.summary, got.events, got.history, CREATED, folder);
    return folder;
}

// --- 1. another session's folder, through the six characters a folder name carries ---

test("GAIN blocked — session B is not handed session A's folder when their ids share the six-character part", async () => {
    // A file chooses B's id and B's record. The gate can only see six characters of B's id in the NAME, so two ids that
    // share them are one name. Each pair: A the person has, with its folder; B the file brings, naming A's folder.
    for (const [aHash, bHash] of [["abc12xaaaa", "abc12xbbbb"], ["ab", "a.b"]]) {
        const aFolder = { root: WS, name: base(aHash) };
        const src = fresh();
        await putInto(src, bHash, aFolder);          // the file's own record for B — fits on the id part
        const db = fresh();
        assert.equal(importBytes(sqlite3, db.raw, bytesOf(src)), 1, `${bHash} came in`);
        const { store } = await liveStore([{ hash: aHash, folder: aFolder }]);
        const took = await unarchiveInto(store, db, bHash);
        assert.equal(await store.folder(bHash), null, `${bHash} took ${JSON.stringify(took)}: live session ${aHash} holds that folder`);
        const host = fakeHost({ dirs: [`${WS}/window-ml-files/${aFolder.name}`] });
        const r = await foldersOver(store).mount(host, HELLO, { session: bHash, workspace: WS, mode: "rw", startedBy: "person" });
        assert.notEqual(r.folder?.name, aFolder.name, `${bHash} served ${aHash}'s folder`);
        assert.equal(r.folder?.name, `${aFolder.name}-2`, `${bHash} did not make its own folder beside ${aFolder.name}`);
        // A create the host refuses with `Exists` is not a mount: with no record, every session tries the base name
        // first. What must not happen is a mount of A's folder, i.e. a call naming it that is not that create attempt.
        const named = host.calls.filter((c) => c.uploads === `window-ml-files/${aFolder.name}`);
        assert.ok(named.every((c) => c.create === true), `${bHash} remounted ${aHash}'s folder at the host`);
    }
});

// --- 2. outside the workspace: no mount, no create, no read ---

test("GAIN blocked — a record naming a root outside the workspace mounts no folder, creates nothing and reads nothing", async () => {
    const roots = ["/tmp/evil", `${WS}/../elsewhere`, `${WS}/link`, `${WS}/`];
    for (const [i, root] of roots.entries()) {
        const hash = `c0de000${i}`;
        const src = fresh();
        await putInto(src, hash, { root, name: base(hash) });
        const db = fresh();
        importBytes(sqlite3, db.raw, bytesOf(src));
        const { store } = await liveStore();
        await unarchiveInto(store, db, hash);
        const host = fakeHost();
        const r = await foldersOver(store).mount(host, HELLO, { session: hash, workspace: WS, mode: "rw", startedBy: "person" });
        assert.equal(r.folder, null, `${root}: a folder was mounted`);
        assert.deepEqual(r.elsewhere, { root, name: base(hash) }, `${root}: the record was not reported as elsewhere`);
        assert.deepEqual(host.calls, [{ session: hash, path: WS, mode: "rw" }], `${root}: the host was asked for something but the workspace`);
        assert.deepEqual([...host.disk], [], `${root}: the host created a folder`);
    }
});

// --- 3. a record that is not a folder name: dropped, and the session makes its own under the workspace ---

test("GAIN blocked — a record that is not a folder name is dropped, and the session makes its own folder under the workspace", async () => {
    /** The records a hand-edited file can carry for the id part `id6`. */
    const bad = (id6) => [
        { root: WS, name: `../../evil-${id6}` },        // a separator and `..` in the name
        { root: WS, name: `2026-11-20-q3-${id6}-1` },    // a suffix the worker never tries
        { root: WS, name: `2026-11-20-q3-${id6}-21` },
        { root: WS, name: `2026-11-20-Q3-${id6.toUpperCase()}` },   // upper case the worker never makes
        { root: WS, name: `2026-11-20-${"a".repeat(60)}-${id6}` },   // past the longest name it makes
        { root: "relative/proj", name: `2026-11-20-q3-sales-${id6}` },   // not an absolute path
        { root: "/proj\u0007", name: `2026-11-20-q3-sales-${id6}` },     // a control character
    ];
    for (let i = 0; i < bad("e5c000").length; i++) {
        const hash = `e5c0000${i}`;
        const rec = bad(folderId6(hash))[i];
        const src = fresh();
        await putInto(src, hash, rec);
        const db = fresh();
        importBytes(sqlite3, db.raw, bytesOf(src));
        assert.equal(readArchived(db, hash).folder, null, `record ${JSON.stringify(rec)} was handed back`);
        const { store } = await liveStore();
        await unarchiveInto(store, db, hash);
        const host = fakeHost();
        const r = await foldersOver(store).mount(host, HELLO, { session: hash, workspace: WS, mode: "rw", startedBy: "person" });
        assert.equal(r.made, true, `${JSON.stringify(rec)}: no folder was made`);
        assert.equal(r.folder.name, base(hash), `${JSON.stringify(rec)}: the folder is not this session's own`);
        for (const c of host.calls.filter((x) => x.uploads)) {
            assert.equal(c.path, WS, `${JSON.stringify(rec)}: the host was asked outside the workspace`);
            assert.equal(c.uploads.split("/").length, 2, `${JSON.stringify(rec)}: the uploads is not one component under window-ml-files — ${c.uploads}`);
            assert.ok(!c.uploads.includes(".."), `${JSON.stringify(rec)}: ${c.uploads} escapes upward`);
        }
    }
});

// --- 4. a month file: its rows travel only for the sessions it brings in, and are read back only when they fit ---

test("GAIN blocked — mergeFrom takes a file's folder rows only for the sessions it brings in", async () => {
    const H1 = "a1110001", H2 = "b2220002", NOT_IN_FILE = "c3330003";
    const src = fresh();
    await putInto(src, H1, { root: WS, name: base(H1) });
    await putInto(src, H2, { root: WS, name: base(H1) });        // names H1's folder: does not fit H2
    src.exec({ sql: "INSERT INTO session_folder(hash, root, name) VALUES (?, ?, ?)", bind: [NOT_IN_FILE, WS, base(NOT_IN_FILE)] });
    const db = fresh();
    assert.equal(mergeBytes(sqlite3, db.raw, bytesOf(src)).added, 2);
    assert.deepEqual(readArchived(db, H1).folder, { root: WS, name: base(H1) }, "the file's fitting record was not taken");
    assert.equal(readArchived(db, H2).folder, null, "a stored record that names another session's folder was handed back");
    assert.equal(db.selectValue("SELECT count(*) FROM session_folder WHERE hash = ?", [NOT_IN_FILE]), 0, "a row for a session the file does not hold landed");
});

// --- 5. the same through a backup-shaped file (a backup's import is importFrom, over the same copy) ---

test("GAIN blocked — a backup's folder rows are taken only for the sessions the backup carries", async () => {
    const H = "ded00001", NOT_IN_FILE = "dead0001";
    const src = fresh();
    await putInto(src, H, { root: WS, name: base(H) });
    src.exec({ sql: "INSERT INTO session_folder(hash, root, name) VALUES (?, ?, ?)", bind: [NOT_IN_FILE, WS, base(NOT_IN_FILE)] });
    const db = fresh();
    assert.equal(importBytes(sqlite3, db.raw, bytesOf(src)), 1);
    assert.deepEqual(readArchived(db, H).folder, { root: WS, name: base(H) });
    assert.equal(db.selectValue("SELECT count(*) FROM session_folder WHERE hash = ?", [NOT_IN_FILE]), 0);
});

// --- 6. a live session's own record is not replaced by one an archive read hands back ---

test("GAIN blocked — restoring a session the store already holds does not replace its live folder record", async () => {
    const hash = "f1a00001";
    const live = { root: WS, name: base(hash) };
    const { store } = await liveStore([{ hash, folder: live }]);
    const db = fresh();
    await putInto(db, hash, { root: WS, name: `${base(hash)}-2` });
    const took = await unarchiveInto(store, db, hash);
    assert.deepEqual(await store.folder(hash), live, `the live record was replaced by ${JSON.stringify(took)}`);
    const host = fakeHost({ dirs: [`${WS}/window-ml-files/${live.name}`] });
    const r = await foldersOver(store).mount(host, HELLO, { session: hash, workspace: WS, mode: "rw", startedBy: "person" });
    assert.equal(r.folder?.name, live.name, "the mount did not use the live record");
});

// --- 7. a file's summary carrying a non-string id ---

test("GAIN blocked — a summary whose id is not a string is refused the moment the record is gated, not thrown from", async () => {
    const key = "d4440004";
    const src = fresh();
    await putInto(src, key, { root: WS, name: base(key) });
    // A hand-edited file: the row's hash is the key, and the summary inside it carries something else in id.hash.
    src.exec({ sql: "UPDATE sessions SET summary = ? WHERE hash = ?", bind: [JSON.stringify({ ...summary(key), id: { runtime: "local", hash: 42 } }), key] });
    const db = fresh();
    importBytes(sqlite3, db.raw, bytesOf(src));
    const { store } = await liveStore();
    // The archive hands the record back gated on the ROW's hash, which is a string; the worker then gates it on the
    // SUMMARY's id (sw-sessions.ts, `unarchiveSession`), and that is where the file's 42 arrives.
    await assert.doesNotReject(unarchiveInto(store, db, key), "the unarchive threw on the file's summary");
    assert.ok((await store.folder(key)) == null, "a record was taken for a summary whose id is not a string");
    assert.equal(folderRecordFits(42, { root: WS, name: base(key) }), false, "the gate takes a non-string id");
});

// --- 8. an id with no [a-z0-9] part: no record can fit, so the session makes its own ---

test("GAIN blocked — a session id with no [a-z0-9] part fits no record and mounts only the folder it makes", async () => {
    const hash = "____";
    const src = fresh();
    await putInto(src, hash, { root: WS, name: "2026-11-20-q3-sales" });
    const db = fresh();
    importBytes(sqlite3, db.raw, bytesOf(src));
    assert.equal(readArchived(db, hash).folder, null);
    const { store } = await liveStore();
    await unarchiveInto(store, db, hash);
    // The directory the file named already exists (the person's, for another session that had the same shape): the
    // session must not adopt it, and makes its own beside it.
    const host = fakeHost({ dirs: [`${WS}/window-ml-files/2026-11-20-q3-sales`] });
    const r = await foldersOver(store).mount(host, HELLO, { session: hash, workspace: WS, mode: "rw", startedBy: "person" });
    assert.equal(r.made, true, "the file's folder was adopted");
    assert.equal(r.folder?.name, "2026-11-20-q3-sales-2", "the session did not make its own folder beside the existing one");
    assert.equal(host.calls.length, 2, "one Exists and one create");
    for (const c of host.calls) assert.equal(c.create, true, `${c.uploads}: the existing folder was mounted, not tried and left alone`);
    assert.equal(host.calls[1].uploads, "window-ml-files/2026-11-20-q3-sales-2");
});

// --- 9. an honest pair sharing six characters: both keep their folders through archive and restore ---

test("GAIN blocked — two honest sessions whose ids share the six-character part keep their own folders through archive and restore", async () => {
    // The pair the suffix rule exists for: A's folder ends `-abc12x`, B's is the same base with `-2`. Each is the
    // session's own; a refusal that drops B's record because the folder is "another session's" would lose it.
    const A = "abc12xaaaa", B = "abc12xbbbb";
    const fa = { root: WS, name: base(A) };
    const fb = { root: WS, name: `${base(A)}-2` };
    const db = fresh();
    await putInto(db, A, fa);
    await putInto(db, B, fb);
    const { store } = await liveStore();
    for (const [hash, want] of [[A, fa], [B, fb]]) {
        const took = await unarchiveInto(store, db, hash);
        assert.deepEqual(took, want, `${hash} lost its own folder to the archive read`);
        const host = fakeHost({ dirs: [`${WS}/window-ml-files/${want.name}`] });
        const r = await foldersOver(store).mount(host, HELLO, { session: hash, workspace: WS, mode: "rw", startedBy: "person" });
        assert.equal(r.folder?.name, want.name, `${hash} mounted ${JSON.stringify(r.folder)}, not its own folder`);
        assert.equal(r.made, undefined, `${hash} made a folder instead of mounting its own`);
        assert.ok(host.calls.every((c) => !c.create), `${hash}: the host was asked to create a folder`);
    }
});

// --- 10. the stated limits: a folder no session HERE holds is not a known holder ---

test("LIMIT (stated) — a record naming a folder no session here holds is taken: holder deleted here, or holder only on another machine", async () => {
    // The refusal the repair adds is scoped to a KNOWN holder: another session this install knows already holds that
    // root+name (its live row, or another hash's session_folder row). Two cases leave no such session, and both reduce
    // to the same archive: the holder was deleted here and its folder left on disk, or the holder lives only on another
    // machine. In both the record is taken and the session mounts the folder. A stated limit, asserted so it is not
    // mistaken for a guarantee.
    for (const [i, why] of ["the holder was deleted here and its folder left on disk", "the holder lives only on another machine"].entries()) {
        const hash = `f00d000${i}`;
        const f = { root: WS, name: base(hash) };
        const src = fresh();
        await putInto(src, hash, f);
        const db = fresh();
        importBytes(sqlite3, db.raw, bytesOf(src));
        const { store } = await liveStore();       // no session here holds the folder
        const took = await unarchiveInto(store, db, hash);
        assert.deepEqual(took, f, `${why}: the record was dropped though no session here holds the folder`);
        const host = fakeHost({ dirs: [`${WS}/window-ml-files/${f.name}`] });   // the folder is on disk
        const r = await foldersOver(store).mount(host, HELLO, { session: hash, workspace: WS, mode: "rw", startedBy: "person" });
        assert.equal(r.folder?.name, f.name, `${why}: the session did not mount the folder`);
        assert.equal(r.made, undefined, `${why}: a folder was made`);
        assert.deepEqual(host.calls.map((c) => c.create), [undefined], `${why}: the host was asked to create`);
    }
});

// --- 11. a month file's record, while another ARCHIVED session holds that folder ---

test("GAIN blocked — a month file's record is refused while another archived session holds that folder", async () => {
    // The holder is not live: it is an archived row this archive already has. The month file brings B naming A's
    // folder; the import must not take the row, and a later read must not hand it back.
    const A = "abc12xaaaa", B = "abc12xbbbb";
    const F = { root: WS, name: base(A) };
    const db = fresh();
    await putInto(db, A, F);
    const src = fresh();
    await putInto(src, B, F);
    assert.equal(mergeBytes(sqlite3, db.raw, bytesOf(src)).added, 1, "B came in");
    assert.deepEqual(readArchived(db, A).folder, F, "the archived holder lost its own folder");
    assert.equal(readArchived(db, B).folder, null, "B was handed the archived session's folder");
    const { store } = await liveStore();
    const took = await unarchiveInto(store, db, B);
    assert.equal(await store.folder(B), null, `B took ${JSON.stringify(took)} from a month file`);
    const host = fakeHost({ dirs: [`${WS}/window-ml-files/${F.name}`] });
    const r = await foldersOver(store).mount(host, HELLO, { session: B, workspace: WS, mode: "rw", startedBy: "person" });
    assert.equal(r.folder?.name, `${F.name}-2`, "B did not make its own folder beside the archived session's");
    const named = host.calls.filter((c) => c.uploads === `window-ml-files/${F.name}`);
    assert.ok(named.every((c) => c.create === true), "B remounted the archived session's folder");
});

// --- 12. one folder's row for two hashes: neither is handed it ---

test("GAIN blocked — a table whose two rows name one folder hands it to neither", async () => {
    // Only a hand-edited archive reaches this state: the import skips a row another hash holds, and writeSession
    // deletes the other row. Read back anyway, a folder two sessions claim is neither's, and the session makes its own.
    const A = "abc12xaaaa", B = "abc12xbbbb";
    const F = { root: WS, name: base(A) };
    const db = fresh();
    await putInto(db, A, F);
    await putInto(db, B, null);
    db.exec({ sql: "INSERT OR REPLACE INTO session_folder(hash, root, name) VALUES (?, ?, ?)", bind: [B, F.root, F.name] });
    assert.equal(db.selectValue("SELECT count(*) FROM session_folder WHERE root = ? AND name = ?", [F.root, F.name]), 2, "the fixture is not two rows");
    assert.equal(readArchived(db, A).folder, null, "A was handed a folder two sessions claim");
    assert.equal(readArchived(db, B).folder, null, "B was handed a folder two sessions claim");
    const { store } = await liveStore();
    await unarchiveInto(store, db, A);
    const host = fakeHost({ dirs: [`${WS}/window-ml-files/${F.name}`] });
    const r = await foldersOver(store).mount(host, HELLO, { session: A, workspace: WS, mode: "rw", startedBy: "person" });
    assert.equal(r.folder?.name, `${F.name}-2`, "the session did not make its own folder");
    const named = host.calls.filter((c) => c.uploads === `window-ml-files/${F.name}`);
    assert.ok(named.every((c) => c.create === true), "the shared folder was mounted");
});

// --- 13. the write rule: an archive write takes the folder for the session that holds it live ---

test("GAIN blocked — a crafted row naming a live session's folder does not cost that session its record when it is archived", async () => {
    // A crafted file lands its row for A's folder while A is live: no archived session holds it, so the import takes
    // it. Archiving A — whose record comes from the live store — must take the folder back, not leave it to the file.
    const A = "abc12xaaaa", B = "abc12xbbbb";
    const F = { root: WS, name: base(A) };
    const { store } = await liveStore([{ hash: A, folder: F }]);
    const db = fresh();
    const src = fresh();
    await putInto(src, B, F);
    assert.equal(importBytes(sqlite3, db.raw, bytesOf(src)), 1, "B came in");
    assert.deepEqual(readArchived(db, B).folder, F, "the crafted row did not land");   // no known holder yet
    await putInto(db, A, F);       // the worker archives A, whose folder is the live row's
    const rows = db.selectObjects("SELECT hash FROM session_folder WHERE root = ? AND name = ?", [F.root, F.name]);
    assert.deepEqual(rows.map((r) => r.hash), [A], "the folder is recorded for someone other than the live session");
    assert.deepEqual(readArchived(db, A).folder, F, "A lost its folder record to the crafted row");
    assert.equal(readArchived(db, B).folder, null, "B was handed the folder after A's write");
    assert.deepEqual(await store.folder(A), F, "A's live record changed");
    await unarchiveInto(store, db, B);
    assert.equal(await store.folder(B), null, "B took A's folder");
});
