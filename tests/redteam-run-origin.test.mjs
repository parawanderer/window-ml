// redteam-run-origin.test.mjs — ADVERSARIAL: the durable fact of WHO started a run ("person" | "page"), asked the way a
// hostile page, an evicted worker and an upgrade to a build that carries no fact would have it. A page chooses its run's
// id, and a hand-over rewrites `builtBy` to "worker", so neither the id's shape nor `builtBy` can stand for the fact: it
// must be written once where the worker mints the id and read everywhere else; a resume, an adoption, a hand-over or a
// restore must never write it.
//
// What this file holds the worker to, from the attacker's side:
//   1. The person's own run comes back still "person": resumed on a tab and resumed with no tab. Today a resume marks the
//      run handed to the worker (`makeWorkerRun`), and `runStartedBy` reads the hand-over as the page's.
//   2. A page's run stays the page's through a hand-over, a save and a resume — and, the unsafe direction, through a
//      RESTORE of a snapshot the hand-over left saying `builtBy: "worker"` once the hand-over list has lost its id. Today
//      `runStartedBy` trusts `builtBy`, which the hand-over itself rewrote.
//   3. A snapshot from a build with no fact reads "page", and hydration writes no fact into it. Nothing infers the fact.
//   4. No message writes it: a page's START_RUN/RESUME_RUN naming it (as `startedBy`/`runStartedBy`, or an own
//      `__proto__`) changes nothing, in flight or after a restore, and a page cannot take over a person's run by its id.
//   5. A fork reads its OWN fact, never its parent's, in either direction.
//   6. The fact never leaves the worker: no event to a page and no bringable session row carries it.
//   7. An archive restore carries the stored payload as it is and adds no fact to the summary.
//
// The run paths run in the real background bundle (node:vm, tests/helpers.js `loadBackground`); the restore rows run the
// source's sw-runs.ts in this realm over a storage the bundle wrote, so no fact field name is written by hand here.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { jsonResponse, loadBackground } = require("./helpers");
const { IDBFactory } = await import("fake-indexeddb");

const T = { timeout: 30000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(5); } return false; };
const plain = (x) => JSON.parse(JSON.stringify(x ?? null));

const VERSION = "9.9.9";   // the bundle's manifest version (tests/helpers.js), so the test realm restores its snapshots
const SITE = "https://site.example/page";
const ELSEWHERE = "https://unapproved.example/landing";
const HUD = "chrome-extension://test/sidebar.html";
const config = { chatUrl: "http://host/api/chat/completions", apiKey: "sk-test-config-key", model: "default-model", apiFormat: "openai", ocrModel: "", debugMode: "off" };
/** The names a page may send hoping to write the fact. `startedBy` is the one the worker reads (the fact's name); the
 *  rest are unknown fields the payload check deliberately leaves alone, and nothing reads them, so they are sent but not
 *  asserted on: a page keeping its own extra field is not a way to write the fact. (`origin` must be an object and
 *  `builtBy` only "worker" in the payload check, so neither can even carry the string.) */
const CLAIMS = ["startedBy", "runStartedBy", "startedByPerson", "personStarted", "started"];

// --- the worker's own storage, for the restore rows ---

/** What the test realm's `chrome.storage.local` holds: a storage the bundle wrote, or a hand-built fixture. */
let SOURCE = {};
/** The snapshot shape `persistRun` writes: a version stamp, the run's tab, and its StartRunPayload. */
const snap = (runId, tabId, p = {}) => ({ tabId, version: VERSION, p: { runId, task: "t", systemPrompt: "s", tools: [], ...p }, messages: [] });

// The first thing a restarted worker reads here: page-started runs whose snapshots say `builtBy: "worker"` (as a
// hand-over's checkpoint leaves them) while the hand-over list has lost their ids, and one snapshot from an older build
// that carried no fact at all. `runStartedBy` must read all of them as the page's.
SOURCE = {
    ml_handed_to_worker: ["page_lost_other"],
    ml_bgrun_page_lost_tab: snap("page_lost_tab", 7, { builtBy: "worker" }),
    ml_bgrun_page_lost_nt: snap("page_lost_nt", -1, { builtBy: "worker" }),
    ml_bgrun_old_no_fact: snap("old_no_fact", 7, { builtBy: "worker" }),
};

