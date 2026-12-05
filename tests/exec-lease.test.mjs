// exec-lease.test.mjs — mode 1 of docs/spec/ASYNC_CALLS.md on exec: a worker-built run's isolated exec that outruns its
// lease detaches into a page-bound task that ends with its turn (sw-exec-task.ts `leaseExec`), the inner-call clock, the
// cancel through the debugger (armed or not, our frame or the page's, idle), the turn's end and a page change through the
// task table (sw-tasks.ts), and the texts the model reads.
//
// The real worker modules under a mocked `chrome`: `debugger.sendCommand` records what the cancel sends and answers as a
// test chose (a pause landing in a given frame, or none; an enable that never answers). The exec itself is a promise the
// test settles, given the lease's controls. Real timers, small leases.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { IDBFactory } = createRequire(import.meta.url)("fake-indexeddb");
globalThis.indexedDB = new IDBFactory();

const T = { timeout: 20000 };
const session = {};
/** What the mocked debugger was sent, in order: [method, params]. */
const sent = [];
const listeners = new Set();
/** How the mock answers: where a pause lands (a frame URL, or null for none; `pauseQueue` gives each pause its own, in
 *  order, before `pauseIn`), whether the enable answers, and whether the verify's evaluate confirms. A pause lands only
 *  while the Debugger domain is enabled, as in Chrome. */
const dbg = { pauseIn: null, pauseQueue: [], enableHangs: false, enabled: false, verifies: true, scripts: [], onTerminate: null };
const emit = (tabId, method, params) => { for (const fn of [...listeners]) fn({ tabId }, method, params); };
globalThis.chrome = {
    runtime: { id: "ext-id", lastError: undefined, onMessage: { addListener() {} }, getURL: (p) => `chrome-extension://ext-id/${p}`, sendMessage: async () => ({}) },
    permissions: { contains: async () => true },
    storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        sync: { get: async (d) => ({ ...(d ?? {}) }), set: async () => {} },
        session: {
            get: async (k) => { const keys = typeof k === "string" ? [k] : Array.isArray(k) ? k : Object.keys(k ?? session); return Object.fromEntries(keys.filter((x) => x in session).map((x) => [x, session[x]])); },
            set: async (o) => { Object.assign(session, JSON.parse(JSON.stringify(o))); }, remove: async (k) => { for (const x of [k].flat()) delete session[x]; },
        },
        onChanged: { addListener() {} },
    },
    tabs: {},
    debugger: {
        attach: async () => {},
        detach: async () => {},
        onDetach: { addListener() {}, removeListener() {} },
        onEvent: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
        sendCommand: async (target, method, params) => {
            sent.push([method, params]);
            if (method === "Debugger.enable") {
                if (dbg.enableHangs) return new Promise(() => {});
                dbg.enabled = true;
                for (const s of dbg.scripts) emit(target.tabId, "Debugger.scriptParsed", s);
                return {};
            }
            if (method === "Debugger.disable") { dbg.enabled = false; return {}; }
            if (method === "Debugger.pause") {
                const url = dbg.pauseQueue.length ? dbg.pauseQueue.shift() : dbg.pauseIn;
                if (url !== null && dbg.enabled) setTimeout(() => emit(target.tabId, "Debugger.paused", { reason: "other", callFrames: [{ url: "inner.js", location: { scriptId: "9" } }, { url, location: { scriptId: "1" } }] }), 5);
                return {};
            }
            if (method === "Runtime.terminateExecution") dbg.onTerminate?.();
            if (method === "Runtime.evaluate") return { result: { value: dbg.verifies ? 1 : 2 } };
            return {};
        },
    },
};

const X = await import("../src/sw/sw-exec-task.ts");
const { leaseExec, execDetachedText, execCancelText, execCapText, withExecLease, EXEC_EXPECT_IGNORED_NOTE, EXEC_DETACH_DESC, EXEC_EXPECT_PARAM, EXEC_LEASE_MS, EXEC_LEASE_MAX_MS, EXEC_DETACHED_MAX_MS, ExecTail } = X;
const { taskAction, endTurnTasks, turnTasksRunning, cancelPageTasks, openTasks, closeTurnTasks, dropAllTaskMemory, detachTask, setTaskTurnHost } = await import("../src/sw/sw-tasks.ts");
const { runInboxes, runControllers, bgRuns } = await import("../src/sw/sw-runs.ts");
const { withoutWorld } = await import("../src/sw/exec-routing.ts");
const { offersTask } = await import("../src/tools/task-tool.ts");
const { lifetimesClause } = await import("../src/agent/prompts.ts");

