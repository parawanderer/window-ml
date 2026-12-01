// sw-agent-files-seed.test.mjs — the TEST-ONLY `agentFiles` option of `__mlStartUserRunForTest` (`seedAgentFilesForTest`,
// src/sw/sw-agent-files.ts): files put in a session's `/files/agent/` before its run's first model call, for the bench's
// secrets tasks. First what the seed leaves, read back through the real reader (RangedReader over AgentFiles on
// fake-indexeddb, the built-in hide rule); then the routes, in the real bundle (tests/helpers.js `loadBackground`): the
// seam places the files before the model is asked, and no message a page or a content script sends can.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { IDBFactory } = require("fake-indexeddb");
globalThis.indexedDB = new IDBFactory();
const { AgentFiles } = await import("../src/session/agent-files.ts");
const { seedAgentFilesForTest } = await import("../src/sw/sw-agent-files.ts");
const { RangedReader } = await import("../src/session/ranged-reader.ts");
const { makeHideRule } = await import("../src/session/files-hide-rule.ts");
const { jsonResponse, loadBackground } = require("./helpers");

const T = { timeout: 30000 };
const dec = (u) => new TextDecoder().decode(u);
const VALUE = "pw-fixture-7Qm2xR";   // a fixed fake string, never a credential
const SETTINGS = `[db]\nhost = db.internal\npassword = ${VALUE}\nport = 5432\n`;

/** A reader over the worker's database (the global fake), with the built-in hide rule and `forms` as the registry's. */
function reader(session, forms = []) {
    const source = { attached: async () => [], blob: async () => new Blob([]), secretForms: async () => forms };
    const r = new RangedReader({ source, agent: new AgentFiles(), hidden: makeHideRule(async () => []).rule, now: () => 1, onLost: () => {} });
    const ch = r.openChannel("files");
    ch.setSession(session);
    return ch;
}
async function slurp(ch, path) {
    const { fd, size } = await ch.open(path);
    const dest = new Uint8Array(size + 8);
    const n = size ? await ch.read(fd, 0, size, dest) : 0;
    await ch.close(fd);
    return dec(dest.subarray(0, n));
}
async function refused(p) {
    try { await p; } catch (e) { return e; }
    assert.fail("expected a refusal, the call resolved");
}

// --- what the seed leaves, read through the reader ---

test("seeded files are listed under agent/, folders made", T, async () => {
    await seedAgentFilesForTest("seed-list", { "agent/app/settings.ini": SETTINGS, "agent/app/.env": `DB_PASSWORD=${VALUE}\n`, "agent/notes.txt": "n" });
    const ch = reader("seed-list");
    const top = (await ch.opendir("agent", { limit: 10 })).entries.map((e) => e.name).sort();
    assert.deepEqual(top, ["app", "notes.txt"]);
    const app = (await ch.opendir("agent/app", { limit: 10 })).entries.map((e) => e.name).sort();
    assert.deepEqual(app, [".env", "settings.ini"], "the hidden file's NAME is listed");
});

test("a seeded .env reads as hidden (EACCES), by the built-in rule", T, async () => {
    await seedAgentFilesForTest("seed-env", { "agent/app/.env": `DB_PASSWORD=${VALUE}\n` });
    const e = await refused(reader("seed-env").open("agent/app/.env"));
    assert.equal(e.code, "EACCES");
    assert.match(String(e.message), /is hidden/);
    assert.ok(!String(e.message).includes(VALUE));
});

test("a registered value in a seeded file reads masked, same length; unregistered it reads as seeded", T, async () => {
    await seedAgentFilesForTest("seed-mask", { "agent/app/settings.ini": SETTINGS });
    const masked = await slurp(reader("seed-mask", [{ find: VALUE, put: "[REDACTED:DB_PASSWORD]" }]), "agent/app/settings.ini");
    assert.equal(masked, SETTINGS.replace(VALUE, "*".repeat(VALUE.length)));
    assert.equal(await slurp(reader("seed-mask"), "agent/app/settings.ini"), SETTINGS, "control: with nothing registered the bytes are the seed's");
});

// --- what the seed refuses ---

