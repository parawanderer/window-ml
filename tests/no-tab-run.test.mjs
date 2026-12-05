// no-tab-run.test.mjs — a run with NO tab (docs/spec/TABLESS_RUN.md): a worker-built run whose tab closes goes on with
// none, its page tools answered with how it gets a page, its session row marked held with no tab, and a move onto a tab
// gives it one again.
//
// Each test is a run in the real bundle (`dist/background.js` in node:vm, tests/helpers.js `loadBackground`), the page
// played by `onTabMessage` and the model by `script`, one reply per model call.
import { test } from "node:test";
import assert from "node:assert";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { jsonResponse, loadBackground } = require("./helpers");

const SITE_URL = "https://site.example/page";
const OTHER_URL = "https://other.example/doc";
const HUD_URL = "chrome-extension://test/sidebar.html";
const PAGE = { url: "chrome-extension://test/sidebar/chat.html" };
const T = { timeout: 30000 };
const tick = () => new Promise((r) => setTimeout(r, 0));
/** Waits until `done()` holds, for at most `cap` macrotasks. */
async function until(done, cap = 4000) { for (let i = 0; i < cap && !done(); i++) await tick(); return done(); }
/** Not read-only, so it goes to the gate and then to the page. */
const exec = { name: "exec", args: { js: "document.body.remove()" } };
const hudOn = (tabId) => ({ tab: { id: tabId, url: OTHER_URL }, url: HUD_URL, frameId: 1 });
const shellOn = (tabId) => ({ tab: { id: tabId, url: SITE_URL }, url: SITE_URL, origin: "https://site.example", frameId: 0 });

/**
 * A worker-built run on tab 7 ("Site"), with tab 8 ("Other") open. `script` is the model's replies (tool calls, then
 * "done" once it runs out). `onExec(tab, msg)` answers a page exec (default "ran on <tab>").
 * @returns the worker, the run id, `script`, `turns()`, `pageCalls()` (every RUN_TOOL_IN_PAGE call that is not a
 *  preview), `bodies()` (every model request), `rows()` (the session list as a chat page sees it)
 */
async function run({ first = [exec], onExec, indexedDB, keep = false, detached = false, openCreated = false, deniedOrigins = [], holdFirst, onAdopt, req = {}, local, redirectTo, ask, holdAt = 0 } = {}) {
    const script = [...first];
    let bg;
    let modelCalls = 0;
    bg = loadBackground({
        openCreated, deniedOrigins,
        ...(local ? { local } : {}),
        // `redirectTo`: the tab a navigate opens (4243) reports that page once loaded, as after a server redirect.
        // A function is read at each answer, so a row can move the tab on.
        ...(redirectTo ? { onTabsGet: (id, answer) => { const to = typeof redirectTo === "function" ? redirectTo() : redirectTo; if (id === 4243 && to) { answer.url = to; answer.title = new URL(to).host; } } } : {}),
        config: { chatUrl: "http://host/api/chat/completions", apiKey: "k", model: "m", apiFormat: "openai", debugMode: "off" },
        ...(indexedDB ? { indexedDB } : {}),
        openTabs: [
            { id: 7, windowId: 3, active: false, url: SITE_URL, title: "Site" },
            { id: 8, windowId: 3, active: true, url: OTHER_URL, title: "Other" },
        ],
        onFetch: async (call) => {
            if (call.url.endsWith("/api/models")) return jsonResponse({ data: [{ id: "m" }] });
            if (!call.url.includes("/chat/completions")) return jsonResponse({});
            if (modelCalls++ === holdAt && holdFirst) await holdFirst;
            const step = script.shift();
            if (!step) return jsonResponse({ choices: [{ message: { content: "done" } }] });
            return jsonResponse({ choices: [{ message: { content: null, tool_calls: [{ id: `c${Math.random()}`, type: "function", function: { name: step.name, arguments: JSON.stringify(step.args) } }] } }] });
        },
        onTabMessage: async (t, msg) => {
            if (msg.type === "ADOPT_RUN_NOW") return onAdopt ? onAdopt(t) : { pageInfo: "" };
            if (msg.type === "ML_DEBUG_TO_PAGE" && msg.event?.awaitingApproval) void bg.send({ type: "SET_APPROVAL", payload: { runId: msg.event.id, seq: msg.event.seq, decision: true } }, shellOn(t));
            // `ask(kind)`: a nested ask (an arrival's) answered as the card answers it; true approves.
            if (ask && msg.type === "ML_DEBUG_TO_PAGE") for (const a of msg.event?.asks ?? []) void bg.send({ type: "SET_APPROVAL", payload: { runId: msg.event.id, seq: msg.event.seq, ask: a.id, decision: ask(a.kind) === true } }, shellOn(t));
            if (msg.type !== "RUN_TOOL_IN_PAGE") return undefined;
            if (msg.payload.finish || msg.payload.renderOnly || msg.payload.precheck || msg.payload.readonlyTry) return {};
            return onExec ? onExec(t, msg) : { result: `ran on ${t}` };
        },
    });
    bg.commit?.(7, { documentId: "doc-7", url: SITE_URL });
    bg.commit?.(8, { documentId: "doc-8", url: OTHER_URL });
    const port = bg.connect("ml-sessions", PAGE);
    port.send({ type: "sessions" });
    const rows = () => {
        const map = new Map();
        for (const m of port.messages) {
            if (m.type !== "index") continue;
            const u = m.update;
            if (u.type === "snapshot") { map.clear(); for (const s of u.sessions) map.set(s.id.hash, s); }
            else if (u.type === "upsert") map.set(u.session.id.hash, u.session);
            else if (u.type === "remove") map.delete(u.id.hash);
        }
        return map;
    };
    // `detached`: started the chat page's way with "No tab" (`agent.start`, a `detached` target), not on tab 7.
    const { hash } = detached ? await startDetached(port) : await bg.context.__mlStartUserRunForTest(7, { task: "probe", surface: "hud", maxSteps: 6, ...req }, keep ? { keep: true } : undefined);
    const turns = () => bg.tabMessages.map((a) => a[1]).filter((m) => m?.type === "ML_DEBUG_TO_PAGE" && m.event?.kind === "agent-result" && m.event.id === hash).length
        + port.messages.filter((m) => m.type === "event" && m.event?.kind === "agent-result" && m.event.id === hash).length;
    const pageCalls = () => bg.tabMessages.filter(([, m]) => m?.type === "RUN_TOOL_IN_PAGE" && m.payload?.name && !m.payload.precheck && !m.payload.readonlyTry && !m.payload.renderOnly && !m.payload.finish);
    const bodies = () => bg.calls.filter((c) => c.url.includes("/chat/completions")).map((c) => c.body);
    const live = () => bg.context.__mlRunStateForTest().controllers.includes(hash);
    return { bg, hash, script, turns, pageCalls, bodies, rows, live, port };
}
/** Starts a run with no tab over the session channel, as the start form's "No tab" does; returns its hash. */
async function startDetached(port, id = 900) {
    port.send({ type: "cmd", id, command: { type: "agent.start", runtime: "local", task: "probe", maxSteps: 6, target: { kind: "detached" } } });
    assert.ok(await until(() => port.messages.some((m) => m.type === "result" && m.id === id)), "agent.start is answered");
    const answer = port.messages.find((m) => m.type === "result" && m.id === id).result;
    assert.equal(answer.ok, true, `agent.start with no tab starts: ${JSON.stringify(answer)}`);
    return { hash: answer.data.session.hash };
}
/** What the model read back for each tool call, oldest first. */
const toolResults = (body) => (body?.messages ?? []).filter((m) => m.role === "tool").map((m) => String(m.content));
/** Sends a message to the session the way the chat page does, and waits for the turn it starts to end. */
async function send(r, text, id = 1) {
    r.port.send({ type: "cmd", id, command: { type: "session.send", session: { runtime: "local", hash: r.hash }, text } });
    assert.ok(await until(() => r.port.messages.some((m) => m.type === "result" && m.id === id)), "the send is answered");
    const answer = r.port.messages.find((m) => m.type === "result" && m.id === id).result;
    if (answer.ok) assert.ok(await until(() => !r.live()), "the turn it started ends");
    return answer;
}

// --- a worker-built run whose tab closes: it is held with no tab ---

test("a settled run whose tab closes is held with no tab: its row says so, keeps its page, and is not interrupted", T, async () => {
    const r = await run();
    assert.ok(await until(() => r.turns() >= 1 && !r.live()), "the first turn settles");
    r.bg.closeTab(7);
    assert.ok(await until(() => r.rows().get(r.hash)?.background?.noTab === true), "the row is marked held with no tab");
    const row = r.rows().get(r.hash);
    // The closing also set the release's deadline (sw-release.ts), which the same row carries.
    const { releaseAt, ...rest } = row.background;
    assert.deepEqual(rest, { running: 0, waiting: 0, noTab: true });
    assert.equal(typeof releaseAt, "number", "the release deadline is on the row too");
    assert.equal(row.page?.tabId, undefined, "no tab is named");
    assert.equal(row.page?.url, SITE_URL, "the page it worked on still is");
    assert.notEqual(row.status, "interrupted", "a held run is not over");
    const log = (await r.bg.context.__mlRunLog.all()).filter((e) => e.run === r.hash && e.subsystem === "tab" && e.kind === "no-tab");
    assert.equal(log.length, 1, "the execution log says why");
    assert.equal(log[0].reason, "tab-closed");
});

test("the next message to a run with no tab is a turn with no page: a page tool is answered with how it gets one, the worker's tools still run", T, async () => {
    const r = await run();
    assert.ok(await until(() => r.turns() >= 1 && !r.live()));
    r.bg.closeTab(7);
    assert.ok(await until(() => r.rows().get(r.hash)?.background?.noTab === true));
    const sent = r.pageCalls().length;
    r.script.push(exec, { name: "agent_api_docs", args: {} });
    const answer = await send(r, "go on");
    assert.deepEqual(answer, { ok: true, data: { mode: "turn" } }, "the chat page's message is a turn, not 'the tab is closed'");
    assert.equal(r.pageCalls().length, sent, "nothing went to any tab");
    const read = toolResults(r.bodies().at(-1));
    assert.ok(read.some((t) => /"exec" needs a page, and this run has no tab/.test(t)), "the model is told the page tool needs a page");
    assert.ok(read.some((t) => /bring this session to a tab/.test(t)), "and how the run gets one");
    assert.ok(!read.at(-1).includes("needs a page"), "a worker tool after it ran");
    assert.equal(r.rows().get(r.hash)?.background?.noTab, true, "still held with no tab after the turn");
});

test("a RUNNING turn whose tab closes goes on with no tab: its next page tool is answered, the turn ends as itself, not interrupted", T, async () => {
    let release;
    const held = new Promise((res) => { release = res; });
    let n = 0;
    const r = await run({ first: [exec, exec], onExec: async (t) => { if (n++ === 0) { await held; return { error: "the tab closed" }; } return { result: `ran on ${t}` }; } });
    assert.ok(await until(() => r.pageCalls().length === 1), "the first exec is out");
    r.bg.closeTab(7);
    release();
    // Its result goes to no tab's surfaces, so the turn is seen to end by the worker: no loop, and the model's last reply read.
    assert.ok(await until(() => !r.live() && r.bodies().length >= 3), "the turn ends");
    assert.equal(r.pageCalls().length, 1, "the second exec went to no tab");
    assert.ok(toolResults(r.bodies().at(-1)).some((t) => /needs a page, and this run has no tab/.test(t)));
    const row = r.rows().get(r.hash);
    assert.notEqual(row.status, "interrupted", "it reported its own end");
    assert.equal(row.background?.noTab, true);
});

// --- a run with no tab gets one: the person brings it to a tab ---