let n = 0;
/** A fresh run and tab, with a live turn's inbox. */
function fresh() {
    n++;
    sent.length = 0;
    Object.assign(dbg, { pauseIn: null, pauseQueue: [], enableHangs: false, enabled: false, verifies: true, scripts: [], onTerminate: null });
    const runId = `run-x${n}`;
    runInboxes.set(runId, { tabId: 900 + n, queue: [] });
    return { runId, tabId: 900 + n };
}

/** An exec under the lease whose run the test settles: `ctl` is what the lease gave it. */
function leased(o) {
    let settle, fail, ctl;
    const call = new Promise((res, rej) => { settle = res; fail = rej; });
    const p = leaseExec({ how: "cdp", canDebug: true, expectMs: 40, ...o, run: (c) => { ctl = c; return call; }, late: (r) => ({ status: r.result.startsWith("Error:") ? "failed" : "done", text: r.result, result: null }) });
    return { p, settle, fail, ctl: () => ctl };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const methods = () => sent.map(([m]) => m);

// --- the texts ---

test("execDetachedText: each of rule 2's cases, with the figures read from their constants, and none of them empty or padded", () => {
    const def = execDetachedText("t1", EXEC_LEASE_MS, null, "");
    assert.match(def, /after 15 s; no expect_ms was given, so the 15 s default applied/);
    assert.match(def, /It ends when you answer, so await it first if you need its result: if still running then, it is cancelled, as it is if the page navigates or the tab closes, and at 5 min at the latest\.$/);
    const long = execDetachedText("t1", EXEC_LEASE_MAX_MS, 400_000, "");
    assert.match(long, /you expected ~400 s, and an exec runs attached for at most 150 s, so it is running as expected: wait for it, or use the task tool/);
    const stall = execDetachedText("t1", 9000, 9000, "console (1 lines so far):\nhi");
    assert.match(stall, /you expected ~9 s and it is still running: investigate the stall, or use the task tool/);
    assert.match(stall, /\nOutput so far:\nconsole \(1 lines so far\):\nhi$/);
    for (const t of [def, long, stall, EXEC_DETACH_DESC, EXEC_EXPECT_PARAM, EXEC_EXPECT_IGNORED_NOTE, execCapText("t1", "idle"), ...["terminated", "idle", "not-confirmed", "orphaned"].map(execCancelText)]) {
        assert.doesNotMatch(t, / {2}/, "no double spaces");
        assert.doesNotMatch(t, /undefined|NaN|\(\)/, t);
        assert.ok(t.trim().length > 20);
    }
    assert.doesNotMatch(def, /sign-in/, "no sign-in hint: its task ends with the turn");
});

test("the description, expect_ms and the lifetimes list read the lease's figures from their constants", () => {
    assert.ok(EXEC_DETACH_DESC.includes(`(or ${EXEC_LEASE_MS / 1000} s without it)`));
    assert.ok(EXEC_EXPECT_PARAM.includes(`At most ${EXEC_LEASE_MAX_MS / 1000} s`));
    assert.match(EXEC_DETACH_DESC, /one in the page's world never detaches: the call ends within 120 s\.$/);
    assert.ok(lifetimesClause(30, 60).includes(`An exec task: until you answer, the page changes, or ${EXEC_DETACHED_MAX_MS / 60_000} min.`));
    assert.equal(execCapText("t9", "terminated"), "exec task t9 was cancelled at the 5 min cap: It was stopped; the page's state is as the script left it.");
});

test("each cancel verdict has its own text, and only 'terminated' says the script stopped", () => {
    const texts = ["terminated", "idle", "not-confirmed", "orphaned"].map(execCancelText);
    assert.equal(new Set(texts).size, 4);
    assert.match(texts[0], /stopped/);
    for (const t of texts.slice(1)) assert.match(t, /ml\.\* calls now fail/);
});

// --- what a worker-driven run's model is offered ---

test("withExecLease gives exec expect_ms and the detach sentence, once, and leaves every other tool alone", () => {
    const tools = [{ name: "exec", description: "Run JS.", parameters: { type: "object", properties: { js: { type: "string" } } } }, { name: "click", description: "Click.", parameters: { type: "object", properties: {} } }];
    const once = withExecLease(tools);
    assert.equal(once[0].description, `Run JS. ${EXEC_DETACH_DESC}`);
    assert.equal(once[0].parameters.properties.expect_ms.description, EXEC_EXPECT_PARAM);
    assert.equal(once[1], tools[1]);
    assert.deepEqual(withExecLease(once), once, "applied twice, nothing doubles");
    assert.equal(tools[0].parameters.properties.expect_ms, undefined, "the run's own tools are not edited");
});

test("expect_ms never reaches the page: withoutWorld drops it beside world", () => {
    assert.deepEqual(withoutWorld({ js: "1", expect_ms: 5000, world: "page" }), { js: "1" });
    assert.deepEqual(withoutWorld({ js: "1", expect_ms: 5000 }), { js: "1" });
});

test("a run with exec is offered the task tool", () => {
    assert.equal(offersTask(false, ["exec"]), true);
    assert.equal(offersTask(false, ["click"]), false);
});

// --- the lease ---

test("an exec that ends inside its lease answers its result, and no task exists", T, async () => {
    const { runId, tabId } = fresh();
    const x = leased({ runId, tabId, expectMs: 200 });
    await wait(20);
    x.settle({ result: "42" });
    assert.deepEqual(await x.p, { result: "42" });
    assert.equal(turnTasksRunning(runId), false);
    assert.deepEqual(methods(), [], "nothing armed");
});

test("past its lease it detaches: the answer names the task, the console so far, and the late result reaches the turn's inbox", T, async () => {
    const { runId, tabId } = fresh();
    const live = [];
    const x = leased({ runId, tabId, expectMs: 40, onStream: (t) => live.push(t) });
    await wait(5);
    x.ctl().stream("line one\n");
    const r = await x.p;
    assert.ok(r.detached, "detached");
    assert.match(r.detached.text, /^Detached: exec detached as task t[0-9a-f]{6} after 0 s; you expected ~0 s and it is still running/);
    assert.match(r.detached.text, /Output so far:\nconsole \(1 lines so far\):\nline one$/);
    assert.deepEqual(live, ["line one\n"], "the step saw the line while attached");
    x.ctl().stream("line two\n");
    assert.deepEqual(live, ["line one\n"], "after the detach, the step no longer does");
    assert.ok(turnTasksRunning(runId));
    assert.deepEqual(methods().slice(0, 2), ["Debugger.enable", "Debugger.setBreakpointsActive"], "armed at the detach");
    assert.match(String(await taskAction(runId, { op: "tail", id: r.detached.id })), /line one\nline two/);
    x.settle({ result: "done: 7" });
    await wait(30);
    const inbox = runInboxes.get(runId).queue;
    assert.equal(inbox.length, 1);
    assert.match(inbox[0].text, new RegExp(`^\\[task ${r.detached.id} done after \\d+ s: done: 7\\]$`));
    assert.ok(methods().includes("Debugger.disable"), "disarmed when it ended");
});

test("a Stop while an exec runs attached: it never detaches into a task nothing would end, and its served calls are refused", T, async () => {
    const { runId, tabId } = fresh();
    const ctl = new AbortController();
    runControllers.set(runId, ctl);
    const x = leased({ runId, tabId, expectMs: 40 });
    const served = x.ctl().guard(async () => ({ ok: "read" }));
    ctl.abort();
    runControllers.delete(runId);
    runInboxes.delete(runId);
    assert.deepEqual(await served({}), { error: "This exec's task was cancelled, so its ml.* calls now fail." });
    assert.deepEqual(methods(), [], "nothing sent to the page: it was never armed");
    await wait(80);
    assert.equal(turnTasksRunning(runId), false);
    x.settle({ result: "late" });
    assert.deepEqual(await x.p, { result: "late" });
});

test("a run that does not stream tool output opens no console channel for the exec, and its tail says it cannot be read", T, async () => {
    const { runId, tabId } = fresh();
    const x = leased({ runId, tabId });
    assert.equal(x.ctl().stream, undefined, "no tap: the world gets no messaging and no binding it would not have had");
    const r = await x.p;
    assert.doesNotMatch(r.detached.text, /Output so far/);
    assert.equal(await taskAction(runId, { op: "tail", id: r.detached.id }), `task ${r.detached.id} running for 0 s. ${X.EXEC_TAIL_ABSENT}`);
    x.settle({ result: "x" });
});

test("time inside an inner ml.sh call is not charged: the exec does not detach while the inner call outlasts the lease", T, async () => {
    const { runId, tabId } = fresh();
    const x = leased({ runId, tabId, expectMs: 80 });
    await wait(5);
    const inner = x.ctl().inner(() => wait(250));
    let early = null;
    void x.p.then((v) => { early = v; });
    await inner;
    assert.equal(early, null, "not detached while the inner call ran");
    await wait(20);
    assert.equal(early, null, "about 5 ms charged so far, under the 80 ms lease");
    x.settle({ result: "ok" });
    assert.deepEqual(await x.p, { result: "ok" });
});

test("the exec's own time past the lease, after an inner call, still detaches it", T, async () => {
    const { runId, tabId } = fresh();
    const x = leased({ runId, tabId, expectMs: 60 });
    await x.ctl().inner(() => wait(100));
    const r = await x.p;
    assert.ok(r.detached);
    x.settle({ result: "late" });
});

// --- the cancel ---

test("unarmed (no debugger allowed), a cancel sends nothing and says the exec is only no longer awaited; its served calls are refused", T, async () => {
    const { runId, tabId } = fresh();
    const x = leased({ runId, tabId, canDebug: false });
    const served = x.ctl().guard(async () => ({ ok: "read" }));
    const r = await x.p;
    assert.equal(await taskAction(runId, { op: "cancel", id: r.detached.id }), `task ${r.detached.id}: ${execCancelText("orphaned")}`);
    assert.deepEqual(methods(), [], "no pause, no terminate: an unanswered terminate lands on whoever runs next");
    assert.deepEqual(await served({}), { error: "This exec's task was cancelled, so its ml.* calls now fail." });
    await wait(20);
    assert.match(runInboxes.get(runId).queue[0].text, new RegExp(`^\\[task ${r.detached.id} orphaned after \\d+ s: It is no longer awaited`), "an unconfirmed cancel leaves it orphaned, not cancelled");
});

test("an enable still pending (the thread was busy at the detach): the cancel is 'orphaned' and sends no terminate", T, async () => {
    const { runId, tabId } = fresh();
    dbg.enableHangs = true;
    const x = leased({ runId, tabId });
    const r = await x.p;
    const c = await taskAction(runId, { op: "cancel", id: r.detached.id });
    assert.match(String(c), /no longer awaited/);
    assert.ok(!methods().includes("Runtime.terminateExecution"));
    assert.ok(!methods().includes("Debugger.pause"));
});

test("armed, a pause in the task's own frame (its sourceURL) is terminated, resumed, then verified", T, async () => {
    const { runId, tabId } = fresh();
    const x = leased({ runId, tabId });
    dbg.pauseIn = `wml-exec-${x.ctl().tag}`;
    const r = await x.p;
    const c = await taskAction(runId, { op: "cancel", id: r.detached.id });
    assert.equal(c, `task ${r.detached.id}: ${execCancelText("terminated")}`);
    const m = methods();
    assert.ok(m.indexOf("Runtime.terminateExecution") > m.indexOf("Debugger.pause"));
    assert.ok(m.indexOf("Debugger.resume") > m.indexOf("Runtime.terminateExecution"), "resumed after the terminate was sent");
    assert.ok(m.lastIndexOf("Runtime.evaluate") > m.indexOf("Debugger.resume"), "verified after");
    await wait(20);
    assert.match(runInboxes.get(runId).queue[0].text, new RegExp(`^\\[task ${r.detached.id} cancelled after \\d+ s: It was stopped`));
});

test("armed, a pause in the CDP world's context (no sourceURL on the frame) counts as the task's own", T, async () => {
    const { runId, tabId } = fresh();
    dbg.scripts = [{ scriptId: "1", executionContextId: 77, url: "" }];
    const x = leased({ runId, tabId });
    x.ctl().onContext(77);
    dbg.pauseIn = "";
    const r = await x.p;
    assert.match(String(await taskAction(runId, { op: "cancel", id: r.detached.id })), /It was stopped/);
});

test("armed, a pause in the page's own code is resumed and never terminated: the verdict is idle", T, async () => {
    const { runId, tabId } = fresh();
    const x = leased({ runId, tabId });
    dbg.pauseIn = "https://site.example/app.js";
    const r = await x.p;
    const c = await taskAction(runId, { op: "cancel", id: r.detached.id });
    assert.equal(c, `task ${r.detached.id}: ${execCancelText("idle")}`);
    assert.ok(!methods().includes("Runtime.terminateExecution"));
    assert.ok(methods().includes("Debugger.resume"));
});

test("armed, no pause within the wait: idle, and the pending pause is taken back by a disable", T, async () => {
    const { runId, tabId } = fresh();
    const x = leased({ runId, tabId });
    const r = await x.p;
    sent.length = 0;
    const c = await taskAction(runId, { op: "cancel", id: r.detached.id });
    assert.match(String(c), /not running code just then/);
    assert.deepEqual(methods().slice(0, 2), ["Debugger.pause", "Debugger.disable"]);
    assert.ok(!methods().includes("Runtime.terminateExecution"));
});

test("armed, a terminate the verify does not confirm settles the task orphaned, never cancelled", T, async () => {
    const { runId, tabId } = fresh();
    const x = leased({ runId, tabId });
    dbg.pauseIn = `wml-exec-${x.ctl().tag}`;
    dbg.verifies = false;
    const r = await x.p;
    const c = await taskAction(runId, { op: "cancel", id: r.detached.id });
    assert.equal(c, `task ${r.detached.id}: ${execCancelText("not-confirmed")}`);
    assert.ok(methods().includes("Runtime.terminateExecution"), "positive control: the terminate was sent");
    await wait(20);
    assert.match(runInboxes.get(runId).queue[0].text, new RegExp(`^\\[task ${r.detached.id} orphaned after \\d+ s: `), "a stop sent and not confirmed is orphaned (confirmedVerdict)");
});

// --- two tasks on one tab share its armed domain ---

test("two detached execs on one tab: the first one ending leaves the domain armed for the second, whose cancel still terminates", T, async () => {
    const { runId, tabId } = fresh();
    const a = leased({ runId, tabId }), b = leased({ runId, tabId });
    const [ra, rb] = await Promise.all([a.p, b.p]);
    a.settle({ result: "first" });
    await wait(20);
    dbg.pauseIn = `wml-exec-${b.ctl().tag}`;
    assert.equal(await taskAction(runId, { op: "cancel", id: rb.detached.id }), `task ${rb.detached.id}: ${execCancelText("terminated")}`, "the first task's disarm counted its user, not the tab's");
    assert.ok(ra.detached.id !== rb.detached.id);
});

test("two cancels at once on one tab run one at a time: each pause is taken by its own cancel, and both terminate", T, async () => {
    const { runId, tabId } = fresh();
    const a = leased({ runId, tabId }), b = leased({ runId, tabId });
    const [ra, rb] = await Promise.all([a.p, b.p]);
    dbg.pauseQueue = [`wml-exec-${a.ctl().tag}`, `wml-exec-${b.ctl().tag}`];
    const [ca, cb] = await Promise.all([taskAction(runId, { op: "cancel", id: ra.detached.id }), taskAction(runId, { op: "cancel", id: rb.detached.id })]);
    assert.equal(ca, `task ${ra.detached.id}: ${execCancelText("terminated")}`);
    assert.equal(cb, `task ${rb.detached.id}: ${execCancelText("terminated")}`, "the cancels were serialised on the tab's lock");
});

test("an idle cancel with another task on the tab enables the domain again, so the other's cancel still pauses and terminates", T, async () => {
    const { runId, tabId } = fresh();
    const a = leased({ runId, tabId }), b = leased({ runId, tabId });
    const [ra, rb] = await Promise.all([a.p, b.p]);
    sent.length = 0;
    assert.equal(await taskAction(runId, { op: "cancel", id: ra.detached.id }), `task ${ra.detached.id}: ${execCancelText("idle")}`);
    const m = methods();
    assert.ok(m.lastIndexOf("Debugger.enable") > m.indexOf("Debugger.disable"), `the pending pause was taken back and the domain enabled again: ${m.join(", ")}`);
    dbg.pauseQueue = [`wml-exec-${b.ctl().tag}`];
    assert.equal(await taskAction(runId, { op: "cancel", id: rb.detached.id }), `task ${rb.detached.id}: ${execCancelText("terminated")}`);
});

test("a real result that arrives while the cancel verifies wins over the verdict", T, async () => {
    const { runId, tabId } = fresh();
    const x = leased({ runId, tabId });
    dbg.pauseIn = `wml-exec-${x.ctl().tag}`;
    const r = await x.p;
    dbg.onTerminate = () => x.settle({ result: "the real value" });   // the script returned as the terminate went out
    await taskAction(runId, { op: "cancel", id: r.detached.id });
    await wait(20);
    assert.match(runInboxes.get(runId).queue[0].text, /done after \d+ s: the real value\]$/);
});

test("an error that arrives while the cancel runs is the terminate's: the verdict stands", T, async () => {
    const { runId, tabId } = fresh();
    const x = leased({ runId, tabId });
    dbg.pauseIn = `wml-exec-${x.ctl().tag}`;
    const r = await x.p;
    dbg.onTerminate = () => x.settle({ result: "Error: The exec stopped before it finished" });
    await taskAction(runId, { op: "cancel", id: r.detached.id });
    await wait(20);
    assert.match(runInboxes.get(runId).queue[0].text, /cancelled after \d+ s: It was stopped/);
});

// --- the turn's end and a page change ---

test("the turn's end cancels a running exec task and parks what the cancel did for the next turn; it starts no turn", T, async () => {
    const { runId, tabId } = fresh();
    const x = leased({ runId, tabId, canDebug: false });
    const r = await x.p;
    runInboxes.delete(runId);
    closeTurnTasks(runId);
    await endTurnTasks(runId);
    assert.equal(turnTasksRunning(runId), false);
    x.settle({ result: "too late" });
    await wait(20);
    runInboxes.set(runId, { tabId, queue: [] });
    openTasks(runId, () => {});
    const q = runInboxes.get(runId).queue;
    assert.equal(q.length, 1, "parked once, and the late result dropped");
    assert.match(q[0].text, new RegExp(`^\\[task ${r.detached.id} orphaned after \\d+ s: it was still running when your turn ended: It is no longer awaited`));
});

test("the turn's end starts no turn even with a turn host, a worker-built run and its tab there", T, async () => {
    const { runId, tabId } = fresh();
    const starts = [];
    const tabsGet = globalThis.chrome.tabs.get;
    globalThis.chrome.tabs.get = async (id) => ({ id, url: "https://site.example/page" });
    bgRuns.set(runId, { p: { runId, builtBy: "worker" }, tabId, messages: [] });
    setTaskTurnHost({ start: async (id, task) => { starts.push({ id, task }); return true; }, say: () => {} });
    try {
        const x = leased({ runId, tabId, canDebug: false });
        const r = await x.p;
        runInboxes.delete(runId);
        closeTurnTasks(runId);
        await endTurnTasks(runId);
        await wait(50);
        assert.deepEqual(starts, [], "the turn's end parked the cancel and started nothing");
        // Positive control: the same world's host does start a turn for a task that finishes on its own.
        const id = detachTask(runId, { tool: "ml.sh", startedMs: Date.now(), leaseMs: 1, expectMs: null, exec: { cancel: async () => ({ confirmed: true, text: "" }), tail: () => null, tailAbsent: "", settled: Promise.resolve({ status: "done", text: "built", result: null }) } });
        await wait(50);
        assert.deepEqual(starts.map((s) => s.task), [id], `the host was wired: ${JSON.stringify(starts)} (exec task ${r.detached.id})`);
    } finally { setTaskTurnHost(null); bgRuns.delete(runId); globalThis.chrome.tabs.get = tabsGet; }
});

test("a page change and the turn's end at once cancel a task once: the first claims it", T, async () => {
    const { runId } = fresh();
    let cancels = 0;
    const id = detachTask(runId, { tool: "exec", startedMs: Date.now(), leaseMs: 1, expectMs: null, exec: { pageBound: true, turnBound: true, tail: () => "", tailAbsent: "", settled: new Promise(() => {}),
        cancel: async () => { cancels++; await wait(30); return { confirmed: true, text: "stopped." }; } } });
    await Promise.all([cancelPageTasks(runId), cancelPageTasks(runId), endTurnTasks(runId)]);
    assert.equal(cancels, 1, "one cancel for one task");
    const q = runInboxes.get(runId).queue;
    assert.equal(q.length, 1);
    assert.equal(q[0].text, `[task ${id} cancelled: it ran in the page this run left]`);
});

test("the turn's end owns the cancel it starts: an executor that ends itself before its cancel returns still parks the turn-end line, never its own end", T, async () => {
    const { runId } = fresh();
    const { detachTask } = await import("../src/sw/sw-tasks.ts");
    let end;
    const settled = new Promise((r) => { end = r; });
    const id = detachTask(runId, { tool: "exec", startedMs: Date.now(), leaseMs: 1, expectMs: null, exec: { pageBound: true, turnBound: true, tail: () => "", tailAbsent: "", settled,
        cancel: async () => { end({ status: "cancelled", text: "the executor's own end", result: null }); await wait(60); return { confirmed: true, text: "stopped." }; } } });
    runInboxes.delete(runId);
    await endTurnTasks(runId);
    runInboxes.set(runId, { tabId: 1, queue: [] });
    openTasks(runId, () => {});
    const q = runInboxes.get(runId).queue;
    assert.equal(q.length, 1);
    assert.match(q[0].text, new RegExp(`^\\[task ${id} cancelled after \\d+ s: it was still running when your turn ended: stopped\\.\\]$`));
});

test("a page change owns the cancel it starts: an executor that ends itself before its cancel returns still parks the page's line, never its own end", T, async () => {
    const { runId } = fresh();
    let end;
    const settled = new Promise((r) => { end = r; });
    const id = detachTask(runId, { tool: "exec", startedMs: Date.now(), leaseMs: 1, expectMs: null, exec: { pageBound: true, turnBound: true, tail: () => "", tailAbsent: "", settled,
        cancel: async () => { end({ status: "cancelled", text: "the executor's own end", result: null }); await wait(60); return { confirmed: true, text: "stopped." }; } } });
    await cancelPageTasks(runId);
    await wait(20);
    const q = runInboxes.get(runId).queue;
    assert.equal(q.length, 1);
    assert.equal(q[0].text, `[task ${id} cancelled: it ran in the page this run left]`);
});

test("a turn's end leaves a runtime-bound task alone", T, async () => {
    const { runId } = fresh();
    const { detachTask } = await import("../src/sw/sw-tasks.ts");
    let cancelled = false;
    detachTask(runId, { tool: "python_exec", startedMs: Date.now(), leaseMs: 1, expectMs: null, exec: { pageBound: false, cancel: async () => { cancelled = true; return { confirmed: true, text: "" }; }, tail: () => "", tailAbsent: "", settled: new Promise(() => {}) } });
    await endTurnTasks(runId);
    assert.equal(cancelled, false);
});

test("a page change cancels a detached exec with the page's line, and its late result is dropped", T, async () => {
    const { runId, tabId } = fresh();
    const x = leased({ runId, tabId, canDebug: false });
    const r = await x.p;
    await cancelPageTasks(runId);
    x.settle({ result: "from the old page" });
    await wait(20);
    const q = runInboxes.get(runId).queue;
    assert.equal(q.length, 1);
    assert.equal(q[0].text, `[task ${r.detached.id} orphaned: it ran in the page this run left, and its cancel was not confirmed]`);
});

// --- the tail ---

test("ExecTail keeps the last EXEC_TAIL_BYTES characters and shows the last lines asked for", () => {
    const t = new ExecTail(10);
    t.push("aaaa\nbbbb\ncccc\n");
    assert.equal(t.lines(5, 100), "console (2 lines so far):\nbbbb\ncccc");
    assert.equal(new ExecTail().lines(3, 100), "console: nothing printed yet");
});

test.after(() => dropAllTaskMemory());
