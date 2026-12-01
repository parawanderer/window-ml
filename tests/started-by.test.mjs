// started-by.test.mjs — the UPGRADE of who started a run (`startedBy`, sw-runs.ts `runStartedBy`): a session saved by
// a build that wrote no `startedBy` reads "page" when it is resumed, and a session's own folder then mounts nothing and
// records nothing. Nothing infers the fact from the payload's shape (`builtBy: "worker"` included). The adversarial
// rows are tests/redteam-run-origin.test.mjs.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { sessionFolders, FOLDER_KEY } from "../src/shell/session-folder.ts";

const require = createRequire(import.meta.url);
const { jsonResponse, loadBackground } = require("./helpers");
// The CommonJS copy, the one tests/helpers.js gives the bundle (`IDBKeyRange` included): a second copy's keys and
// ranges are not the bundle's, and its writes fail.
const { IDBFactory } = require("fake-indexeddb");

const T = { timeout: 30000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(5); } return false; };
const SITE = "https://site.example/page";
const WS = "/Users/p/git/proj";

/**
 * The worker's saved `runmeta` row for `hash`, rewritten by `edit` when given (as an older build wrote it). Never opens
 * a database the worker has not created: opening one creates it empty, and the worker's stores would never exist.
 */
async function runMeta(idb, hash, edit) {
    if (!(await idb.databases()).some((d) => d.name === "ml-saved-sessions")) return null;
    return new Promise((resolve, reject) => {
        const open = idb.open("ml-saved-sessions");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result;
            if (!db.objectStoreNames.contains("runmeta")) { db.close(); resolve(null); return; }
            const tx = db.transaction("runmeta", edit ? "readwrite" : "readonly");
            const store = tx.objectStore("runmeta");
            let row = null;
            const req = store.get(hash);
            req.onsuccess = () => { row = req.result ?? null; if (row && edit) store.put(edit(row), hash); };
            tx.oncomplete = () => { db.close(); resolve(row); };
            tx.onerror = () => { db.close(); reject(tx.error); };
        };
    });
}

/** A worker with the page on tabs 7 and 8, the model answering "done", its saved sessions in `indexedDB`. */
function world(indexedDB) {
    const bg = loadBackground({
        indexedDB, local: {},
        config: { chatUrl: "http://host/api/chat/completions", apiKey: "k", model: "m", apiFormat: "openai", debugMode: "off" },
        openTabs: [{ id: 7, url: SITE, title: "Site" }, { id: 8, url: SITE, title: "Site too" }],
        onFetch: async (call) => {
            if (call.url.endsWith("/api/models")) return jsonResponse({ data: [{ id: "m" }] });
            return jsonResponse(call.url.includes("/chat/completions") ? { choices: [{ message: { content: "done" } }] } : {});
        },
        onTabMessage: async (_t, msg) => (msg.type === "ADOPT_RUN_NOW" ? { pageInfo: "" } : msg.type === "RUN_TOOL_IN_PAGE" ? (msg.payload?.finish ? {} : { result: "ok" }) : undefined),
    });
    bg.commit(7, { documentId: "doc-7", url: SITE });
    const port = bg.connect("ml-sessions", { url: "chrome-extension://test/sidebar.html" });
    port.send({ type: "sessions" });
    const command = async (cmd, id) => {
        port.send({ type: "cmd", id, command: cmd });
        assert.ok(await until(() => port.messages.some((m) => m.id === id)), "the command is answered");
        return port.messages.find((m) => m.id === id).result;
    };
    return { bg, command };
}

/** A folder binding over in-memory storage that already holds a record for `hash`, and a host with that folder. */
function folders(hash) {
    const storage = new Map([[FOLDER_KEY(hash), { root: WS, name: "2026-11-20-old-session" }]]);
    const calls = [];
    const host = { mount: async (a) => { calls.push(a); return { id: "m1", path: a.path, root: a.path, mode: a.mode, uploads: a.uploads ?? null }; } };
    const writes = [];
    const f = sessionFolders({
        store: null,
        kept: { get: async (k) => storage.get(k), set: async (k, v) => { writes.push(k); storage.set(k, v); }, remove: async (k) => { writes.push(k); storage.delete(k); } },
        session: () => ({ title: "old", createdTs: Date.now() }),
        scrubCuts: async () => false, note: () => {}, log: () => {}, now: Date.now,
    });
    return { f, host, calls, writes, storage };
}

// --- upgrade: a session saved before startedBy existed ---

test("a person's session saved before startedBy existed reads page when resumed, on a tab and with no tab, and mounts no folder", T, async () => {
    for (const target of [{ kind: "tab", tabId: 8 }, { kind: "detached" }]) {
        const indexedDB = new IDBFactory();
        const w = world(indexedDB);
        const { hash } = await w.bg.context.__mlStartUserRunForTest(7, { task: "plot the fares", surface: "hud" }, { keep: true });
        const live = () => w.bg.context.__mlRunStateForTest().controllers.includes(hash);
        assert.ok(await until(() => w.bg.calls.some((c) => c.url.includes("/chat/completions")) && !live()), "the person's first turn ends");
        assert.ok(await until(async () => (await runMeta(indexedDB, hash))?.payload?.startedBy === "person", 15000), "positive control: this build saves the fact with the session");
        assert.equal(await w.bg.context.__mlRunStartedByForTest(hash), "person", "positive control: the person's run");
        await sleep(30);
        // What an older build saved: the same payload with no `startedBy`, `builtBy: "worker"` still on it.
        await runMeta(indexedDB, hash, (row) => { const { startedBy: _s, ...payload } = row.payload; return { ...row, payload }; });
        assert.equal((await runMeta(indexedDB, hash)).payload.builtBy, "worker", "the old row still says the worker built it");
        await w.bg.context.__mlEvictForTest();
        const res = await w.command({ type: "session.resume", session: { runtime: "local", hash }, target }, 1);
        assert.equal(res?.ok, true, `the resume is answered (${target.kind}): ${JSON.stringify(res)}`);
        const startedBy = await w.bg.context.__mlRunStartedByForTest(hash);
        assert.equal(startedBy, "page", `an old row was read as the person's (${target.kind})`);
        assert.equal((await runMeta(indexedDB, hash)).payload.startedBy, undefined, `the resume wrote the fact into the old row (${target.kind})`);
        // The folder gate takes that answer: no mount, and the record is neither read into a mount nor written.
        const { f, host, calls, writes, storage } = folders(hash);
        const r = await f.mount(host, { sessionFolders: true }, { session: hash, workspace: WS, mode: "rw", startedBy });
        assert.deepEqual(r, { mount: null, folder: null, pageStarted: true }, target.kind);
        assert.deepEqual(calls, [], "the host was asked to mount");
        assert.deepEqual(writes, [], "a folder record was written");
        assert.deepEqual([...storage.keys()], [FOLDER_KEY(hash)]);
    }
});