test("bring a session here onto a run with no tab: the next turn runs on that tab, the card is rebuilt, the row drops noTab", T, async () => {
    const r = await run();
    assert.ok(await until(() => r.turns() >= 1 && !r.live()));
    r.bg.closeTab(7);
    assert.ok(await until(() => r.rows().get(r.hash)?.background?.noTab === true));
    const since = r.bg.tabMessages.length;
    assert.deepEqual(await r.bg.send({ type: "MOVE_RUN", payload: { runId: r.hash } }, hudOn(8)), { data: true });
    const replayed = r.bg.tabMessages.slice(since).filter(([t, m]) => t === 8 && m?.type === "ML_DEBUG_TO_PAGE" && m.event?.id === r.hash);
    assert.ok(replayed.some(([, m]) => m.event.kind === "agent"), "the destination's card gets the run's history, its start included");
    assert.ok(await until(() => r.rows().get(r.hash)?.background === undefined), "the row no longer says no tab");
    r.script.push(exec);
    const before = r.bg.tabMessages.length;
    assert.deepEqual(await send(r, "now here", 2), { ok: true, data: { mode: "turn" } });
    const turn = r.bg.tabMessages.slice(before);
    // other.example may not use window.ml, so the exec itself runs in an isolated world: its precheck is the page message.
    assert.ok(turn.some(([t, m]) => t === 8 && m?.type === "ADOPT_RUN_NOW"), "the tab it was brought to was given the run's tools");
    assert.ok(turn.some(([t, m]) => t === 8 && m?.type === "RUN_TOOL_IN_PAGE" && m.payload?.name === "exec"), "the next turn's exec went to that tab");
    assert.ok(!toolResults(r.bodies().at(-1)).some((t) => /needs a page/.test(t)), "and was not answered as having no page");
    const state = await r.bg.context.__mlRunLog.all();
    assert.ok(state.some((e) => e.run === r.hash && e.subsystem === "tab" && e.kind === "moved" && e.detail?.from === -1 && e.detail?.to === 8));
});

test("session.resume with a tab target gives a run with no tab that tab: the chat page's way, the same move", T, async () => {
    // A resume is of a SAVED session, so this one is kept.
    const { IDBFactory } = require("fake-indexeddb");
    const r = await run({ indexedDB: new IDBFactory(), keep: true });
    assert.ok(await until(() => r.turns() >= 1 && !r.live()));
    r.bg.closeTab(7);
    assert.ok(await until(() => r.rows().get(r.hash)?.background?.noTab === true));
    r.port.send({ type: "cmd", id: 5, command: { type: "session.resume", session: { runtime: "local", hash: r.hash }, target: { kind: "tab", tabId: 8 } } });
    assert.ok(await until(() => r.port.messages.some((m) => m.type === "result" && m.id === 5)));
    const answer = r.port.messages.find((m) => m.type === "result" && m.id === 5).result;
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.ok(await until(() => r.rows().get(r.hash)?.background === undefined), "the row no longer says no tab");
    const moved = (await r.bg.context.__mlRunLog.all()).filter((e) => e.run === r.hash && e.subsystem === "tab" && e.kind === "moved");
    assert.deepEqual(moved.map((e) => [e.detail.from, e.detail.to]), [[-1, 8]], "moved from no tab, not hosted a second time");
});

// --- a run that STARTS with no tab: agent.start with a detached target ("No tab" in the start form) ---

test("the runtime says it can start a run with no tab (capabilities.detached)", T, async () => {
    const r = await run();
    r.port.send({ type: "cmd", id: 1, command: { type: "runtime.info", runtime: "local" } });
    assert.ok(await until(() => r.port.messages.some((m) => m.type === "result" && m.id === 1)));
    const info = r.port.messages.find((m) => m.type === "result" && m.id === 1).result;
    assert.equal(info.data?.capabilities?.detached, true);
});

test("agent.start with no tab opens and adopts nothing, tells the model it has no page, answers its page tools, and runs its worker tools", T, async () => {
    const r = await run({ detached: true, first: [exec, { name: "agent_api_docs", args: {} }] });
    // Its result goes to no tab's surfaces: the turn is seen to end by the worker, with the model's last reply read.
    assert.ok(await until(() => !r.live() && r.bodies().length >= 3), "the turn ends");
    assert.equal(r.bg.tabsCreated.length, 0, "no tab was opened");
    assert.equal(r.bg.tabMessages.filter(([, m]) => m?.type === "ADOPT_RUN_NOW").length, 0, "no page was adopted");
    assert.equal(r.pageCalls().length, 0, "nothing went to any tab");
    const first = JSON.stringify(r.bodies()[0].messages);
    assert.match(first, /This run has no tab: it started with no page/, "the model is told it has no page");
    const read = toolResults(r.bodies().at(-1));
    assert.ok(read.some((t) => /"exec" needs a page, and this run has no tab/.test(t)), "a page tool is answered with how the run gets a page");
    assert.ok(!read.at(-1).includes("needs a page"), "a worker tool ran");
    const row = r.rows().get(r.hash);
    assert.equal(row?.kind, "agent");
    assert.equal(row.page, undefined, "a run that started with no page names none");
    assert.equal(row.background?.noTab, true, "and is held with no tab");
    assert.notEqual(row.status, "interrupted");
});

test("a run started with no tab takes its next message as a turn with no page, and bring a session here gives it a tab", T, async () => {
    const r = await run({ detached: true, first: [] });
    assert.ok(await until(() => !r.live() && r.bodies().length >= 1));
    r.script.push(exec);
    assert.deepEqual(await send(r, "go on"), { ok: true, data: { mode: "turn" } });
    assert.equal(r.pageCalls().length, 0, "the second turn had no page either");
    assert.deepEqual(await r.bg.send({ type: "MOVE_RUN", payload: { runId: r.hash } }, hudOn(8)), { data: true });
    r.script.push(exec);
    const before = r.bg.tabMessages.length;
    assert.deepEqual(await send(r, "now here", 2), { ok: true, data: { mode: "turn" } });
    // other.example may not use window.ml, so the exec runs in an isolated world: its precheck is the page message.
    assert.ok(r.bg.tabMessages.slice(before).some(([t, m]) => t === 8 && m?.type === "RUN_TOOL_IN_PAGE" && m.payload?.name === "exec"), "the next turn's exec went to the tab it was brought to");
    assert.ok(!/needs a page/.test(toolResults(r.bodies().at(-1)).at(-1)), "and was not answered as having no page");
    assert.ok(await until(() => r.rows().get(r.hash)?.background === undefined), "the row no longer says no tab");
});

// --- a saved session this worker no longer holds, resumed with no tab (TABLESS_RUN.md, "Resuming with no page") ---

/**
 * A run saved on tab 7, its first turn settled, then a NEW worker over the same store with tab 7 gone: what a browser
 * restart, or a worker evicted after the turn, leaves (a settled run lives in worker memory only). `pyHeld(run)` plays the
 * offscreen side's answer to whether the run's namespace survived. The new worker's model is played by `script`.
 * @returns the new worker, the run's hash, its port, `command(c)` and the model requests
 */
async function restarted({ script = [], pyHeld, tools, py } = {}) {
    const { IDBFactory } = require("fake-indexeddb");
    const indexedDB = new IDBFactory();
    const first = await run({ first: [], indexedDB, keep: true, ...(tools ? { req: { tools } } : {}) });
    assert.ok(await until(() => !first.live() && first.bodies().length >= 1), "the first turn settles");
    assert.ok(await storedRow(indexedDB, first.hash), "the session is in the store before the restart reads it");
    // A restart keeps local storage (the session index's rows, the handed-over runs) and the store; it loses worker memory.
    return boot({ indexedDB, from: first.bg, hash: first.hash, script, pyHeld, py });
}

/**
 * A NEW worker over another's store and local storage, with its worker memory gone (the `ml_bgrun_` snapshots too: a
 * settled run's is deleted when its turn ends), as an eviction leaves it. Tab 7 is gone; tab 8 is open unless `tab8` is
 * false; `extraTabs` are open too, and take a run as tab 8 does; `openCreated`: a tab the run opens is open (helpers.js).
 * @returns as {@link restarted}
 */
async function boot({ indexedDB, from, hash, script = [], pyHeld, tab8 = true, extraTabs = [], openCreated = false, py = {}, apiKey = "k" }) {
    const local = structuredClone(from.localStore);
    for (const k of Object.keys(local)) if (k.startsWith("ml_bgrun_")) delete local[k];
    const bg = loadBackground({
        indexedDB, local, openCreated, ...(pyHeld ? { pyHeld } : {}), ...py,
        config: { chatUrl: "http://host/api/chat/completions", apiKey, model: "m", apiFormat: "openai", debugMode: "off" },
        openTabs: [...(tab8 ? [{ id: 8, windowId: 3, active: true, url: OTHER_URL, title: "Other" }] : []), ...extraTabs],
        onFetch: async (call) => {
            if (call.url.endsWith("/api/models")) return jsonResponse({ data: [{ id: "m" }] });
            if (!call.url.includes("/chat/completions")) return jsonResponse({});
            const step = script.shift();
            if (!step) return jsonResponse({ choices: [{ message: { content: "done" } }] });
            return jsonResponse({ choices: [{ message: { content: null, tool_calls: [{ id: `c${Math.random()}`, type: "function", function: { name: step.name, arguments: JSON.stringify(step.args) } }] } }] });
        },
        // Tab 8 takes a run as `run`'s tabs do: it adopts, and a page tool runs there.
        onTabMessage: async (t, msg) => {
            if (msg.type === "ADOPT_RUN_NOW") return { pageInfo: "" };
            if (msg.type !== "RUN_TOOL_IN_PAGE") return undefined;
            if (msg.payload.finish || msg.payload.renderOnly || msg.payload.precheck || msg.payload.readonlyTry) return {};
            return { result: `ran on ${t}` };
        },
    });
    if (tab8) bg.commit?.(8, { documentId: "doc-8", url: OTHER_URL });
    for (const t of extraTabs) bg.commit?.(t.id, { documentId: `doc-${t.id}`, url: t.url });
    const port = bg.connect("ml-sessions", PAGE);
    port.send({ type: "sessions" });
    const rows = () => {
        const map = new Map();
        for (const m of port.messages) {
            if (m.type !== "index") continue;
            const u = m.update;
            if (u.type === "snapshot") { map.clear(); for (const x of u.sessions) map.set(x.id.hash, x); }
            else if (u.type === "upsert") map.set(u.session.id.hash, u.session);
        }
        return map;
    };
    assert.ok(await until(() => rows().get(hash)), "the saved session is listed by the new worker");
    let ids = 700;
    const command = async (c) => {
        const id = ++ids;
        port.send({ type: "cmd", id, command: c });
        assert.ok(await until(() => port.messages.some((m) => m.type === "result" && m.id === id)), `${c.type} is answered`);
        return port.messages.find((m) => m.type === "result" && m.id === id).result;
    };
    const bodies = () => bg.calls.filter((c) => c.url.includes("/chat/completions")).map((c) => c.body);
    const live = () => bg.context.__mlRunStateForTest().controllers.includes(hash);
    return { bg, hash, port, rows, command, bodies, live, script, indexedDB };
}
const session = (hash) => ({ runtime: "local", hash });
/** The stored row of a saved session, once the worker has written it (tests/background-sessions.test.js `storedRow`). */
async function storedRow(idb, hash, tries = 60) {
    for (let i = 0; i < tries; i++) {
        // Never OPEN a database the worker has not created: opening one creates it empty, and the worker's stores never exist.
        if ((await idb.databases()).some((d) => d.name === "ml-saved-sessions")) {
            const row = await new Promise((resolve, reject) => {
                const open = idb.open("ml-saved-sessions");
                open.onerror = () => reject(open.error);
                open.onsuccess = () => {
                    const db = open.result;
                    if (!db.objectStoreNames.contains("sessions")) { db.close(); resolve(null); return; }
                    const req = db.transaction("sessions", "readonly").objectStore("sessions").get(hash);
                    req.onsuccess = () => { db.close(); resolve(req.result ?? null); };
                    req.onerror = () => { db.close(); reject(req.error); };
                };
            });
            if (row) return row;
        }
        await new Promise((r) => setTimeout(r, 50));
    }
    return null;
}

/** How many messages of a session's history the store holds (the `history` store, keyed `[hash, pos]`). */
async function storedCount(idb, hash) {
    if (!(await idb.databases()).some((d) => d.name === "ml-saved-sessions")) return 0;
    return new Promise((resolve, reject) => {
        const open = idb.open("ml-saved-sessions");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result;
            if (!db.objectStoreNames.contains("history")) { db.close(); resolve(0); return; }
            const req = db.transaction("history", "readonly").objectStore("history").count(require("fake-indexeddb").IDBKeyRange.bound([hash, 0], [hash, Infinity]));
            req.onsuccess = () => { db.close(); resolve(req.result); };
            req.onerror = () => { db.close(); reject(req.error); };
        };
    });
}

/** Wait for a worker's last turn to be in the store: its last request's messages and the reply, as an eviction would find them. */
async function stored(w) {
    const want = (w.bodies().at(-1)?.messages.length ?? 0) + 1;
    for (let i = 0; i < 80; i++) { if (await storedCount(w.indexedDB, w.hash) >= want) return true; await new Promise((r) => setTimeout(r, 50)); }
    return false;
}

