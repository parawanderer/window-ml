// python-ns-dropped-sw.test.mjs — the service worker's handler for `PY_NS_DROPPED` (`pythonNamespaceDropped`,
// src/sw/sw-sessions.ts): who may send it, what shape it takes, and that a good one reaches the session's history.

// The real module over a real session store on fake-indexeddb. The offscreen document's half, the one writer of the
// record, is tests/python-ns-dropped.test.mjs. The rule: docs/spec/ASYNC_CALLS.md, "A run whose tab closed: the
// release", point 6.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { IDBFactory, IDBKeyRange } = require("fake-indexeddb");

globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
const store = {};
const area = { get: async (k) => (typeof k === "string" ? (k in store ? { [k]: store[k] } : {}) : k == null ? { ...store } : Object.fromEntries(Object.entries(k).map(([n, d]) => [n, n in store ? store[n] : d]))), set: async (o) => { Object.assign(store, o); }, remove: async () => {}, getKeys: async () => [] };
globalThis.chrome = {
    runtime: { id: "test", getURL: (p) => `chrome-extension://test/${p}`, onMessage: { addListener() {} }, sendMessage: () => Promise.resolve(undefined), lastError: undefined },
    storage: { local: area, sync: area, session: area, onChanged: { addListener() {} } },
};

// --- the handler ---

const { pythonNamespaceDropped, sessionStore } = await import("../src/sw/sw-sessions.ts");
const OFFSCREEN = { id: "test", url: "chrome-extension://test/offscreen.html" };
const GOOD = { type: "PY_NS_DROPPED", run: "h1", at: 1700000000000, reason: "tab-closed", names: ["a", "b"], total: 2 };

/** Put a session `hash` in the store, as a saved run's row and history. */
async function seed(hash) {
    await sessionStore.open();
    sessionStore.put(
        { id: { runtime: "local", hash }, kind: "agent", status: "done", createdTs: 1000, lastTs: 2000, pendingApprovals: 0, saved: true, task: `task ${hash}` },
        { kind: "agent-step", id: hash, ts: 1000, save: true, session: { hash, turn: 0 }, step: 0, seq: 0, tool: "look" },
    );
    sessionStore.putHistory(hash, { kind: "agent", messages: [{ role: "user", content: "hi" }] });
    await sessionStore.flush();
}
const recordOf = async (hash) => (await sessionStore.history(hash))?.nsDropped;

test("the handler writes a good record into the session's history", async () => {
    await seed("h1");
    assert.equal(pythonNamespaceDropped(GOOD, OFFSCREEN), true);
    await sessionStore.flush();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(await recordOf("h1"), { at: 1700000000000, reason: "tab-closed", names: ["a", "b"], total: 2 });
});

test("the handler refuses a sender with a tab, another extension and a page; nothing is written", async () => {
    await seed("h2");
    for (const sender of [{ ...OFFSCREEN, tab: { id: 3 } }, { ...OFFSCREEN, id: "other" }, { id: "test", url: "https://evil.example/" }, { id: "test", url: "chrome-extension://test/popup.html" }, undefined]) {
        assert.equal(pythonNamespaceDropped({ ...GOOD, run: "h2" }, sender), false, JSON.stringify(sender));
    }
    await sessionStore.flush();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await recordOf("h2"), undefined);
});

test("the handler refuses a malformed record", async () => {
    await seed("h3");
    const bad = [
        { run: 7 }, { run: "" }, { at: "now" }, { at: NaN }, { at: Infinity }, { reason: "nope" }, { reason: undefined }, { reason: "archived" }, { reason: "deleted" },
        { names: "a" }, { names: [1] }, { names: Array.from({ length: 51 }, (_, i) => `v${i}`) }, { total: -1 }, { total: 1.5 }, { total: "2" },
    ];
    for (const over of bad) assert.equal(pythonNamespaceDropped({ ...GOOD, run: "h3", ...over }, OFFSCREEN), false, JSON.stringify(over));
    await sessionStore.flush();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await recordOf("h3"), undefined);
});

test("an unknown list stays unknown through the handler: no names, no total", async () => {
    await seed("h4");
    assert.equal(pythonNamespaceDropped({ type: "PY_NS_DROPPED", run: "h4", at: 5, reason: "idle" }, OFFSCREEN), true);
    await sessionStore.flush();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(await recordOf("h4"), { at: 5, reason: "idle" });
});

test("the handler keeps 0 and 50 names and refuses 51", async () => {
    const names = (n) => Array.from({ length: n }, (_, i) => `v${i}`);
    await seed("h5");
    await seed("h6");
    await seed("h7");
    assert.equal(pythonNamespaceDropped({ ...GOOD, run: "h5", names: [], total: 0 }, OFFSCREEN), true);
    assert.equal(pythonNamespaceDropped({ ...GOOD, run: "h6", names: names(50), total: 50 }, OFFSCREEN), true);
    assert.equal(pythonNamespaceDropped({ ...GOOD, run: "h7", names: names(51), total: 51 }, OFFSCREEN), false);
    await sessionStore.flush();
    await new Promise((r) => setTimeout(r, 50));
    await sessionStore.flush();
    assert.deepEqual(await recordOf("h5"), { at: GOOD.at, reason: GOOD.reason, names: [], total: 0 });
    assert.deepEqual((await recordOf("h6"))?.names, names(50));
    assert.equal(await recordOf("h7"), undefined);
});

test("a page can start neither `PY_NS_DROPPED` nor reach it through the relay", async () => {
    const { readFileSync } = await import("node:fs");
    assert.doesNotMatch(readFileSync(new URL("../src/page-relay.ts", import.meta.url), "utf8"), /PY_NS_DROPPED/);
});

// --- the scrub ---

test("a name that carries the saved API key is stored through the scrub, never as it was", async () => {
    await seed("h9");
    store.apiKey = "sk-ns-dropped-secret-0123456789";
    try {
        assert.equal(pythonNamespaceDropped({ ...GOOD, run: "h9", names: ["ok", "sk-ns-dropped-secret-0123456789"], total: 2 }, OFFSCREEN), true);
        await sessionStore.flush();
        await new Promise((r) => setTimeout(r, 50));
        await sessionStore.flush();
        const rec = await recordOf("h9");
        assert.ok(rec, "the record is written");
        assert.equal(rec.names.length, 2);
        assert.equal(rec.names[0], "ok");
        assert.ok(!JSON.stringify(rec).includes("sk-ns-dropped-secret-0123456789"), JSON.stringify(rec));
    } finally { delete store.apiKey; }
});