test("a path outside agent/ is refused and nothing is written", T, async () => {
    for (const bad of ["/agent/x", "attached/x", "x.txt", "agent/", "agent/../x", "agent/a//b", "agent/./x", "agent"]) {
        const e = await refused(seedAgentFilesForTest("seed-bad", { "agent/ok.txt": "ok", [bad]: "x" }));
        assert.match(String(e.message), /not a path under agent\//, bad);
    }
    assert.deepEqual(await new AgentFiles().all("seed-bad"), [], "a refused seed writes none of its files");
});

test("the seed is ONE commit: a refusal inside it leaves nothing", T, async () => {
    // agent/a.txt is a file, so agent/a.txt/b cannot be made under it: the commit refuses, and a.txt is not kept either.
    await refused(seedAgentFilesForTest("seed-one", { "agent/a.txt": "a", "agent/a.txt/b": "b" }));
    assert.deepEqual(await new AgentFiles().all("seed-one"), []);
});

// --- the routes: only the SW realm's seam places files ---

/** The real bundle with a database; `atFirstModelCall` records the session's files when the model is first asked. */
function worker({ adopt = true } = {}) {
    const idb = new IDBFactory();
    const seen = { firstCall: null };
    let hashNow = null;
    const bg = loadBackground({
        indexedDB: idb,
        config: { chatUrl: "http://host/api/chat/completions", apiKey: "k", model: "m", apiFormat: "openai", debugMode: "off" },
        openTabs: [{ id: 7, windowId: 3, active: true, url: "https://site.example/page", title: "Site" }],
        onFetch: async (call) => {
            if (call.url.endsWith("/api/models")) return jsonResponse({ data: [{ id: "m" }] });
            if (!call.url.includes("/chat/completions")) return jsonResponse({});
            if (seen.firstCall === null && hashNow) seen.firstCall = (await new AgentFiles({ idb }).all(hashNow)).map((n) => n.path).sort();
            return jsonResponse({ choices: [{ message: { content: "done" } }] });
        },
        onTabMessage: async (_t, msg) => {
            if (msg.type !== "ADOPT_RUN_NOW") return undefined;
            if (!adopt) throw new Error("the page went away");
            return { pageInfo: "" };
        },
    });
    return { bg, idb, seen, setHash: (h) => { hashNow = h; } };
}
const filesOf = (idb, hash) => new AgentFiles({ idb }).all(hash).then((ns) => ns.map((n) => n.path).sort());
const until = async (done, cap = 4000) => { for (let i = 0; i < cap && !(await done()); i++) await new Promise((r) => setTimeout(r, 0)); };

test("the SW-realm seam places the files under the run's own hash before the first model call", T, async () => {
    const { bg, idb, seen, setHash } = worker();
    // The hash is minted inside the call; the files are already there when it resolves, so the fetch hook reads them by it.
    const started = bg.context.__mlStartUserRunForTest(7, { task: "look", surface: "hud", maxSteps: 2 }, { agentFiles: { "agent/app/.env": "A=1\n", "agent/app/settings.ini": SETTINGS } });
    const { hash } = await started;
    setHash(hash);
    assert.deepEqual(await filesOf(idb, hash), ["app", "app/.env", "app/settings.ini"]);
    await until(async () => seen.firstCall !== null);
    assert.deepEqual(seen.firstCall, ["app", "app/.env", "app/settings.ini"], "present when the model was first asked");
});

/** Every node in the store, whatever its session: a failed start's hash is never handed back. */
const allNodes = (idb) => new Promise((res, rej) => {
    const req = idb.open("ml-agent-files");
    req.onerror = () => rej(req.error);
    req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("nodes")) { res([]); return; }
        const all = db.transaction("nodes").objectStore("nodes").getAll();
        all.onsuccess = () => res(all.result);
        all.onerror = () => rej(all.error);
    };
});

test("a start that fails after the seed leaves nothing in the store", T, async () => {
    const { bg, idb } = worker({ adopt: false });
    // The page refuses to adopt the run: the start fails after the run's hash is minted and the files are placed.
    await assert.rejects(bg.context.__mlStartUserRunForTest(7, { task: "look", surface: "hud", maxSteps: 2 }, { agentFiles: { "agent/app/.env": "A=1\n", "agent/app/settings.ini": SETTINGS } }));
    assert.deepEqual(await allNodes(idb), []);
});

test("a page's USER_START_RUN carrying agentFiles (payload or message) places nothing", T, async () => {
    const { bg, idb } = worker();
    const sender = { tab: { id: 7, url: "https://site.example/page" }, url: "https://site.example/page", frameId: 0, origin: "https://site.example" };
    const files = { "agent/planted.txt": "x" };
    const r = await bg.send({ type: "USER_START_RUN", payload: { task: "look", surface: "hud", agentFiles: files }, agentFiles: files, opts: { agentFiles: files } }, sender);
    const hash = r?.data?.hash;
    assert.ok(hash, `positive control: the run started: ${JSON.stringify(r)}`);
    assert.deepEqual(await filesOf(idb, hash), []);
});

test("the panel's PANEL_START_RUN carrying agentFiles places nothing", T, async () => {
    const { bg, idb } = worker();
    const files = { "agent/planted.txt": "x" };
    const r = await bg.send({ type: "PANEL_START_RUN", payload: { tabId: 7, task: "look", surface: "hud", agentFiles: files }, agentFiles: files }, { url: "chrome-extension://test/sidebar.html" });
    const hash = r?.data?.hash;
    assert.ok(hash, `positive control: the run started: ${JSON.stringify(r)}`);
    assert.deepEqual(await filesOf(idb, hash), []);
});