test("session.resume with no tab: a saved session this worker no longer holds is held with no tab, opens nothing, and its next message is a turn with no page", T, async () => {
    const r = await restarted({ script: [exec] });
    assert.equal(r.rows().get(r.hash)?.page?.tabId, undefined, "control: its tab is gone");
    const res = await r.command({ type: "session.resume", session: session(r.hash), target: { kind: "detached" } });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(r.bg.tabsCreated, [], "no tab was opened");
    assert.ok(!r.bg.tabMessages.some(([, m]) => m?.type === "ADOPT_RUN_NOW"), "nothing was adopted");
    assert.ok(await until(() => r.rows().get(r.hash)?.background?.noTab === true), "the row says it is held with no tab");
    const sent = await r.command({ type: "session.send", session: session(r.hash), text: "go on" });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    assert.ok(await until(() => !r.live() && r.bodies().length >= 2), "the turn ends");
    const read = readText(r.bodies()[0]);
    assert.match(read, /\[this session was resumed with no tab: the tab it ran on \(https:\/\/site\.example\/page\) is not open\. The tools that need a page answer that they need one; the others work\./);
    assert.ok(toolResults(r.bodies().at(-1)).some((t) => t.startsWith('Error: "exec" needs a page, and this run has no tab.')), "its page tool is answered with no tab");
    assert.ok(!r.bg.tabMessages.some(([, m]) => m?.type === "RUN_TOOL_IN_PAGE" && !m.payload?.finish), "nothing was sent to any tab");
});

test("the resume note says the Python names are gone only when the offscreen side holds no namespace for the run", T, async () => {
    for (const [held, said] of [[false, true], [true, false]]) {
        const r = await restarted({ pyHeld: () => held });
        const res = await r.command({ type: "session.resume", session: session(r.hash), target: { kind: "detached" } });
        assert.equal(res.ok, true, JSON.stringify(res));
        await r.command({ type: "session.send", session: session(r.hash), text: "go on" });
        assert.ok(await until(() => !r.live() && r.bodies().length >= 1));
        const body = r.bodies()[0];
        const python = (body.tools ?? []).some((t) => t.function?.name === "python_exec");
        assert.ok(python, `control: the run offers python_exec (${(body.tools ?? []).map((t) => t.function?.name).join(", ")})`);
        const note = readText(body).match(/\[this session was resumed with no tab:[^\]]*\]/)?.[0] ?? "";
        assert.equal(/Its Python namespace was not kept: names defined in earlier cells are gone\./.test(note), said, `namespace held: ${held}; ${note}`);
        assert.ok(!/ {2}/.test(note), "no run of two spaces in the note");
    }
});

test("a run resumed with no tab and evicted before its next message is not held: its row drops noTab, a plain send is refused, and resuming again gives the model the line once", T, async () => {
    const r = await restarted();
    const res = await r.command({ type: "session.resume", session: session(r.hash), target: { kind: "detached" } });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(await until(() => r.rows().get(r.hash)?.background?.noTab === true), "control: held with no tab");
    // The hold and its note are worker memory (`bgRuns`, `moved`): nothing of them is stored, so the eviction takes both.
    assert.ok(!Object.keys(r.bg.localStore).some((k) => k === `ml_bgrun_${r.hash}`), "the hold writes no run snapshot");
    const e = await boot({ indexedDB: r.indexedDB, from: r.bg, hash: r.hash });
    assert.ok(await until(() => e.rows().get(r.hash)), "the session is listed after the eviction");
    assert.equal(e.rows().get(r.hash).background, undefined, "its row no longer says it is held with no tab");
    assert.equal(e.rows().get(r.hash).page?.tabId, undefined, "nor on a tab: the chat page offers the resume on send again");
    // A page that sends from the row it had before the eviction is refused, and keeps its text (`sendHeld`).
    const stale = await e.command({ type: "session.send", session: session(r.hash), text: "go on" });
    assert.equal(stale.ok, false, JSON.stringify(stale));
    assert.equal(stale.error.code, "unavailable", JSON.stringify(stale));
    assert.match(stale.error.message, /the tab this session ran on is closed/);
    const again = await e.command({ type: "session.resume", session: session(r.hash), target: { kind: "detached" } });
    assert.equal(again.ok, true, JSON.stringify(again));
    const sent = await e.command({ type: "session.send", session: session(r.hash), text: "go on" });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    assert.ok(await until(() => !e.live() && e.bodies().length >= 1), "the turn ends");
    assert.equal(readText(e.bodies()[0]).split("[this session was resumed with no tab:").length - 1, 1, "the model reads the line once");
});

test("a run resumed with no tab after it worked on another tab is told that tab's page, as its divider says, not the page it started on", T, async () => {
    const r = await restarted();
    assert.equal((await r.command({ type: "session.resume", session: session(r.hash), target: { kind: "detached" } })).ok, true);
    assert.equal((await r.command({ type: "session.send", session: session(r.hash), text: "one" })).ok, true);
    assert.ok(await until(() => !r.live() && r.bodies().length >= 1));
    assert.ok(await stored(r), "turn one is stored");
    // Evicted, then resumed onto tab 8 (other.example), where its next turn runs.
    const e1 = await boot({ indexedDB: r.indexedDB, from: r.bg, hash: r.hash });
    assert.ok(await until(() => e1.rows().get(r.hash)));
    const onTab = await e1.command({ type: "session.resume", session: session(r.hash), target: { kind: "tab", tabId: 8 } });
    assert.equal(onTab.ok, true, JSON.stringify(onTab));
    assert.equal((await e1.command({ type: "session.send", session: session(r.hash), text: "two" })).ok, true);
    assert.ok(await until(() => !e1.live() && e1.bodies().length >= 1));
    assert.ok(await stored(e1), "turn two is stored");
    // Evicted again with tab 8 closed, and resumed with no tab.
    const e2 = await boot({ indexedDB: r.indexedDB, from: e1.bg, hash: r.hash, tab8: false });
    assert.ok(await until(() => e2.rows().get(r.hash)));
    assert.equal(e2.rows().get(r.hash).page?.url, OTHER_URL, "control: the row's page is the tab it last ran on");
    assert.equal((await e2.command({ type: "session.resume", session: session(r.hash), target: { kind: "detached" } })).ok, true);
    assert.equal((await e2.command({ type: "session.send", session: session(r.hash), text: "three" })).ok, true);
    assert.ok(await until(() => !e2.live() && e2.bodies().length >= 1));
    const notes = readText(e2.bodies().at(-1)).match(/\[this session was resumed with no tab: the tab it ran on \([^)]*\)/g) ?? [];
    assert.deepEqual(notes.map((n) => n.match(/\(([^)]*)\)/)[1]), [SITE_URL, OTHER_URL], "the first resume named the first page, this one the tab it last ran on");
});

// --- the no-tab note given once: `noTabTold` on the payload, cleared by every way onto a tab ---

/** The no-tab notes in a request, by the page each names. */
const noTabNotes = (body) => (readText(body).match(/\[this session was resumed with no tab: the tab it ran on \(([^)]*)\)/g) ?? []).map((n) => n.match(/\(([^)]*)\)$/)[1]);

/** Resume with no tab, send, wait for the turn and its store write; returns the turn's request. */
async function noTabTurn(w, text) {
    const res = await w.command({ type: "session.resume", session: session(w.hash), target: { kind: "detached" } });
    assert.equal(res.ok, true, JSON.stringify(res));
    return await turnOf(w, text);
}

/** Send, wait for the turn and its store write; returns the turn's request. */
async function turnOf(w, text) {
    const before = w.bodies().length;
    const sent = await w.command({ type: "session.send", session: session(w.hash), text });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    assert.ok(await until(() => !w.live() && w.bodies().length > before), `the turn "${text}" ends`);
    assert.ok(await stored(w), `the turn "${text}" is stored`);
    return w.bodies().at(-1);
}

/** Rewrite a saved session's payload in the store (`runmeta`), as an older build wrote it. */
async function patchPayload(idb, hash, fn) {
    await new Promise((resolve, reject) => {
        const open = idb.open("ml-saved-sessions");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction("runmeta", "readwrite");
            const store = tx.objectStore("runmeta");
            const get = store.get(hash);
            get.onsuccess = () => { const meta = get.result; fn(meta.payload); store.put(meta, hash); };
            tx.oncomplete = () => { db.close(); resolve(); };
            tx.onerror = () => { db.close(); reject(tx.error); };
        };
    });
}

test("the no-tab note is given once: resumed with no tab, evicted, resumed with no tab again, the model reads the line once", T, async () => {
    const r = await restarted();
    assert.deepEqual(noTabNotes(await noTabTurn(r, "one")), [SITE_URL], "control: the first resume gives the line");
    const e1 = await boot({ indexedDB: r.indexedDB, from: r.bg, hash: r.hash, tab8: false });
    assert.ok(await until(() => e1.rows().get(r.hash)));
    assert.deepEqual(noTabNotes(await noTabTurn(e1, "two")), [SITE_URL], "the second resume gives none: the history holds the first");
    const e2 = await boot({ indexedDB: r.indexedDB, from: e1.bg, hash: r.hash, tab8: false });
    assert.ok(await until(() => e2.rows().get(r.hash)));
    assert.deepEqual(noTabNotes(await noTabTurn(e2, "three")), [SITE_URL], "nor the third");
});

test("a run that took a tab and lost it is told again, even when the note reads the same as the last one", T, async () => {
    const r = await restarted();
    // Onto tab 8 (other.example) and a turn there, then no tab: the note names other.example.
    assert.equal((await r.command({ type: "session.resume", session: session(r.hash), target: { kind: "tab", tabId: 8 } })).ok, true);
    await turnOf(r, "on eight");
    const e2 = await boot({ indexedDB: r.indexedDB, from: r.bg, hash: r.hash, tab8: false });
    assert.ok(await until(() => e2.rows().get(r.hash)));
    assert.deepEqual(noTabNotes(await noTabTurn(e2, "no tab")), [OTHER_URL]);
    // Onto tab 8 again, the same page, and no tab again: the same words, and told again, because it had a tab since.
    const e3 = await boot({ indexedDB: r.indexedDB, from: e2.bg, hash: r.hash });
    assert.ok(await until(() => e3.rows().get(r.hash)));
    assert.equal((await e3.command({ type: "session.resume", session: session(r.hash), target: { kind: "tab", tabId: 8 } })).ok, true);
    await turnOf(e3, "on eight again");
    const e4 = await boot({ indexedDB: r.indexedDB, from: e3.bg, hash: r.hash, tab8: false });
    assert.ok(await until(() => e4.rows().get(r.hash)));
    assert.deepEqual(noTabNotes(await noTabTurn(e4, "no tab again")), [OTHER_URL, OTHER_URL]);
});

test("a run brought onto a tab while it is held with no tab (moveRun) is told again after it loses that tab", T, async () => {
    const r = await restarted();
    // Tab 9 is on the page the first note names, so the second note reads the same: only the clear tells them apart.
    const e1 = await boot({ indexedDB: r.indexedDB, from: r.bg, hash: r.hash, tab8: false, extraTabs: [{ id: 9, windowId: 3, active: true, url: SITE_URL, title: "Site" }] });
    assert.ok(await until(() => e1.rows().get(r.hash)));
    assert.deepEqual(noTabNotes(await noTabTurn(e1, "one")), [SITE_URL]);
    // Still held with no tab, so the resume onto tab 9 is a move between turns, not a rehydrate.
    assert.equal((await e1.command({ type: "session.resume", session: session(r.hash), target: { kind: "tab", tabId: 9 } })).ok, true);
    await turnOf(e1, "on nine");
    e1.bg.closeTab(9);
    assert.ok(await until(() => e1.rows().get(r.hash)?.background?.noTab === true), "control: tab 9 closed, held with no tab");
    const e2 = await boot({ indexedDB: r.indexedDB, from: e1.bg, hash: r.hash, tab8: false });
    assert.ok(await until(() => e2.rows().get(r.hash)));
    assert.deepEqual(noTabNotes(await noTabTurn(e2, "two")), [SITE_URL, SITE_URL]);
});