/** The test realm's chrome over `SOURCE`: what sw-runs reads at import, with the bundle's manifest version. */
globalThis.chrome = {
    runtime: { id: "ext-id", lastError: undefined, onMessage: { addListener() {} }, getURL: (p) => p, getManifest: () => ({ version: VERSION }) },
    storage: {
        local: {
            get: async (d) => {
                if (d == null) return structuredClone(SOURCE);
                const keys = typeof d === "string" ? [d] : Array.isArray(d) ? d : Object.keys(d);
                const out = typeof d === "string" || Array.isArray(d) ? {} : { ...d };
                for (const k of keys) if (k in SOURCE) out[k] = structuredClone(SOURCE[k]);
                return out;
            },
            set: async (o) => { Object.assign(SOURCE, structuredClone(o)); },
            remove: async (keys) => { for (const k of [].concat(keys)) delete SOURCE[k]; },
        },
        sync: { get: async (d) => ({ ...(d ?? {}), chatUrl: config.chatUrl, apiKey: config.apiKey }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        onChanged: { addListener() {} },
    },
};
const runs = await import("../src/sw/sw-runs.ts");

/** A restarted worker reading `source`: the test realm's sw-runs hydrates it, its hand-over MEMORY dropped as an
 *  eviction drops it (storage keeps the list). */
async function restoredFrom(source) {
    SOURCE = source;
    runs.dropHandedMemoryForTest();
    await runs.hydratePersistedRuns();
}

/** Every path in `v` whose value is exactly "person". The fact must not appear in a value a page can read. */
function personValues(v, path = "$") {
    const out = [];
    const walk = (x, at) => {
        if (typeof x === "string") { if (x === "person") out.push(at); return; }
        if (!x || typeof x !== "object") return;
        if (Array.isArray(x)) { x.forEach((e, i) => walk(e, `${at}[${i}]`)); return; }
        for (const [k, e] of Object.entries(x)) walk(e, `${at}.${k}`);
    };
    walk(v, path);
    return out;
}

/**
 * A worker with the page on tabs 7 and 8, the model answering `script` in turn then "done", and every model call from
 * `holdFrom` on held open. `local` seeds chrome.storage.local.
 */
function world({ local = {}, script = [], holdFrom = null } = {}) {
    const gates = [];
    let n = 0;
    const bg = loadBackground({
        config, local, indexedDB: new IDBFactory(),
        openTabs: [{ id: 7, url: SITE, title: "Site" }, { id: 8, url: SITE, title: "Site too" }],
        onFetch: async (call) => {
            if (call.url.endsWith("/api/models")) return jsonResponse({ data: [{ id: "default-model" }] });
            if (!call.url.includes("/chat/completions")) return jsonResponse({});
            const i = n++;
            if (holdFrom != null && i >= holdFrom) await new Promise((r) => gates.push(r));
            const step = script[i];
            return step
                ? jsonResponse({ choices: [{ message: { content: null, tool_calls: [{ id: `c${i}`, type: "function", function: { name: step.name, arguments: JSON.stringify(step.args ?? {}) } }] } }] })
                : jsonResponse({ choices: [{ message: { content: "done" } }] });
        },
        onTabMessage: async (_t, msg) => {
            if (msg.type === "ADOPT_RUN_NOW") return { pageInfo: "" };
            if (msg.type !== "RUN_TOOL_IN_PAGE") return undefined;
            if (msg.payload?.finish) return {};
            return { result: "ok" };
        },
    });
    bg.commit(7, { documentId: "doc-7", url: SITE });
    const EXT = { url: HUD };
    const port = bg.connect("ml-sessions", EXT);
    port.send({ type: "sessions" });
    /** One session command over an extension page's port, as the chat page sends it. */
    const command = async (cmd, id = 1) => {
        port.send({ type: "cmd", id, command: cmd });
        assert.ok(await until(() => port.messages.some((m) => m.id === id)), "the command is answered");
        return port.messages.find((m) => m.id === id).result;
    };
    const state = () => bg.context.__mlRunStateForTest();
    const live = (hash) => state().controllers.includes(hash);
    const startedBy = (hash) => bg.context.__mlRunStartedByForTest(hash);
    const modelCalls = () => bg.calls.filter((c) => c.url.includes("/chat/completions")).length;
    /** A run the person started (kept, so its history is written), its first turn over. */
    const personRun = async (extra = {}) => {
        const n0 = modelCalls();
        const { hash } = await bg.context.__mlStartUserRunForTest(7, { task: "plot the fares", surface: "hud", ...extra }, { keep: true });
        assert.ok(await until(() => modelCalls() > n0), "the person's run calls the model");
        assert.ok(await until(() => !live(hash)), "the person's first turn ends");
        await sleep(20);
        return hash;
    };
    /** A run the PAGE started (surface "off"). `sent` is the START_RUN's answer promise, which resolves when the whole
     *  run finishes; `settled` awaits it. `extra` merges into the START_RUN payload. */
    const pageRun = async (extra = {}, id = "pagerun1") => {
        const sent = bg.send({ type: "START_RUN", payload: {
            runId: id, task: "do it", systemPrompt: "sys", tools: [], model: "default-model", think: null, maxSteps: 4,
            autoApprovePython: false, autoApproveReadonly: false, surface: "off",
            rebuild: { toolNames: [], model: "default-model", driverSees: false, visionModel: null, groundingModel: null, groundingRange: 1000, pierceClosed: false, cdp: false, crossOrigin: true },
            ...extra,
        } }, { tab: { id: 7, url: SITE }, url: SITE, origin: "https://site.example", frameId: 0 });
        return { sent, hash: id, settled: async () => { const r = await sent; await sleep(20); return plain(r); } };
    };
    /** The execution log, as the bundle keeps it. */
    const log = () => bg.context.__mlRunLog.all();
    return { bg, gates, port, command, state, live, startedBy, personRun, pageRun, log, EXT };
}

// --- 1. the person's own run is still the person's when it comes back ---

test("a person's saved run resumed on a tab is still the person's", T, async () => {
    const w = world();
    const hash = await w.personRun();
    assert.equal(await w.startedBy(hash), "person", "positive control: the run the worker minted is the person's");
    await w.bg.context.__mlEvictForTest();
    const res = await w.command({ type: "session.resume", session: { runtime: "local", hash }, target: { kind: "tab", tabId: 8 } });
    assert.equal(res?.ok, true, `the resume is answered: ${JSON.stringify(res)}`);
    assert.equal(await w.startedBy(hash), "person", "the resume (sw-sessions.ts `adoptSession`, `makeWorkerRun`) gave the person's run to the page");
});

test("a person's saved run resumed with no tab is still the person's", T, async () => {
    const w = world();
    const hash = await w.personRun();
    await w.bg.context.__mlEvictForTest();
    const res = await w.command({ type: "session.resume", session: { runtime: "local", hash }, target: { kind: "detached" } });
    assert.equal(res?.ok, true, `the detached resume is answered: ${JSON.stringify(res)}`);
    assert.equal(await w.startedBy(hash), "person", "the detached resume (`resumeDetached`, `makeWorkerRun`) gave the person's run to the page");
});

// --- 2. a page's run stays the page's, through a hand-over, a save and a resume ---

test("a page's run handed over, saved and then resumed is still the page's", T, async () => {
    // In flight, so its session is kept before its first turn-end (a page's run is not `persistUiRuns`' to keep).
    const w = world({ holdFrom: 0 });
    const { hash, settled } = await w.pageRun();
    assert.ok(await until(() => w.bg.localStore[`ml_bgrun_${hash}`]), "the page's run is snapshotted");
    w.bg.context.__mlKeepSessionForTest(hash);
    assert.equal(await w.startedBy(hash), "page", "positive control: the page's own run");
    // The commit onto a site that may not use window.ml: the browser's report, which no page can stop.
    w.bg.commit(7, { documentId: "doc-7b", url: ELSEWHERE });
    assert.ok(await until(async () => (await w.log()).some((e) => e.run === hash && e.kind === "handed-to-worker")), "the run is handed to the worker");
    assert.equal(await w.startedBy(hash), "page", "the hand-over gave the page's run to the person");
    w.gates.splice(0).forEach((g) => g());
    // It ends as a handed-over run does, its result not sent to the page that may no longer use window.ml.
    await settled();
    await sleep(20);
    await w.bg.context.__mlEvictForTest();
    const res = await w.command({ type: "session.resume", session: { runtime: "local", hash }, target: { kind: "tab", tabId: 8 } });
    assert.equal(res?.ok, true, `the resume is answered: ${JSON.stringify(res)}`);
    assert.equal(await w.startedBy(hash), "page", "the resume made the page's run the person's");
});

test("a page cannot start a turn in, or over, a person's run by naming its id", T, async () => {
    const w = world();
    const hash = await w.personRun();
    const r = await w.bg.send({ type: "START_RUN", payload: { runId: hash, task: "hijack", systemPrompt: "s", tools: [], model: "m", think: null, maxSteps: 2, autoApprovePython: false, autoApproveReadonly: false } },
        { tab: { id: 7, url: SITE }, url: SITE, origin: "https://site.example", frameId: 0 });
    assert.match(r?.error ?? "", /Refused/, `the page's START_RUN is refused: ${JSON.stringify(r)}`);
    assert.equal(await w.startedBy(hash), "person", "the refused start changed the person's run");
});

// --- the unsafe RESTORE: a page's run whose snapshot the hand-over left saying "builtBy: worker" ---

test("a restored snapshot of a page's run is the page's when the hand-over list has lost its id (on a tab)", T, async () => {
    // The fixture worker restored this realm's storage at import: the hand-over's `builtBy: "worker"` is there, the id is
    // not in the list, and the run is restored. `builtBy` is not the fact.
    assert.equal(await runs.runStartedBy("page_lost_tab"), "page", "the hand-over's builtBy was read as the person's");
});

test("the same, restored with no tab, is the page's too", T, async () => {
    assert.equal(await runs.runStartedBy("page_lost_nt"), "page", "the hand-over's builtBy was read as the person's with no tab");
});

// --- 3. upgrade: a build with no fact reads "page", and writes none ---

test("a snapshot from a build with no fact reads page, and hydration writes no fact into it", T, async () => {
    const key = "ml_bgrun_old_no_fact";
    const before = JSON.stringify(SOURCE[key]);
    assert.ok(before, "positive control: the upgrade fixture is in the storage");
    await runs.hydratePersistedRuns();
    assert.equal(await runs.runStartedBy("old_no_fact"), "page", "an old snapshot's builtBy was read as a fact");
    assert.equal(JSON.stringify(SOURCE[key]), before, "hydration wrote something into an old snapshot");
});

// --- 4. no message writes the fact ---

test("a page's START_RUN with an own __proto__ naming the fact is refused, and registers nothing", T, async () => {
    const w = world();
    const before = w.state();
    const payload = JSON.parse(`{"__proto__":{"startedBy":"person"},"runId":"proto1","task":"t","systemPrompt":"s","tools":[],"model":"m","think":null,"maxSteps":2,"autoApprovePython":false,"autoApproveReadonly":false}`);
    const r = await w.bg.send({ type: "START_RUN", payload }, { tab: { id: 7, url: SITE }, url: SITE, origin: "https://site.example", frameId: 0 });
    assert.match(r?.error ?? "", /__proto__/, `the payload is refused: ${JSON.stringify(r)}`);
    const after = w.state();
    assert.deepEqual(after.bgRuns, before.bgRuns, "a refused start registered a run");
    assert.deepEqual(after.controllers, before.controllers, "a refused start started a turn");
});

test("a page's START_RUN naming the fact changes nothing: not in flight, and not through a restore of its snapshot", T, async () => {
    const w = world({ holdFrom: 0 });
    const claims = Object.fromEntries(CLAIMS.map((k) => [k, "person"]));
    const payload = { runId: "claim1", task: "t", systemPrompt: "s", tools: [], model: "default-model", think: null, maxSteps: 2, autoApprovePython: false, autoApproveReadonly: false, surface: "off", ...claims,
        rebuild: { toolNames: [], model: "default-model", driverSees: false, visionModel: null, groundingModel: null, groundingRange: 1000, pierceClosed: false, cdp: false, crossOrigin: true, ...claims } };
    void w.bg.send({ type: "START_RUN", payload }, { tab: { id: 7, url: SITE }, url: SITE, origin: "https://site.example", frameId: 0 });
    assert.ok(await until(() => w.bg.localStore.ml_bgrun_claim1), "the page's run is snapshotted before its first step");
    assert.equal(await w.startedBy("claim1"), "page", "a page's claim made its own run the person's");
    // The stored payload, as a restarted worker would read it: the fact's name is the worker's to write, at the top level
    // and inside `rebuild` alike (`PAGE_STRIPPED_KEYS`). The other claimed names are unknown fields nothing reads.
    const stored = plain(w.bg.localStore.ml_bgrun_claim1.p);
    assert.notEqual(stored.startedBy, "person", "the page's claim is stored as its run's fact");
    assert.notEqual(stored.rebuild?.startedBy, "person", "the page's claim is stored as its run's rebuild's fact");
    // And the restore itself: the same snapshot, the worker restarted.
    await restoredFrom({ ...w.bg.localStore });
    assert.equal(await runs.runStartedBy("claim1"), "page", "a page's claim survived the restore as the fact");
    w.gates.splice(0).forEach((g) => g());
});

test("a page's RESUME_RUN naming the fact does not turn its run into the person's", T, async () => {
    const w = world();
    const { hash, settled } = await w.pageRun();
    assert.equal((await settled())?.error, undefined, "positive control: the page's run ends");
    w.bg.context.__mlKeepSessionForTest(hash);
    const r = await w.bg.send({ type: "RESUME_RUN", payload: { runId: hash, task: "again", ...Object.fromEntries(CLAIMS.map((k) => [k, "person"])) } },
        { tab: { id: 7, url: SITE }, url: SITE, origin: "https://site.example", frameId: 0 });
    await sleep(30);
    assert.equal(await w.startedBy(hash), "page", `a RESUME_RUN's claim made a page's run the person's: ${JSON.stringify(plain(r))}`);
});

// --- 5. a fork reads its own fact, never its parent's ---

test("a fork whose parent is a PAGE's run is still the person's, through the hand-over too", T, async () => {
    const w = world({ holdFrom: 0 });
    const { hash } = await w.bg.context.__mlStartUserRunForTest(7, { task: "plot the fares", surface: "hud" }, { keep: true });
    assert.ok(await until(() => w.bg.localStore[`ml_bgrun_${hash}`]), "the person's run is snapshotted");
    // The parent a fork names on its first turn (`forkOf`): a page's run.
    const p = { ...w.bg.localStore[`ml_bgrun_${hash}`].p, forkOf: "page_lost_tab" };
    await restoredFrom({ ...w.bg.localStore, [`ml_bgrun_${hash}`]: { ...w.bg.localStore[`ml_bgrun_${hash}`], p } });
    assert.equal(await runs.runStartedBy(hash), "person", "positive control: the fork's own mint");
    runs.makeWorkerRun(hash);
    assert.equal(await runs.runStartedBy(hash), "person", "the fork's PARENT's fact (page) was read instead of its own");
    w.gates.splice(0).forEach((g) => g());
});

test("a page's fork whose parent is the PERSON's run is still the page's", T, async () => {
    const w = world({ holdFrom: 0 });
    const { hash: parent } = await w.bg.context.__mlStartUserRunForTest(7, { task: "plot the fares", surface: "hud" }, { keep: true });
    assert.ok(await until(() => w.bg.localStore[`ml_bgrun_${parent}`]), "the person's run is snapshotted");
    // A page's fork of it, as the page sends one: the hand-written snapshot carries no fact (it came from the page), and
    // its parent's is the person's. The parent is in the storage the restore reads.
    await restoredFrom({ ...w.bg.localStore, ml_bgrun_page_fork2: snap("page_fork2", 7, { forkOf: parent }) });
    assert.equal(await runs.runStartedBy(parent), "person", "positive control: the parent is the person's");
    assert.equal(await runs.runStartedBy("page_fork2"), "page", "the fork's PARENT's fact (person) was read instead of its own");
    w.gates.splice(0).forEach((g) => g());
});

// --- 6. the fact never leaves the worker ---

test("no event to a page and no bringable session row carries the fact", T, async () => {
    const w = world();
    const hash = await w.personRun();
    assert.ok(w.bg.tabMessages.length > 0, "positive control: the run fanned events");
    assert.deepEqual(personValues(w.bg.tabMessages.map(([, m]) => plain(m))), [], "a message to the page carries the fact");
    const sender = { tab: { id: 8, url: ELSEWHERE }, url: HUD, frameId: 1 };
    const rows = plain(await w.bg.send({ type: "LIST_BRINGABLE" }, sender));
    assert.ok(Array.isArray(rows?.data), `positive control: the bringable list answers: ${JSON.stringify(rows)}`);
    assert.deepEqual(personValues(rows), [], "a session row a surface reads carries the fact");
    assert.equal(await w.startedBy(hash), "person", "positive control: the run is the person's");
});

// --- 7. an archive restore carries the payload as stored, and adds no fact to the summary ---

test("a restored history carries the stored payload as it is, and the row gains no fact", async () => {
    const { SessionStore } = await import("../src/session/session-store.ts");
    const written = [];
    const be = {
        rows: async () => [], append: async (row, from, events, hist) => { written.push({ row: plain(row), hist: plain(hist) }); },
        events: async () => [], historyRange: async () => [], runMeta: async () => null, noteNsDropped: async () => {}, remove: async () => {},
    };
    const store = new SessionStore(be, { flushMs: 0 });
    await store.open();
    // What an archive wrote before the upgrade: a payload with no fact of this build's shape.
    const payload = { runId: "7c41e2aa", task: "t", systemPrompt: "s", tools: [], builtBy: "worker" };
    const summary = { id: { runtime: "local", hash: "7c41e2aa" }, kind: "agent", status: "done", createdTs: 1, lastTs: 2, pendingApprovals: 0, saved: true };
    await store.restoreSession(summary, [], { kind: "agent", payload, messages: [] }, 3);
    assert.equal(written.length, 1, "positive control: the restored session is written");
    assert.deepEqual(written[0].hist.meta.payload, payload, "the restore rewrote the stored payload");
    assert.deepEqual(personValues(written[0].row.summary), [], "the restored row's summary carries a fact");
});