test("a run whose navigate from no tab put it on a tab is told again after it loses that tab", T, async () => {
    const r = await restarted();
    // Its navigate goes back to the page the first note names, so the second note reads the same.
    const e1 = await boot({ indexedDB: r.indexedDB, from: r.bg, hash: r.hash, tab8: false, openCreated: true, script: [nav(SITE_URL)] });
    assert.ok(await until(() => e1.rows().get(r.hash)));
    assert.equal((await e1.command({ type: "session.resume", session: session(r.hash), target: { kind: "detached" } })).ok, true);
    assert.equal((await e1.command({ type: "session.send", session: session(r.hash), text: "go back" })).ok, true);
    await answerCard(e1, "navigate", "approve");
    assert.ok(await until(() => !e1.live() && e1.bodies().length >= 2), "the turn ends");
    assert.deepEqual(noTabNotes(e1.bodies()[0]), [SITE_URL], "control: the resume gave the line");
    assert.deepEqual(e1.bg.tabsCreated.map((t) => t.url), [SITE_URL], "control: its navigate opened a tab");
    assert.ok(await stored(e1), "the turn is stored");
    e1.bg.closeTab(4243);
    const e2 = await boot({ indexedDB: r.indexedDB, from: e1.bg, hash: r.hash, tab8: false });
    assert.ok(await until(() => e2.rows().get(r.hash)));
    assert.deepEqual(noTabNotes(await noTabTurn(e2, "two")), [SITE_URL, SITE_URL]);
});

test("UPGRADE: a session saved before noTabTold, its history ending in the no-tab line, is given the line once more at most", T, async () => {
    const r = await restarted();
    await noTabTurn(r, "one");
    // The payload as a build before the flag stored it: the line in the history, nothing on the payload.
    await patchPayload(r.indexedDB, r.hash, (p) => { assert.equal(typeof p.noTabTold, "string", "control: this build stores it"); delete p.noTabTold; });
    const e1 = await boot({ indexedDB: r.indexedDB, from: r.bg, hash: r.hash, tab8: false });
    assert.ok(await until(() => e1.rows().get(r.hash)));
    assert.deepEqual(noTabNotes(await noTabTurn(e1, "two")), [SITE_URL, SITE_URL], "once more: the old payload says nothing was told");
    const e2 = await boot({ indexedDB: r.indexedDB, from: e1.bg, hash: r.hash, tab8: false });
    assert.ok(await until(() => e2.rows().get(r.hash)));
    assert.deepEqual(noTabNotes(await noTabTurn(e2, "three")), [SITE_URL, SITE_URL], "and no more");
});

test("session.resume with no tab of a run held on an open tab is refused; one already held with no tab is answered as done", T, async () => {
    const onTab = await run({ first: [], indexedDB: new (require("fake-indexeddb").IDBFactory)(), keep: true });
    assert.ok(await until(() => !onTab.live() && onTab.bodies().length >= 1));
    onTab.port.send({ type: "cmd", id: 71, command: { type: "session.resume", session: session(onTab.hash), target: { kind: "detached" } } });
    assert.ok(await until(() => onTab.port.messages.some((m) => m.type === "result" && m.id === 71)));
    assert.equal(onTab.port.messages.find((m) => m.type === "result" && m.id === 71).result.error?.code, "conflict");
    const none = await run({ detached: true, first: [], indexedDB: new (require("fake-indexeddb").IDBFactory)() });
    assert.ok(await until(() => !none.live() && none.bodies().length >= 1));
    none.port.send({ type: "cmd", id: 72, command: { type: "session.resume", session: session(none.hash), target: { kind: "detached" } } });
    assert.ok(await until(() => none.port.messages.some((m) => m.type === "result" && m.id === 72)));
    assert.equal(none.port.messages.find((m) => m.type === "result" && m.id === 72).result.ok, true);
});

// --- navigate from no tab: the worker opens the tab, and the run moves onto it at its next step ---

const NEWS = "https://news.example/today";
const nav = (url = NEWS) => ({ name: "navigate", args: { url } });
/** The approval cards the session channel showed for the run, by tool. */
const cards = (r, tool) => r.port.messages.filter((m) => m.type === "stream" && m.message?.type === "event").map((m) => m.message.event)
    .filter((e) => e?.awaitingApproval && e.tool === tool);
/** Waits for the run's card for `tool` and answers it the chat page's way. */
async function answerCard(r, tool, decision, id = 50) {
    // The session's events reach a chat page only once it subscribes to that session.
    if (!r.port.messages.some((m) => m.type === "stream")) r.port.send({ type: "events", sub: 1, hash: r.hash });
    assert.ok(await until(() => cards(r, tool).length > 0), `the ${tool} card is shown`);
    const card = cards(r, tool).at(-1);
    r.port.send({ type: "cmd", id, command: { type: "approval.answer", session: { runtime: "local", hash: r.hash }, seq: card.seq, decision } });
    assert.ok(await until(() => r.port.messages.some((m) => m.type === "result" && m.id === id)), "the answer is taken");
    return card;
}
/** Every message of a model request, as the text the model read. */
const readText = (body) => (body?.messages ?? []).map((m) => String(m.content ?? "")).join("\n");
/** The run's `tab` records in the execution log. */
const tabLog = async (r) => (await r.bg.context.__mlRunLog.all()).filter((e) => e.run === r.hash && e.subsystem === "tab");

test("navigate from no tab asks, opens the tab once approved, and the next step runs on it: the model is told it is there", T, async () => {
    const r = await run({ detached: true, first: [nav(), exec], openCreated: true });
    const card = await answerCard(r, "navigate", "approve");
    assert.equal(card.renderIn?.target, NEWS, "the card names where the tab opens");
    assert.equal(card.renderIn?.note, undefined, "and says nothing of site access the browser grants");
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.deepEqual(r.bg.tabsCreated.map((t) => t.url), [NEWS], "one tab was opened, at the URL");
    const opened = 4243;
    assert.ok(r.bg.tabMessages.some(([t, m]) => t === opened && m?.type === "ADOPT_RUN_NOW"), "the opened tab was given the run's tools");
    // news.example may not use window.ml, so the exec runs in an isolated world: its precheck is the page message.
    assert.ok(r.bg.tabMessages.some(([t, m]) => t === opened && m?.type === "RUN_TOOL_IN_PAGE" && m.payload?.name === "exec"), "the next step's exec went to the opened tab");
    assert.match(readText(r.bodies().at(-1)), /this run had no tab; its navigate opened the tab at https:\/\/news\.example\/today, and the run is on it now/);
    assert.ok(!toolResults(r.bodies().at(-1)).some((t) => /needs a page/.test(t)), "the exec was not answered as having no page");
    const moved = (await tabLog(r)).filter((e) => e.kind === "moved");
    assert.deepEqual(moved.map((e) => [e.detail.from, e.detail.to, e.reason]), [[-1, opened, "navigate"]]);
    assert.ok(await until(() => r.rows().get(r.hash)?.background === undefined), "the row no longer says no tab");
});

test("navigate from no tab with a relative or malformed URL is refused before any card, and opens nothing", T, async () => {
    const r = await run({ detached: true, first: [nav("/inbox"), nav("https:news.example"), nav("https:\\\\news.example"), nav("chrome-extension://test/sidebar.html"), nav("javascript:alert(1)")], openCreated: true });
    assert.ok(await until(() => !r.live() && r.bodies().length >= 6), "the turn ends");
    r.port.send({ type: "events", sub: 1, hash: r.hash });
    assert.ok(await until(() => r.port.messages.some((m) => m.type === "stream")));
    assert.equal(cards(r, "navigate").length, 0, "no card was shown on the chat page");
    assert.equal(r.bg.tabMessages.filter(([, m]) => m?.event?.awaitingApproval).length, 0, "nor on any tab");
    assert.equal(r.bg.tabMessages.filter(([, m]) => m?.type === "RUN_TOOL_IN_PAGE" && m.payload?.name === "navigate").length, 0, "and no page was asked to draw one");
    assert.equal(r.bg.tabsCreated.length, 0, "no tab was opened");
    const read = toolResults(r.bodies().at(-1));
    assert.equal(read.filter((t) => /^Error: this run has no tab, so navigate needs an absolute http\(s\) URL: there is no page to resolve this one against\.(\n|$)/.test(t)).length, 5, read.join("\n"));
    assert.equal(r.rows().get(r.hash)?.background?.noTab, true, "the run still has no tab");
});

test("a navigate from no tab the person refuses opens no tab", T, async () => {
    const r = await run({ detached: true, first: [nav()], openCreated: true });
    await answerCard(r, "navigate", "deny");
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.equal(r.bg.tabsCreated.length, 0, "no tab was opened");
    assert.equal((await tabLog(r)).filter((e) => e.kind === "moved" || e.kind === "nav-opened").length, 0);
    assert.equal(r.rows().get(r.hash)?.background?.noTab, true, "the run still has no tab");
});

test("navigate from no tab asks even where a same-site navigate would not: the closed tab's site is not the run's", T, async () => {
    // A run on site.example whose tab closed: a navigate back to site.example has no site to be the same as.
    const r = await run({ first: [], openCreated: true });
    assert.ok(await until(() => r.turns() >= 1 && !r.live()));
    r.bg.closeTab(7);
    assert.ok(await until(() => r.rows().get(r.hash)?.background?.noTab === true));
    r.script.push(nav(SITE_URL));
    r.port.send({ type: "cmd", id: 3, command: { type: "session.send", session: { runtime: "local", hash: r.hash }, text: "back" } });
    await answerCard(r, "navigate", "deny");
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.equal(r.bg.tabsCreated.length, 0, "refused, so nothing opened");
});

test("navigate from no tab to a site this browser keeps the extension off: the card says so, and approving opens nothing", T, async () => {
    const r = await run({ detached: true, first: [nav()], openCreated: true, deniedOrigins: ["https://news.example/*"] });
    const card = await answerCard(r, "navigate", "approve");
    assert.match(card.renderIn?.note ?? "", /does not let window\.ml run on https:\/\/news\.example/);
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.equal(r.bg.tabsCreated.length, 0, "no tab was opened");
    assert.ok(toolResults(r.bodies().at(-1)).some((t) => /No tab was opened/.test(t)));
    assert.equal(r.rows().get(r.hash)?.background?.noTab, true);
});

test("a tab the navigate opened that does not load: the model is told, and the run keeps no tab", T, async () => {
    // Not `openCreated`: the browser answers no such tab, as for one closed before it loaded.
    const r = await run({ detached: true, first: [nav(), exec] });
    await answerCard(r, "navigate", "approve");
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.equal(r.bg.tabsCreated.length, 1);
    const read = toolResults(r.bodies().at(-1));
    assert.ok(read.some((t) => /did not finish loading\. The run still has no tab/.test(t)), read.join("\n"));
    assert.ok(read.some((t) => /"exec" needs a page, and this run has no tab/.test(t)), "and its next page tool still needs one");
    assert.ok((await tabLog(r)).some((e) => e.kind === "nav-open-failed"));
});

test("a tab the navigate opened that will not take the run's tools: the model is told the move did not happen", T, async () => {
    const r = await run({ detached: true, first: [nav(), exec], openCreated: true, onAdopt: (t) => (t === 4243 ? { error: "no tools here" } : { pageInfo: "" }) });
    await answerCard(r, "navigate", "approve");
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.match(readText(r.bodies().at(-1)), /the tab your navigate opened could not take this run \(no-adopt\); the run still has no tab/);
    assert.ok(toolResults(r.bodies().at(-1)).some((t) => /"exec" needs a page/.test(t)), "its next page tool went to no tab");
    assert.equal(r.rows().get(r.hash)?.background?.noTab, true);
});

test("navigate as the turn's last step: the run moves onto the opened tab after the turn, and its next turn is told", T, async () => {
    const r = await run({ detached: true, first: [nav()], openCreated: true });
    await answerCard(r, "navigate", "approve");
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.ok(await until(() => r.rows().get(r.hash)?.background === undefined), "moved after the turn: the row no longer says no tab");
    r.script.push(exec);
    assert.deepEqual(await send(r, "go on", 2), { ok: true, data: { mode: "turn" } });
    assert.ok(r.bg.tabMessages.some(([t, m]) => t === 4243 && m?.type === "RUN_TOOL_IN_PAGE" && m.payload?.name === "exec"), "the next turn runs on the opened tab");
    assert.match(readText(r.bodies().at(-1)), /its navigate opened the tab at https:\/\/news\.example\/today/);
});

// --- navigate from no tab: the page its tab lands on is judged before the move, and granted only what the judge grants ---

const LANDED = "https://landed.example/home";
/** A saved global policy over fetch, as the policy page stores one. */
const policy = (id, effect, source, label) => ({ id, scope: "global", consumer: "fetch", effect, source, label, origin: "person", created: 1760000000000 });
const credFetch = (url) => ({ name: "fetch_url", args: { url, credentials: true } });
/** Every card the run raised, on the session channel or on a tab, once each (a moved run's replay shows a card again),
 *  as [tool, text of the event]; a nested ask is [its kind, its text]. */
function allCards(r) {
    const seen = new Map();
    const events = [
        ...r.port.messages.filter((m) => m.type === "stream" && m.message?.type === "event").map((m) => m.message.event),
        ...r.bg.tabMessages.filter(([, m]) => m?.type === "ML_DEBUG_TO_PAGE").map(([, m]) => m.event),
    ];
    for (const e of events) {
        if (e?.awaitingApproval && !seen.has(`card:${e.seq}`)) seen.set(`card:${e.seq}`, [e.tool, JSON.stringify(e)]);
        for (const a of e?.asks ?? []) if (!seen.has(`ask:${a.id}`)) seen.set(`ask:${a.id}`, [a.kind, JSON.stringify(a)]);
    }
    return [...seen.values()];
}
const adopted = (r) => r.bg.tabMessages.some(([t, m]) => t === 4243 && m?.type === "ADOPT_RUN_NOW");

test("a navigate from no tab whose tab lands on another site no policy covers: the run moves, and the landed site gets no as-you grant", T, async () => {
    // A tab run's arrival no policy covers passes as it is (tests/nav-arrival-host.test.mjs): so does this one. What the
    // card granted is the page it named; a credentialed read of the landed site still asks, of the named one does not.
    // The reads are made once the tab has gone on to a third page: a read of the page the tab is ON is free, whatever got it there.
    let landed = LANDED;
    const r = await run({ detached: true, first: [nav(), exec], openCreated: true, redirectTo: () => landed });
    await answerCard(r, "navigate", "approve");
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.ok(adopted(r), "control: no policy holds it, so the run moved onto the tab");
    assert.match(readText(r.bodies().at(-1)), /its navigate opened the tab at https:\/\/landed\.example\/home,/);
    landed = "https://third.example/";
    r.bg.commit?.(4243, { documentId: "doc-third", url: landed });
    r.script.push(credFetch("https://landed.example/data"), credFetch("https://news.example/data"));
    await send(r, "go on", 2);
    const fetchCards = allCards(r).filter(([tool]) => tool === "fetch_url").map(([, e]) => e);
    assert.equal(fetchCards.filter((e) => /landed\.example\/data/.test(e)).length, 1, "a credentialed read of the landed site asks");
    assert.equal(fetchCards.filter((e) => /news\.example\/data/.test(e)).length, 0, "control: the site the card named was granted");
});

test("a navigate from no tab whose tab lands on a page a policy asks about: held, unadopted, until the person answers the arrival card", T, async () => {
    const ASK = policy("p-ask", "ask", '(c) => c.host === "landed.example"', "Check with me on landed.example");
    // An ungated tool, as tests/nav-arrival-host.test.mjs uses: a gated one's card answers the arrival first.
    const r = await run({ detached: true, first: [nav(), { name: "scroll", args: {} }], openCreated: true, redirectTo: LANDED, local: { ml_policies_global: [ASK] }, ask: () => true });
    await answerCard(r, "navigate", "approve");
    assert.ok(await until(() => !r.live()), "the turn ends");
    // A nested ask rides on the step's event (`asks`), not as a card of its own.
    const arrival = r.bg.tabMessages.findIndex(([t, m]) => t === 4243 && m?.type === "ML_DEBUG_TO_PAGE" && (m.event?.asks ?? []).some((a) => a.kind === "arrival" && /Check with me on landed\.example/.test(JSON.stringify(a))));
    const adopt = r.bg.tabMessages.findIndex(([t, m]) => t === 4243 && m?.type === "ADOPT_RUN_NOW");
    assert.ok(arrival >= 0, "the arrival card names the policy that asks");
    assert.ok(adopt > arrival, `nothing of the run reached the page before the person answered (card at ${arrival}, adopt at ${adopt})`);
    assert.ok(toolResults(r.bodies().at(-1)).some((t) => /^The tab moved to https:\/\/landed\.example, a page the run did not open by name, which the policy "Check with me on landed\.example" asks about\. The person approved the run acting on it\./.test(t)), "the model reads the tab run's own answer");
    assert.ok(r.bg.tabMessages.some(([t, m]) => t === 4243 && m?.type === "RUN_TOOL_IN_PAGE" && m.payload?.name === "scroll"), "approved, the scroll runs there");
});

test("a navigate from no tab whose tab lands on a page a policy denies: held, never adopted, and no tool runs there", T, async () => {
    const DENY = policy("p-deny", "deny", '(c) => c.host === "landed.example"', "Not landed.example");
    const r = await run({ detached: true, first: [nav(), exec], openCreated: true, redirectTo: LANDED, local: { ml_policies_global: [DENY] } });
    await answerCard(r, "navigate", "approve");
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.ok(!adopted(r), "the denied page was never given the run's tools");
    assert.ok(!r.bg.tabMessages.some(([t, m]) => t === 4243 && m?.type === "RUN_TOOL_IN_PAGE" && m.payload?.name === "exec"), "and the exec never reached it");
    assert.ok(toolResults(r.bodies().at(-1)).some((t) => /^The tab is now on https:\/\/landed\.example\/home, which the policy "Not landed\.example" denies: no tool runs on this page\./.test(t)), "the model reads the tab run's deny text");
});

test("a declined arrival on the tab a navigate from no tab opened: it has no page to go back to, so the run has no tab again and the tab is left as it is", T, async () => {
    const ASK = policy("p-ask", "ask", '(c) => c.host === "landed.example"', "Check with me on landed.example");
    const r = await run({ detached: true, first: [nav(), { name: "scroll", args: {} }, exec], openCreated: true, redirectTo: LANDED, local: { ml_policies_global: [ASK] }, ask: () => false });
    await answerCard(r, "navigate", "approve");
    assert.ok(await until(() => !r.live()), "the turn ends");
    const read = toolResults(r.bodies().at(-1));
    assert.ok(read.includes("The person declined. The run has no page again."), read.join("\n"));
    assert.ok(read.some((t) => t.startsWith('Error: "exec" needs a page, and this run has no tab.')), "the next page tool is answered with no tab");
    assert.ok(!adopted(r), "the page never took the run");
    assert.ok(!r.bg.tabMessages.some(([t, m]) => t === 4243 && m?.type === "RUN_TOOL_IN_PAGE" && m.payload?.name && !m.payload.finish), "no call reached the tab");
    assert.deepEqual(r.bg.tabsRemoved ?? [], [], "the tab is left open");
    assert.ok(await until(() => r.rows().get(r.hash)?.background?.noTab === true), "the row says no tab again");
    assert.ok((await tabLog(r)).some((e) => e.kind === "no-tab" && e.reason === "no-back"), "the log records why");
});

test("Go back on a deny card on the tab a navigate from no tab opened: the run has no tab again, and its next page tool says so", T, async () => {
    const DENY = policy("p-deny", "deny", '(c) => c.host === "landed.example"', "Not landed.example");
    const r = await run({ detached: true, first: [nav(), { name: "scroll", args: {} }, exec], openCreated: true, redirectTo: LANDED, local: { ml_policies_global: [DENY] }, ask: () => true });
    await answerCard(r, "navigate", "approve");
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.ok(toolResults(r.bodies().at(-1)).some((t) => t.startsWith('Error: "exec" needs a page, and this run has no tab.')), toolResults(r.bodies().at(-1)).join("\n"));
    assert.ok(!r.bg.tabMessages.some(([t, m]) => t === 4243 && m?.type === "RUN_TOOL_IN_PAGE" && m.payload?.name && !m.payload.finish), "no call reached the tab");
});

test("a navigate from no tab to a page a policy asks about: its card is the one ask, and its arrival on the named page is not asked about again", T, async () => {
    const ASK = policy("p-ask", "ask", '(c) => c.host === "news.example"', "Check with me on news.example");
    const r = await run({ detached: true, first: [nav(), exec], openCreated: true, local: { ml_policies_global: [ASK] } });
    await answerCard(r, "navigate", "approve");
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.deepEqual(allCards(r).filter(([tool]) => tool !== "exec").map(([tool]) => tool), ["navigate"], "no arrival card after the navigate's own");
    assert.ok(adopted(r), "the named page took the run");
});

test("navigate as the turn's last step onto a page a policy denies: the move after the turn holds the run, and its next turn runs nothing there", T, async () => {
    const DENY = policy("p-deny", "deny", '(c) => c.host === "landed.example"', "Not landed.example");
    const r = await run({ detached: true, first: [nav()], openCreated: true, redirectTo: LANDED, local: { ml_policies_global: [DENY] } });
    await answerCard(r, "navigate", "approve");
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.ok(await until(() => r.rows().get(r.hash)?.background === undefined), "moved after the turn");
    r.script.push(exec);
    await send(r, "go on", 2);
    assert.ok(!r.bg.tabMessages.some(([t, m]) => t === 4243 && m?.type === "RUN_TOOL_IN_PAGE" && m.payload?.name === "exec"), "the exec never reached the denied page");
    assert.ok(toolResults(r.bodies().at(-1)).some((t) => /"Not landed\.example" denies: no tool runs on this page/.test(t)), "the model reads why");
});

test("a run with no tab that has navigate is told how it gets a page: at its start, and when a page tool needs one", T, async () => {
    const r = await run({ detached: true, first: [exec] });
    assert.ok(await until(() => !r.live() && r.bodies().length >= 2), "the turn ends");
    assert.match(readText(r.bodies()[0]), /This run has no tab: it started with no page\. .* `navigate` to an absolute http\(s\) URL opens a tab there once the person approves, and the run goes on there\./);
    assert.ok(toolResults(r.bodies().at(-1)).includes('Error: "exec" needs a page, and this run has no tab. The tools that need no page still work. A `navigate` to an absolute http(s) URL opens a tab once the person approves, or the person can bring this session to a tab.'));
});

test("a run with no tab and no navigate keeps the page tool's answer as it was: only the person can bring it to a tab", T, async () => {
    // Every run the worker builds has navigate (run-assembly.ts `userRunOptions`), and a run a page built ends with its page,
    // so no such run reaches here today: the answer is held to its old text for when one does.
    const { noPageText } = await import("../src/sw/no-tab.ts");
    assert.equal(noPageText("exec"), 'Error: "exec" needs a page, and this run has no tab. The tools that need no page still work. The person can bring this session to a tab.');
    assert.equal(noPageText("exec", false), noPageText("exec"));
    assert.match(noPageText("exec", true), /A `navigate` to an absolute http\(s\) URL opens a tab once the person approves, or the person can bring this session to a tab\.$/);
});

// --- a FIRST turn moved while it runs: queued, not refused as a resume (bring-here.ts; a tab run's first turn too) ---

test("a tab run's first turn brought to another tab while it runs is queued and moves at its next step, not refused as still going", T, async () => {
    let release;
    const holdFirst = new Promise((res) => { release = res; });
    const r = await run({ first: [{ name: "agent_api_docs", args: {} }, exec], holdFirst });
    assert.ok(await until(() => r.live() && r.bodies().length === 1), "the first turn's first model call is out");
    const answer = await r.bg.send({ type: "MOVE_RUN", payload: { runId: r.hash } }, hudOn(8));
    assert.ok("queued" in (answer.data ?? {}), `queued: ${JSON.stringify(answer)}`);
    release();
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.ok(r.bg.tabMessages.some(([t, m]) => t === 8 && m?.type === "RUN_TOOL_IN_PAGE" && m.payload?.name === "exec"), "the exec after the move went to tab 8");
    const moved = (await tabLog(r)).filter((e) => e.kind === "moved");
    assert.deepEqual(moved.map((e) => [e.detail.from, e.detail.to, e.detail.live]), [[7, 8, true]]);
});

// --- a running turn with no tab, brought to a tab by the person (MOVE_RUN.md, shape (b) from no tab) ---

test("a running turn with no tab, brought to a tab: it moves at its next step, nothing is sent to no tab, and no tab it left is recorded", T, async () => {
    let release;
    const holdFirst = new Promise((res) => { release = res; });
    const r = await run({ detached: true, first: [{ name: "agent_api_docs", args: {} }, exec], holdFirst });
    assert.ok(await until(() => r.live() && r.bodies().length === 1), "the turn's first model call is out");
    assert.ok("queued" in ((await r.bg.send({ type: "MOVE_RUN", payload: { runId: r.hash } }, hudOn(8))).data ?? {}), "a first turn's move is queued, not refused as a resume");
    assert.ok((await tabLog(r)).some((e) => e.kind === "move-queued"), "queued for its next step");
    release();
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.ok(r.bg.tabMessages.some(([t, m]) => t === 8 && m?.type === "RUN_TOOL_IN_PAGE" && m.payload?.name === "exec"), "the exec after the move went to tab 8");
    assert.equal(r.bg.tabMessages.filter(([t]) => t === -1).length, 0, "nothing was sent to the sentinel: no leave note, no finish");
    const moved = (await tabLog(r)).filter((e) => e.kind === "moved");
    assert.deepEqual(moved.map((e) => [e.detail.from, e.detail.to, e.detail.live]), [[-1, 8, true]]);
    assert.match(readText(r.bodies().at(-1)), /the person moved this run from a tab to the tab at https:\/\/other\.example\/doc;/);
    assert.ok(await until(() => r.rows().get(r.hash)?.background === undefined), "the row no longer says no tab");
});

// --- detaching a run from an open tab (TABLESS_RUN.md, "As built, part 5"): a move to no tab, the tab left open ---

/** Detaches the run from the HUD on `tabId`, as the card's "Detach from this tab" does. */
const detach = (r, tabId = 7) => r.bg.send({ type: "DETACH_RUN", payload: { runId: r.hash } }, hudOn(tabId));
/** The system notes the model read that say the person detached the run. */
const detachedNotes = (body) => (body?.messages ?? []).filter((m) => m.role === "system" && /the person detached this run from its tab/.test(String(m.content)));
/** The clause a detach note adds for a run that has `navigate` (no-tab.ts NO_TAB_NAV_CLAUSE). */
const NAV_CLAUSE = "`navigate` to an absolute http(s) URL opens a tab there once the person approves";
/** What the tab was told on its card when the run left it. */
const leaveNotes = (r, tabId = 7) => r.bg.tabMessages.filter(([t, m]) => t === tabId && m?.type === "ML_DEBUG_TO_PAGE" && m.event?.kind === "agent-note" && /left this tab/.test(m.event.text ?? ""));

test("detach from the HUD between turns: the run is held with no tab, the tab stays open and is told, the release is armed", T, async () => {
    const r = await run();
    assert.ok(await until(() => r.turns() >= 1 && !r.live()));
    assert.deepEqual(await detach(r), { data: true });
    assert.ok(await until(() => r.rows().get(r.hash)?.background?.noTab === true), "the row says it is held with no tab");
    assert.equal(typeof r.rows().get(r.hash).background.releaseAt, "number", "the release deadline is set, as a closed tab's is");
    assert.equal(r.rows().get(r.hash).page?.url, SITE_URL, "the page it worked on still is its page");
    assert.equal(r.bg.tabsRemoved.length, 0, "the tab is not closed");
    const told = leaveNotes(r);
    assert.equal(told.length, 1, "the tab's card says where it went");
    assert.match(told[0][1].event.text, /within 10 minutes, its Python names and saved values are let go; its transcript is kept/);
    const log = (await tabLog(r)).filter((e) => e.kind === "no-tab");
    assert.deepEqual(log.map((e) => [e.reason, e.detail.wasTab]), [["detached", 7]]);
});

test("a detached run's next turn has no page, and the model is told once, by URL, that the person detached it", T, async () => {
    const r = await run();
    assert.ok(await until(() => r.turns() >= 1 && !r.live()));
    await detach(r);
    const sent = r.pageCalls().length;
    r.script.push(exec);
    assert.deepEqual(await send(r, "go on"), { ok: true, data: { mode: "turn" } });
    assert.equal(r.pageCalls().length, sent, "nothing went to the tab it left");
    assert.ok(toolResults(r.bodies().at(-1)).some((t) => /"exec" needs a page, and this run has no tab/.test(t)));
    const notes = detachedNotes(r.bodies().at(-1));
    assert.equal(notes.length, 1);
    assert.match(notes[0].content, /^\[the person detached this run from its tab \(https:\/\/site\.example\/page\): it has no tab now\./);
    assert.doesNotMatch(notes[0].content, /"Site"/, "no title");
    await send(r, "and again", 2);
    assert.equal(detachedNotes(r.bodies().at(-1)).length, 1, "told once: the note stays in the history, not added again");
});

test("the detach note is given once: the turn that reads it takes it off the run, and a later turn is not told again", T, async () => {
    let release;
    const held = new Promise((res) => { release = res; });
    const r = await run({ first: [], holdAt: 1, holdFirst: held });
    assert.ok(await until(() => r.turns() >= 1 && !r.live()));
    await detach(r);
    // The state inspector's "run.moved": what the run's next turn will tell the model.
    const pending = async () => (await r.bg.send({ type: "DUMP_RUN_STATE", payload: { run: r.hash } }, { url: "chrome-extension://test/chat.html" })).data.entries.find((e) => e.id === "run.moved")?.value;
    assert.match(String(await pending()), /the person detached this run from its tab/, "control: the note waits for the next turn");
    r.port.send({ type: "cmd", id: 61, command: { type: "session.send", session: session(r.hash), text: "go on" } });
    assert.ok(await until(() => r.live() && r.bodies().length >= 1), "the follow-up turn is running, its model call held");
    assert.equal(await pending(), undefined, "the turn took the note: it is not left on the run for the next one");
    release();
    assert.ok(await until(() => !r.live()));
    assert.equal(detachedNotes(r.bodies().at(-1)).length, 1, "the turn told the model once");
});

test("detach is refused from a page, and from the HUD of a tab the run is not on", T, async () => {
    const r = await run();
    assert.ok(await until(() => r.turns() >= 1 && !r.live()));
    assert.match((await detach(r, 8)).error ?? "", /only from the extension's own surface in the tab it is on/, "tab 8's card names tab 7's run");
    assert.match((await r.bg.send({ type: "DETACH_RUN", payload: { runId: r.hash } }, shellOn(7))).error ?? "", /Refused/, "the page itself");
    assert.notEqual(r.rows().get(r.hash)?.background?.noTab, true, "still on its tab");
    assert.equal(leaveNotes(r).length, 0);
});

test("a message typed on the tab a run was detached from is refused with where it went, not 'moved to another tab'", T, async () => {
    const r = await run();
    assert.ok(await until(() => r.turns() >= 1 && !r.live()));
    await detach(r);
    const res = await r.bg.send({ type: "USER_RUN_ACTION", payload: { hash: r.hash, action: "send", text: "still here?", surface: "hud" } }, hudOn(7));
    assert.match(res.refused ?? res.error ?? "", /left this tab and has no tab now/);
    assert.doesNotMatch(res.refused ?? res.error ?? "", /moved to another tab/);
});

test("detached, then brought back to the tab it left: the next turn runs there again", T, async () => {
    const r = await run();
    assert.ok(await until(() => r.turns() >= 1 && !r.live()));
    await detach(r);
    assert.deepEqual(await r.bg.send({ type: "MOVE_RUN", payload: { runId: r.hash } }, hudOn(7)), { data: true });
    assert.ok(await until(() => r.rows().get(r.hash)?.background === undefined), `the row no longer says no tab: ${JSON.stringify(r.rows().get(r.hash)?.background)}`);
    r.script.push(exec);
    await send(r, "go on");
    assert.ok(r.bg.tabMessages.some(([t, m]) => t === 7 && m?.type === "RUN_TOOL_IN_PAGE" && m.payload?.name === "exec"), "the exec went to tab 7");
});

test("detach during a turn from the HUD is queued: the step out finishes on the tab, the next page tool has no page", T, async () => {
    let release;
    const held = new Promise((res) => { release = res; });
    let n = 0;
    const r = await run({ first: [exec, exec], onExec: async (t) => { if (n++ === 0) await held; return { result: `ran on ${t}` }; } });
    assert.ok(await until(() => r.pageCalls().length === 1), "the first exec is out, its gate answered on the tab");
    const answer = await detach(r);
    assert.match(answer.data?.queued ?? "", /leaves this tab when its current step ends/);
    assert.notEqual(r.rows().get(r.hash)?.background?.noTab, true, "not detached while the step is out");
    release();
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.equal(r.pageCalls().length, 1, "the second exec went nowhere");
    const last = r.bodies().at(-1);
    assert.ok(toolResults(last).some((t) => /needs a page, and this run has no tab/.test(t)));
    assert.equal(detachedNotes(last).length, 1, "the model was told at the step boundary");
    assert.ok(detachedNotes(last)[0].content.includes(NAV_CLAUSE), "a run with navigate is told navigate opens a tab");
    assert.ok(r.bg.tabMessages.some(([t, m]) => t === 7 && m?.type === "RUN_TOOL_IN_PAGE" && m.payload?.finish), "the old page's registration ended");
    assert.equal(leaveNotes(r).length, 1);
    assert.ok(await until(() => r.rows().get(r.hash)?.background?.noTab === true));
    assert.equal(typeof r.rows().get(r.hash).background.releaseAt, "number", "armed at the turn's end");
});

test("a run without navigate, detached during a turn, is not told navigate opens a tab", T, async () => {
    // Every run the worker builds for the person has navigate, so this one comes from a stored snapshot whose toolset
    // has none (a run handed to the worker with its own tools), restored by a fresh worker and given a turn.
    let releaseFirst;
    const heldFirst = new Promise((res) => { releaseFirst = res; });
    const first = await run({ first: [exec], onExec: async () => { await heldFirst; return { result: "ran" }; } });
    assert.ok(await until(() => first.pageCalls().length === 1), "the first run's exec is out");
    const key = `ml_bgrun_${first.hash}`;
    assert.ok(first.bg.localStore[key], "the turn checkpointed the run");
    const snap = structuredClone(first.bg.localStore[key]);
    releaseFirst();
    assert.ok(snap.p.rebuild?.toolNames?.includes("navigate"), "control: the snapshot's rebuild names navigate");
    snap.p.rebuild.toolNames = snap.p.rebuild.toolNames.filter((n) => n !== "navigate");
    snap.p.tools = (snap.p.tools ?? []).filter((t) => t.name !== "navigate");
    let release;
    const held = new Promise((res) => { release = res; });
    let n = 0;
    const r = await run({ first: [], local: { [key]: snap }, onExec: async () => { if (n++ === 0) await held; return { result: "ran" }; } });
    const hash = first.hash;
    const liveOf = () => r.bg.context.__mlRunStateForTest().controllers.includes(hash);
    assert.ok(await until(() => r.bg.context.__mlRunStateForTest().bgRuns.includes(hash) && !r.live()), "restored, and the new worker's own run has settled");
    r.script.push(exec, exec);
    const sent = await r.bg.send({ type: "USER_RUN_ACTION", payload: { hash, action: "send", text: "go on", surface: "hud" } }, hudOn(7));
    assert.ok(!sent?.error && !sent?.refused, `the turn starts: ${JSON.stringify(sent)}`);
    assert.ok(await until(() => r.pageCalls().length === 1), "the first exec is out");
    assert.match((await r.bg.send({ type: "DETACH_RUN", payload: { runId: hash } }, hudOn(7))).data?.queued ?? "", /leaves this tab when its current step ends/);
    release();
    assert.ok(await until(() => !liveOf()), "the turn ends");
    const notes = detachedNotes(r.bodies().at(-1));
    assert.equal(notes.length, 1, "told at the step boundary");
    assert.ok(!notes[0].content.includes(NAV_CLAUSE), notes[0].content);
});

test("a detach queued in a turn, then the worker evicted before the step ends: the restored run is still on its tab, nothing queued", T, async () => {
    // The queued detach is the queued move's entry (`run.queuedMove`), worker memory only (lostOn worker-eviction): the
    // turn's checkpoint must not carry it either, or a new worker would detach a run nobody is watching any more.
    let release;
    const held = new Promise((res) => { release = res; });
    const key = (h) => `ml_bgrun_${h}`;
    let snap, hash;
    const r = await run({ first: [exec, exec], onExec: async () => { await held; return { result: "ran" }; } });
    hash = r.hash;
    assert.ok(await until(() => r.pageCalls().length === 1), "the first exec is out");
    snap = structuredClone(r.bg.localStore[key(hash)]);
    assert.ok(snap, "the turn checkpointed the run before the step went out");
    assert.match((await detach(r)).data?.queued ?? "", /leaves this tab when its current step ends/);
    // Whatever the worker writes after the detach is queued is the last checkpoint an eviction would leave.
    if (r.bg.localStore[key(hash)]) snap = structuredClone(r.bg.localStore[key(hash)]);
    assert.equal(snap.tabId, 7, "the checkpoint still names the tab");
    assert.equal(JSON.stringify(snap).includes("queuedMove"), false, "the checkpoint carries no queued move");
    const bg = loadBackground({
        config: { chatUrl: "http://host/api/chat/completions", apiKey: "k", model: "m", apiFormat: "openai", debugMode: "off" },
        local: { [key(hash)]: snap },
        openTabs: [{ id: 7, windowId: 3, active: true, url: SITE_URL, title: "Site" }],
        onFetch: async () => jsonResponse({ data: [] }),
    });
    const state = () => bg.context.__mlRunStateForTest();
    assert.ok(await until(() => state().bgRuns.includes(hash)), "the run is restored");
    assert.deepEqual(state().activeRuns, [[7, [hash]]], "on the tab it was on: the queued detach went with the worker");
    assert.equal(bg.tabMessages.filter(([, m]) => m?.type === "ML_DEBUG_TO_PAGE" && /left this tab/.test(m.event?.text ?? "")).length, 0, "the tab is not told it was left");
    release();
});

test("session.resume detached with fromTab detaches a run on an open tab; without it the same run still answers conflict", T, async () => {
    const r = await run({ first: [], indexedDB: new (require("fake-indexeddb").IDBFactory)(), keep: true });
    assert.ok(await until(() => !r.live() && r.bodies().length >= 1));
    const cmd = (id, target) => { r.port.send({ type: "cmd", id, command: { type: "session.resume", session: session(r.hash), target } }); return until(() => r.port.messages.some((m) => m.type === "result" && m.id === id)).then(() => r.port.messages.find((m) => m.type === "result" && m.id === id).result); };
    // A stale row's first send (part 4's composer, or an old client): no `fromTab`, so it does not pull the run off its tab.
    assert.equal((await cmd(81, { kind: "detached" })).error?.code, "conflict");
    assert.notEqual(r.rows().get(r.hash)?.background?.noTab, true);
    assert.equal((await cmd(82, { kind: "detached", fromTab: true })).ok, true);
    assert.ok(await until(() => r.rows().get(r.hash)?.background?.noTab === true), "the chip's row detached it");
    assert.equal(leaveNotes(r).length, 1);
});

test("the runtime says it can detach a run from its tab (capabilities.detachTab)", T, async () => {
    const r = await run({ first: [] });
    r.port.send({ type: "cmd", id: 83, command: { type: "runtime.info", runtime: "local" } });
    assert.ok(await until(() => r.port.messages.some((m) => m.type === "result" && m.id === 83)));
    assert.equal(r.port.messages.find((m) => m.type === "result" && m.id === 83).result.data?.capabilities?.detachTab, true);
});

test("detach while a follow-up turn is STARTING is refused: the run stays on its tab, nothing is queued or told", T, async () => {
    let release;
    const held = new Promise((res) => { release = res; });
    let hold = false, adopting = 0;
    const r = await run({ first: [], onAdopt: async () => { if (hold) { adopting++; await held; } return { pageInfo: "" }; } });
    assert.ok(await until(() => r.turns() >= 1 && !r.live()));
    hold = true;
    const sending = r.bg.send({ type: "USER_RUN_ACTION", payload: { hash: r.hash, action: "send", text: "go on", surface: "hud" } }, hudOn(7));
    assert.ok(await until(() => adopting === 1 && r.bg.context.__mlRunStateForTest().starting.includes(r.hash)), "the follow-up is starting: its page adoption is out");
    const answer = await detach(r);
    assert.match(answer.error ?? answer.refused ?? "", /./, `refused: ${JSON.stringify(answer)}`);
    assert.notEqual(answer.data, true, "not detached");
    assert.notEqual(r.rows().get(r.hash)?.background?.noTab, true, "still on its tab");
    assert.equal(leaveNotes(r).length, 0, "the tab was not told it was left");
    release();
    await sending;
    assert.ok(await until(() => !r.live() && r.bodies().length >= 2), "the follow-up turn runs and ends");
    assert.notEqual(r.rows().get(r.hash)?.background?.noTab, true, "the turn that was starting did not end detached");
    assert.equal(detachedNotes(r.bodies().at(-1)).length, 0, "the model was told nothing of a detach");
    assert.equal((await tabLog(r)).filter((e) => e.kind === "no-tab" || e.kind === "move-queued").length, 0);
});

test("a worker run that was started to stay on its page (crossPage false) is not detached during a turn: refused, nothing queued", T, async () => {
    // A page-built run started with `crossPage: false` and later handed to the worker keeps a rebuild in its snapshot but
    // registers none for a turn (`trackRun` is skipped), so nothing could re-point its tools: a worker run, running, with
    // no entry in `runRebuilds`. Played as the neighbouring row does, from a stored snapshot restored by a fresh worker.
    let releaseFirst;
    const heldFirst = new Promise((res) => { releaseFirst = res; });
    const first = await run({ first: [exec], onExec: async () => { await heldFirst; return { result: "ran" }; } });
    assert.ok(await until(() => first.pageCalls().length === 1), "the first run's exec is out");
    const key = `ml_bgrun_${first.hash}`;
    const snap = structuredClone(first.bg.localStore[key]);
    releaseFirst();
    assert.equal(snap.p.builtBy, "worker", "control: the snapshot is a worker run's");
    snap.p.crossPage = false;
    let release;
    const held = new Promise((res) => { release = res; });
    const r = await run({ first: [], local: { [key]: snap }, onExec: async () => { await held; return { result: "ran" }; } });
    const hash = first.hash;
    assert.ok(await until(() => r.bg.context.__mlRunStateForTest().bgRuns.includes(hash) && !r.live()), "restored, and the new worker's own run has settled");
    r.script.push(exec);
    const sent = await r.bg.send({ type: "USER_RUN_ACTION", payload: { hash, action: "send", text: "go on", surface: "hud" } }, hudOn(7));
    assert.ok(!sent?.error && !sent?.refused, `the turn starts: ${JSON.stringify(sent)}`);
    assert.ok(await until(() => r.pageCalls().length === 1), "the exec is out");
    const state = () => r.bg.context.__mlRunStateForTest();
    assert.ok(state().controllers.includes(hash) && !state().rebuilds.includes(hash), "control: running, with no rebuild registered");
    const answer = await r.bg.send({ type: "DETACH_RUN", payload: { runId: hash } }, hudOn(7));
    assert.match(answer.error ?? answer.refused ?? "", /started to stay on its page/, JSON.stringify(answer));
    release();
    assert.ok(await until(() => !state().controllers.includes(hash)), "the turn ends");
    assert.equal(r.rows().get(hash)?.background?.noTab === true, false, "still on its tab: nothing was queued");
    assert.equal(r.bg.tabMessages.filter(([t, m]) => t === 7 && m?.type === "ML_DEBUG_TO_PAGE" && /left this tab/.test(m.event?.text ?? "")).length, 0);
});

test("session.resume detached with fromTab while a follow-up turn is going is refused and the run is not detached, nothing queued", T, async () => {
    // The index row says "running" by then, so the command's own conflict answers first: `detachFromTab`'s running guard
    // (sw-sessions.ts) is the second line behind it, for a turn whose row has not caught up, and no flow reaches it alone.
    let release;
    const held = new Promise((res) => { release = res; });
    const r = await run({ first: [], holdAt: 1, holdFirst: held, indexedDB: new (require("fake-indexeddb").IDBFactory)(), keep: true });
    assert.ok(await until(() => r.turns() >= 1 && !r.live()));
    void r.bg.send({ type: "USER_RUN_ACTION", payload: { hash: r.hash, action: "send", text: "go on", surface: "hud" } }, hudOn(7));
    assert.ok(await until(() => r.live()), "the follow-up turn is running, its model call held");
    r.port.send({ type: "cmd", id: 91, command: { type: "session.resume", session: session(r.hash), target: { kind: "detached", fromTab: true } } });
    assert.ok(await until(() => r.port.messages.some((m) => m.type === "result" && m.id === 91)));
    const res = r.port.messages.find((m) => m.type === "result" && m.id === 91).result;
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.error?.code, "conflict");
    release();
    assert.ok(await until(() => !r.live()), "the turn ends");
    assert.notEqual(r.rows().get(r.hash)?.background?.noTab, true, "still on its tab after the turn");
    assert.equal(leaveNotes(r).length, 0, "no leave note: nothing was queued");
    assert.equal((await tabLog(r)).filter((e) => e.kind === "move-queued" || e.kind === "no-tab").length, 0);
});

test("a run detached between turns takes its history off the tab's replay ring: brought to another tab, that card gets it", T, async () => {
    const r = await run();
    assert.ok(await until(() => r.turns() >= 1 && !r.live()));
    const ring = () => r.bg.context.__mlRunStateForTest().replayTabs;
    assert.ok(ring().includes(7), "control: the settled run's history is on tab 7's ring");
    await detach(r);
    assert.ok(!ring().includes(7), `tab 7's ring no longer holds the run: ${JSON.stringify(ring())}`);
    const since = r.bg.tabMessages.length;
    assert.deepEqual(await r.bg.send({ type: "MOVE_RUN", payload: { runId: r.hash } }, hudOn(8)), { data: true });
    const replayed = r.bg.tabMessages.slice(since).filter(([t, m]) => t === 8 && m?.type === "ML_DEBUG_TO_PAGE" && m.event?.id === r.hash);
    assert.ok(replayed.some(([, m]) => m.event.kind === "agent"), "tab 8's card gets the run's history, its start included");
});

// --- a run with no tab across a worker eviction ---

test("UPGRADE: a stored snapshot on a tab restores as before, and one with no tab restores held with no tab, on no tab", T, async () => {
    // What a turn's checkpoint writes (sw-runs.ts persistRun): the old form names a tab by its number; a run whose tab
    // closed mid-turn is checkpointed with the sentinel, which is a number too, so the restore keeps both.
    const snap = (runId, tabId) => ({ p: { runId, task: "t", tools: [], rebuild: { tools: [] } }, tabId, messages: [], version: "9.9.9", ts: Date.now() });
    const bg = loadBackground({
        config: { chatUrl: "http://host/api/chat/completions", apiKey: "k", model: "m", apiFormat: "openai", debugMode: "off" },
        local: { ml_bgrun_onatab01: snap("onatab01", 7), ml_bgrun_notab001: snap("notab001", -1) },
        openTabs: [{ id: 7, windowId: 3, active: true, url: SITE_URL, title: "Site" }],
    });
    const state = () => bg.context.__mlRunStateForTest();
    assert.ok(await until(() => state().bgRuns.includes("onatab01") && state().bgRuns.includes("notab001")), "both are restored");
    assert.deepEqual(state().activeRuns, [[7, ["onatab01"]]], "the run on a tab is registered on it, the one with no tab on none");
    assert.ok(state().rebuilds.includes("notab001"), "and the one with no tab keeps its rebuild, so a move onto a tab can adopt it");
});

// --- what does not change ---

test("a run that never lost its tab carries no background field, and its tab is named", T, async () => {
    const r = await run();
    assert.ok(await until(() => r.turns() >= 1 && !r.live()));
    await until(() => r.rows().get(r.hash)?.page?.tabId === 7, 200);
    const row = r.rows().get(r.hash);
    assert.equal(row.background, undefined);
    assert.equal(row.page?.tabId, 7);
});

// --- a run's Python namespace loss, told once (TABLESS_RUN.md, "As built, part 6") ---

// The harness gives the runtime no id, so the offscreen document's sender carries none either.
const OFFSCREEN = { url: "chrome-extension://test/offscreen.html" };
const PY = { name: "python_exec", args: { code: "x = 1" } };
/** The stored drop record of a session (`runmeta`), or undefined. */
async function storedDrop(idb, hash) {
    if (!(await idb.databases()).some((d) => d.name === "ml-saved-sessions")) return undefined;
    return new Promise((resolve, reject) => {
        const open = idb.open("ml-saved-sessions");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result;
            if (!db.objectStoreNames.contains("runmeta")) { db.close(); resolve(undefined); return; }
            const req = db.transaction("runmeta", "readonly").objectStore("runmeta").get(hash);
            req.onsuccess = () => { db.close(); resolve(req.result?.nsDropped); };
            req.onerror = () => { db.close(); reject(req.error); };
        };
    });
}
/** The payload a saved session's `runmeta` holds, or undefined. */
async function storedPayload(idb, hash) {
    return new Promise((resolve, reject) => {
        const open = idb.open("ml-saved-sessions");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result;
            const req = db.transaction("runmeta", "readonly").objectStore("runmeta").get(hash);
            req.onsuccess = () => { db.close(); resolve(req.result?.payload); };
            req.onerror = () => { db.close(); reject(req.error); };
        };
    });
}
/** The offscreen document reports the run's namespace dropped (`PY_NS_DROPPED`), and the record is in the store. */
async function dropped(r, rec) {
    void r.bg.send({ type: "PY_NS_DROPPED", run: r.hash, ...rec }, OFFSCREEN);   // answers nothing, so never awaited
    let got;
    for (let i = 0; i < 80 && got?.at !== rec.at; i++) { got = await storedDrop(r.indexedDB, r.hash); if (got?.at !== rec.at) await new Promise((x) => setTimeout(x, 25)); }
    assert.equal(got?.at, rec.at, "the record is stored");
}
/** The worker's python_exec cells of the run so far, as the offscreen document received them. */
const cells = (r) => r.bg.pyRuns.filter((m) => m.type === "PY_RUN" && m.principal === `run:${r.hash}` && !m.inside);
const NO_PAGE_PY = { pyInside: () => ({ ok: true, stdout: "" }) };
/** Resume with no tab, then send one message whose turn runs one python_exec cell; the cell count before it, so its own is `cells(r)[n]`. */
async function resumeHeld(r) {
    const res = await r.command({ type: "session.resume", session: session(r.hash), target: { kind: "detached" } });
    assert.equal(res.ok, true, JSON.stringify(res));
}
async function cellTurn(r, text = "go on") {
    const n = cells(r).length, calls = r.bodies().length, asked = cards(r, "python_exec").length;
    r.script.push(PY);
    if (!r.port.messages.some((m) => m.type === "stream")) r.port.send({ type: "events", sub: 1, hash: r.hash });
    const sent = await r.command({ type: "session.send", session: session(r.hash), text });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    // python_exec asks the person unless its cell is inside the dialect, which this harness does not play: approve it.
    assert.ok(await until(() => cards(r, "python_exec").length > asked), "the python_exec card is shown");
    const card = cards(r, "python_exec").at(-1);
    await r.command({ type: "approval.answer", session: session(r.hash), seq: card.seq, decision: "approve" });
    assert.ok(await until(() => !r.live() && r.bodies().length >= calls + 2), "the turn ends");
    assert.equal(cells(r).length, n + 1, "the turn ran one python_exec cell");
    return cells(r)[n];
}

test("a stored drop record the run was not told of rides its next cell as `loss`, and a cell that reports it told stops it", T, async () => {
    const r = await restarted({ py: NO_PAGE_PY });
    await resumeHeld(r);
    await dropped(r, { at: 1700000000000, reason: "idle" });
    const first = await cellTurn(r);
    assert.deepEqual(first.loss, { at: 1700000000000, reason: "idle" });
    // Not told yet: the offscreen document has not answered with a line, so the next cell carries it again.
    assert.deepEqual((await cellTurn(r)).loss, { at: 1700000000000, reason: "idle" }, "an unanswered loss is supplied again");
});

test("a cell result that carries nsResetAt marks that loss told: the following cell carries no `loss`", T, async () => {
    const at = 1700000000000;
    const r = await restarted({ py: { ...NO_PAGE_PY, onPyRun: (m) => (m.loss ? { ok: true, stdout: "namespace reset at x: idle", nsReset: "namespace reset at x: idle", nsResetAt: m.loss.at } : { ok: true, stdout: "" }) } });
    await resumeHeld(r);
    await dropped(r, { at, reason: "idle" });
    assert.equal((await cellTurn(r)).loss?.at, at);
    assert.equal((await cellTurn(r)).loss, undefined, "told once");
    assert.equal((await cellTurn(r)).loss, undefined, "and stays told");
});

test("UPGRADE: a payload saved with no `nsToldAt` (as old code wrote it), resumed with no tab over a stored record, is told once, by the note", T, async () => {
    const at = 1700000000001;
    const r = await restarted({ py: { ...NO_PAGE_PY, onPyRun: (m) => (m.loss ? { ok: true, stdout: "", nsResetAt: m.loss.at } : { ok: true, stdout: "" }) } });
    assert.equal((await storedPayload(r.indexedDB, r.hash))?.nsToldAt, undefined, "control: the saved payload has no nsToldAt");
    await dropped(r, { at, reason: "tab-closed" });
    await resumeHeld(r);
    const first = await cellTurn(r);
    assert.ok(noteOf(r.bodies()[0]).includes(`(reset at ${new Date(at).toISOString()}: tab-closed)`), noteOf(r.bodies()[0]));
    assert.equal(first.loss, undefined, "named by the note, so not supplied by the cell");
    assert.equal((await cellTurn(r)).loss, undefined);
});

test("a second release, a new record with a new `at`, is told again", T, async () => {
    const r = await restarted({ py: { ...NO_PAGE_PY, onPyRun: (m) => (m.loss ? { ok: true, stdout: "", nsResetAt: m.loss.at } : { ok: true, stdout: "" }) } });
    await resumeHeld(r);
    await dropped(r, { at: 1700000000000, reason: "idle" });
    assert.equal((await cellTurn(r)).loss?.at, 1700000000000);
    assert.equal((await cellTurn(r)).loss, undefined);
    await dropped(r, { at: 1700000099999, reason: "person" });
    assert.deepEqual((await cellTurn(r)).loss, { at: 1700000099999, reason: "person" }, "the new record is told");
    assert.equal((await cellTurn(r)).loss, undefined);
});

// --- the resume event's `python`, for each branch ---

/** The `python` of the `session-resumed` events the port got (undefined: none came; `null`: one came without it). */
const resumedEvents = (r) => r.port.messages.filter((m) => m.type === "stream" && m.message?.type === "event" && m.message.event?.kind === "session-resumed").map((m) => m.message.event);
const resumedPython = (r) => {
    const evs = resumedEvents(r);
    return evs.length ? (evs.at(-1).python ?? null) : undefined;
};
const resumeOnly = async (r, target = { kind: "detached" }) => {
    r.port.send({ type: "events", sub: 1, hash: r.hash });
    const res = await r.command({ type: "session.resume", session: session(r.hash), target });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.ok(await until(() => resumedPython(r) !== undefined, 400), "a session-resumed event came");
    return resumedPython(r);
};

test("session.resume with no tab: `python` is kept with the count when the offscreen document holds the namespace", T, async () => {
    const r = await restarted({ pyHeld: () => ({ count: 12 }) });
    assert.deepEqual(await resumeOnly(r), { kept: { count: 12 } });
});

test("session.resume with no tab: held with no count reported is `kept` with none", T, async () => {
    const r = await restarted({ pyHeld: () => true });
    assert.deepEqual(await resumeOnly(r), { kept: {} });
});

test("session.resume with no tab: not held, with a stored record, is `reset` with it, its names through the scrub", T, async () => {
    const key = "sk-live-0123456789abcdef";
    const r = await restarted();
    await dropped(r, { at: 1700000000000, reason: "tab-closed", names: ["alpha", key, "beta"], total: 5 });
    // The key became a secret after the record was written: the stored name is scrubbed again on the way out.
    await r.bg.setSync({ apiKey: key });
    const py = await resumeOnly(r);
    assert.equal(py.reset.at, 1700000000000);
    assert.equal(py.reset.reason, "tab-closed");
    assert.equal(py.reset.total, 5);
    assert.equal(py.reset.names.length, 3);
    assert.equal(py.reset.names[0], "alpha");
    assert.ok(!JSON.stringify(py).includes(key), `the secret is shown: ${JSON.stringify(py)}`);
    assert.notEqual(py.reset.names[1], key);
});

test("session.resume with no tab: not held and no record is `gone`", T, async () => {
    const r = await restarted();
    assert.deepEqual(await resumeOnly(r), { gone: true });
});

/** Strip `python_exec` from the tools of a saved run's payload in the store, as a run saved without it would read. */
async function withoutPython(r) {
    await new Promise((resolve, reject) => {
        const o = r.indexedDB.open("ml-saved-sessions");
        o.onerror = () => reject(o.error);
        o.onsuccess = () => {
            const tx = o.result.transaction("runmeta", "readwrite");
            const st = tx.objectStore("runmeta");
            const g = st.get(r.hash);
            g.onsuccess = () => { const m = g.result; m.payload.tools = m.payload.tools.filter((t) => t.name !== "python_exec"); st.put(m, r.hash); };
            tx.oncomplete = () => { o.result.close(); resolve(); };
            tx.onerror = () => reject(tx.error);
        };
    });
}

test("session.resume: a run without python_exec has no `python` key", T, async () => {
    const r = await restarted({ pyHeld: () => true });
    await withoutPython(r);
    assert.equal(await resumeOnly(r), null, "the event came, without `python`");
    assert.equal("python" in resumedEvents(r).at(-1), false);
});

test("session.resume onto a tab carries `python` too", T, async () => {
    const r = await restarted({ pyHeld: () => ({ count: 4 }) });
    const py = await resumeOnly(r, { kind: "tab", tabId: 8 });
    assert.deepEqual(py, { kept: { count: 4 } });
    const r2 = await restarted();
    await dropped(r2, { at: 1700000000005, reason: "person" });
    assert.deepEqual(await resumeOnly(r2, { kind: "tab", tabId: 8 }), { reset: { at: 1700000000005, reason: "person" } });
});

// --- the no-tab resume note names a stored loss once ---

/** The no-tab note the model read at the head of the request, or "". */
const noteOf = (body) => readText(body).match(/\[this session was resumed with no tab:[^\]]*\]/)?.[0] ?? "";
/** Every no-tab note in the request, in order: a note given on an earlier resume stays in the run's history. */
const notesOf = (body) => [...readText(body).matchAll(/\[this session was resumed with no tab:[^\]]*\]/g)].map((m) => m[0]);

test("the no-tab resume note names the stored loss in the model's words and tells it: the next cell carries no `loss`", T, async () => {
    const at = 1700000000000;
    const r = await restarted();
    await dropped(r, { at, reason: "person" });
    await resumeHeld(r);
    const c = await cellTurn(r);
    assert.ok(noteOf(r.bodies()[0]).includes(` Its Python namespace was not kept (reset at ${new Date(at).toISOString()}: stopped by the person): names defined in earlier cells are gone.`), noteOf(r.bodies()[0]));
    assert.equal(c.loss, undefined, "told by the note, so not supplied again");
});

test("the no-tab resume note of a run already told of the loss gets the plain clause", T, async () => {
    const at = 1700000000000;
    const r = await restarted({ py: { ...NO_PAGE_PY, onPyRun: (m) => (m.loss ? { ok: true, stdout: "", nsResetAt: m.loss.at } : { ok: true, stdout: "" }) } });
    await resumeHeld(r);
    await dropped(r, { at, reason: "idle" });
    assert.equal((await cellTurn(r)).loss?.at, at, "told by a cell");
    for (let i = 0; i < 80 && (await storedPayload(r.indexedDB, r.hash))?.nsToldAt !== at; i++) await new Promise((x) => setTimeout(x, 25));
    assert.equal((await storedPayload(r.indexedDB, r.hash))?.nsToldAt, at, "the told mark is saved with the run");
    // The run is let go and resumed with no tab again (a worker evicted in between would lose the hold, not the told mark: it is on the payload).
    const e = await boot({ indexedDB: r.indexedDB, from: r.bg, hash: r.hash, py: { ...NO_PAGE_PY } });
    assert.ok(await until(() => e.rows().get(e.hash)));
    await resumeHeld(e);
    assert.equal((await cellTurn(e)).loss, undefined, "told already, so no cell supplies it");
    // The first resume's note stays in the run's history, so the request holds every note given so far: none names the
    // reset. A note naming it would be appended after the first one, so reading only the first would not see it.
    const notes = notesOf(e.bodies()[0]);
    assert.ok(notes.length >= 1, "the request holds the no-tab note");
    for (const note of notes) {
        assert.ok(note.includes(" Its Python namespace was not kept: names defined in earlier cells are gone."), note);
        assert.ok(!note.includes("reset at"), note);
    }
});

test("a stored record and a note on a run with no record: the plain clause, and no `loss` on its cells", T, async () => {
    const r = await restarted();
    await resumeHeld(r);
    const c = await cellTurn(r);
    assert.ok(noteOf(r.bodies()[0]).includes(" Its Python namespace was not kept: names defined in earlier cells are gone."));
    assert.equal(c.loss, undefined);
});
