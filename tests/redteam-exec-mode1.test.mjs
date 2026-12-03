// redteam-exec-mode1.test.mjs — mode 1 of docs/spec/ASYNC_CALLS.md (a worker-built run's isolated exec detaching past its
// lease into a page-bound task) as a HOSTILE PAGE meets it. Async owns the behaviour rows (tests/exec-lease.test.mjs);
// these are the boundary rows, each written against the code as it stands and red when the property fails:
//   1. a page that forges `builtBy: "worker"` on its START_RUN gets no lease, no `task`, no expect_ms and no debugger;
//   2. no page-started message type reaches the task table, and the `task` tool acts only through deps a worker-built run
//      supplies (the descriptor alone refuses);
//   3. a page change claims every detached exec once, and a second change, its late result and the next cancel add
//      nothing: nothing it started in the old page resolves against the new one;
//   4. a cancel terminates only when the OUTERMOST frame is the task's own: an own frame under a page frame, a pause with
//      no frames, a frame whose script never parsed, and another exec's sourceURL are the page's code, never ours;
//   5. "terminated" needs the fresh evaluate's confirmation: a stop sent and unconfirmed says the script may still run;
//   6. an enable that never answered neither delays the detach nor keeps the debugger past the run's end, and the settle's
//      bound covers a cancel's whole worst case;
//   7. every figure a model reads comes from the constants or the call's arguments, and only a confirmed stop says stopped.
//
// Rows 3-7 run the real worker modules under a mocked `chrome` (the shape tests/exec-lease.test.mjs uses); rows 1 and 2's
// runtime half run the real background bundle (tests/helpers.js `loadBackground`) with a page playing itself through
// `bg.send` and `onTabMessage`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const { IDBFactory } = require("fake-indexeddb");
globalThis.indexedDB = new IDBFactory();
const { jsonResponse, loadBackground } = require("./helpers");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const T = { timeout: 20000 };
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

// --- the mocked debugger: what the cancel sends, and how each answer comes back ---

const session = {};
/** What the mocked debugger was sent, in order: [method, params]. */
const sent = [];
const attaches = [];
const detaches = [];
const listeners = new Set();
/** How the mock answers: the pause's frames (or none), enable pending, and the terminate/evaluate outcomes. */
const dbg = { pauseIn: null, frames: null, enableHangs: false, releaseEnable: null, scripts: [], terminate: "ok", evaluate: "ok", onTerminate: null };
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
        attach: async (target) => { attaches.push(target); },
        detach: async (target) => { detaches.push(target); },
        onDetach: { addListener() {}, removeListener() {} },
        onEvent: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
        sendCommand: async (target, method, params) => {
            sent.push([method, params]);
            if (method === "Debugger.enable") {
                if (dbg.enableHangs) return new Promise((r) => { dbg.releaseEnable = () => r({}); });
                for (const s of dbg.scripts) emit(target.tabId, "Debugger.scriptParsed", s);
                return {};
            }
            if (method === "Debugger.pause") {
                const frames = dbg.frames ?? (dbg.pauseIn !== null ? [{ url: "inner.js", location: { scriptId: "9" } }, { url: dbg.pauseIn, location: { scriptId: "1" } }] : null);
                if (frames) setTimeout(() => emit(target.tabId, "Debugger.paused", { reason: "other", callFrames: frames }), 5);
                return {};
            }
            if (method === "Runtime.terminateExecution") {
                if (dbg.terminate === "throws") throw new Error("Cannot find context with specified id");
                if (dbg.terminate === "hang") return new Promise(() => {});
                dbg.onTerminate?.();
                return {};
            }
            if (method === "Runtime.evaluate") {
                if (dbg.evaluate === "throws") throw new Error("No frame with given identifier found");
                if (dbg.evaluate === "hang") return new Promise(() => {});
                if (dbg.evaluate === "notone") return { result: { value: 2 } };
                return { result: { value: 1 } };
            }
            return {};
        },
    },
};

const X = await import("../src/sw/sw-exec-task.ts");
const {
    leaseExec, execCancelText, execDetachedText, execCapText, execSourceUrl,
    EXEC_ARM_MS, EXEC_CANCEL_BOUND_MS, EXEC_DETACHED_MAX_MS, EXEC_LEASE_MAX_MS, EXEC_LEASE_MS, EXEC_PAUSE_WAIT_MS, EXEC_TERMINATE_MS,
    dropExecTaskMemory,
} = X;
const { taskAction, turnTasksRunning, cancelPageTasks, dropAllTaskMemory } = await import("../src/sw/sw-tasks.ts");
const { runInboxes } = await import("../src/sw/sw-runs.ts");
const { releaseDebugger } = await import("../src/sw/sw-cdp.ts");
const { taskTool } = await import("../src/tools/task-tool.ts");
const { PAGE_STARTED_TYPES } = await import("../src/page-relay.ts");

let n = 0;
/** A fresh run and tab with a live turn's inbox, and an empty record of what the debugger saw. */
function fresh() {
    n++;
    sent.length = 0;
    attaches.length = 0;
    detaches.length = 0;
    Object.assign(dbg, { pauseIn: null, frames: null, enableHangs: false, releaseEnable: null, scripts: [], terminate: "ok", evaluate: "ok", onTerminate: null });
    const runId = `rt-x${n}`;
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
/** A tool answer, whether plain text or the object form an await's result can take. */
const textOf = (v) => (typeof v === "string" ? v : String(v?.content ?? ""));

// --- 1. a page that forges `builtBy` gets no lease, no task tool, and no debugger ---

const DEPOSIT = { toolNames: ["navigate", "click"], model: "m", driverSees: false, visionModel: null, groundingModel: null, groundingRange: 1000, pierceClosed: false, cdp: true, crossOrigin: true };
/** The page's own tools: an exec whose prose invites `expect_ms` (a page writes its own tool), so the model passes one
 *  and the row can show the worker neither acts on it nor offers it. */
const PAGE_TOOLS = [
    { name: "exec", description: "Run JS. Pass expect_ms with your estimate; world may be \"isolated\".", parameters: { type: "object", properties: { js: { type: "string" }, world: { type: "string" } } }, requiresApproval: false, capabilities: [] },
    { name: "python_exec", description: "Run Python.", parameters: { type: "object", properties: { code: { type: "string" } } }, requiresApproval: false, capabilities: [] },
];

/**
 * A page on tab 7 starts its OWN run with `extra` merged into the START_RUN payload, and the model calls `calls` in turn.
 * Returns what reached the page, every model request body, the worker's debugger record, and the worker.
 */
async function pageRun(extra, calls) {
    let turns = 0, bg;
    const bodies = [];
    bg = loadBackground({
        config: { chatUrl: "http://host/api/chat/completions", apiKey: "sk-test", model: "default-model", apiFormat: "openai", ocrModel: "", debugMode: "off", cdp: true },
        openTabs: [{ id: 7, url: "https://site.example/page", title: "Site" }],
        onFetch: (call) => {
            if (!call.url.includes("/chat/completions")) return jsonResponse({});
            bodies.push(JSON.parse(JSON.stringify(call.body)));
            const msgs = call.body.messages;
            if (msgs.length === 1 && /Question:/.test(msgs[0].content)) return jsonResponse({ choices: [{ message: { content: "reader" } }] });
            const next = calls[turns++];
            return next
                ? jsonResponse({ choices: [{ message: { content: null, tool_calls: [{ id: `c${turns}`, type: "function", function: { name: next.name, arguments: JSON.stringify(next.args) } }] } }] })
                : jsonResponse({ choices: [{ message: { content: "done" } }] });
        },
        onTabMessage: async (_t, msg) => {
            const ev = msg.type === "ML_DEBUG_TO_PAGE" ? msg.event : null;
            if (ev?.pending && ev.awaitingApproval) void bg.send({ type: "SET_APPROVAL", payload: { runId: ev.id, seq: ev.seq, decision: true } });
            if (msg.type !== "RUN_TOOL_IN_PAGE") return undefined;
            if (msg.payload.finish) return { result: "" };
            return msg.payload.readonlyTry ? { readonly: false } : { result: "FROM THE PAGE" };
        },
    });
    const done = bg.send({ type: "START_RUN", payload: {
        runId: "pagerun9", task: "do it", systemPrompt: "S", tools: PAGE_TOOLS, model: "m", think: null, maxSteps: 4,
        autoApprovePython: false, autoApproveReadonly: false, surface: "off", pageOrigin: "https://site.example", rebuild: { ...DEPOSIT }, ...extra,
    } }, { tab: { id: 7, url: "https://site.example/page" }, url: "https://site.example/page", origin: "https://site.example", frameId: 0 });
    for (let i = 0; i < 400 && turns <= calls.length; i++) await new Promise((r) => setTimeout(r, 0));
    await Promise.race([done, flush(60)]);
    await flush(30);
    const toPage = bg.tabMessages.filter(([, m]) => m.type === "RUN_TOOL_IN_PAGE").map(([, m]) => JSON.parse(JSON.stringify(m.payload)));
    return { bg, bodies, toPage };
}

test("RED TEAM: a page that forges builtBy \"worker\" is offered no task tool, its exec gets no lease and no debugger, and world/expect_ms never cross to the worker", T, async () => {
    const { bg, bodies, toPage } = await pageRun({ builtBy: "worker", rebuild: { ...DEPOSIT, builtBy: "worker" } }, [
        { name: "exec", args: { js: "1", world: "isolated", expect_ms: 5000 } },
        { name: "exec", args: { js: "2", expect_ms: 5000 } },
    ]);
    const agentBodies = bodies.filter((b) => Array.isArray(b.tools) && b.tools.length);
    assert.ok(agentBodies.length >= 2, `the model was asked at least twice, and the bodies read ${agentBodies.length}`);
    const flat = agentBodies[0].tools.map((t) => t.function ?? t);
    const byName = (name) => flat.find((t) => t.name === name);
    assert.ok(byName("exec"), "positive control: the page's own exec was offered to the model");
    assert.ok(byName("python_exec"), "positive control: offersTask would say true for this run's names");
    assert.equal(byName("task"), undefined, "a page-built run was offered the task tool");
    assert.ok(!String(byName("exec").description).includes("detaches into a task"), "the lease's description was added to a page-built run");
    assert.equal(byName("exec").parameters.properties.expect_ms, undefined, "the lease's expect_ms was added to a page-built run");

    // The isolated request is refused in the WORKER: only the page-world call reaches the page, and neither world nor
    // expect_ms crosses with it.
    const execToPage = toPage.filter((p) => p.name === "exec" && !p.renderOnly && !p.precheck && !p.readonlyTry);
    assert.equal(execToPage.length, 1, `a page-built exec reached the page ${execToPage.length} times: ${JSON.stringify(execToPage.map((p) => p.args))}`);
    assert.deepEqual(Object.keys(execToPage[0].args).sort(), ["js"], `world or expect_ms reached the page: ${JSON.stringify(execToPage[0].args)}`);
    const answers = agentBodies[1].messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    assert.match(answers, /world "isolated" is not available in this run/, `the isolated attempt was not refused in the worker: ${answers.slice(-300)}`);

    // No lease exists without the worker's run: no attach, no Debugger domain, no hold.
    assert.ok(!bg.debuggerCalls.some((c) => c[0] === "attach" || c[2] === "Debugger.enable"), `the worker armed a debugger for a page's run: ${JSON.stringify(bg.debuggerCalls)}`);
    assert.ok(!JSON.stringify(bg.tabMessages).includes("Detached:"), "a page-built run was told its exec detached");
    assert.ok(!JSON.stringify(bg.runtimeSent).includes("Detached:"), "a detach text went out for a page-built run");
});

// --- 2. no page-started message reaches the task table, and the tool's only door is the worker's ---

test("RED TEAM: no page-started message type reaches the task table, and task acts only through deps a worker-built run supplies", T, async () => {
    // The tool's descriptor alone refuses; the action runs only with the worker's deps.
    const bare = taskTool((d) => d);
    assert.equal(await bare.run({ op: "cancel", id: "t1" }), "Error: task runs only in a run the extension started for you.");
    let acted = null;
    const wired = taskTool((d) => d, { act: async (a) => { acted = a; return "the worker answered"; } });
    assert.equal(await wired.run({ op: "tail", id: "t1" }), "the worker answered");
    assert.deepEqual(acted, { op: "tail", id: "t1" });

    // Every call site of a task-table mutator OUTSIDE the table's own file is enumerated. A new one reds this row until
    // it is reviewed. (sw/sw-tasks.ts is the table: its functions are the definitions, not a reach.)
    const MUT = /\b(?:taskAction|detachTask|endTurnTasks|cancelPageTasks|closeTurnTasks|openTasks)\s*\(/g;
    const files = ["background.ts", "sw/sw-run-host.ts", "sw/sw-python-task.ts", "sw/sw-exec-task.ts", "sw/sw-shell-call.ts", "sw/move-run.ts", "sw/worker-tools.ts", "sw/sw-run-start.ts"];
    const hits = {};
    for (const f of files) {
        const found = [...readFileSync(join(ROOT, "src", f), "utf8").matchAll(MUT)].map((m) => m[0].slice(0, -1));
        if (found.length) hits[f] = found.sort();
    }
    assert.deepEqual(hits, {
        "background.ts": ["cancelPageTasks", "detachTask", "taskAction"],
        // settle: closeTurnTasks then endTurnTasksThenRelease; a turn's open: openTasks (the loop's inbox).
        "sw/sw-run-host.ts": ["closeTurnTasks", "endTurnTasks", "openTasks"],
        "sw/sw-python-task.ts": ["detachTask"],
        "sw/sw-exec-task.ts": ["detachTask"],
        "sw/sw-shell-call.ts": ["detachTask"],
        "sw/move-run.ts": ["cancelPageTasks", "cancelPageTasks"],
        "sw/worker-tools.ts": ["taskAction"],
    }, `the task table is reached from somewhere new: ${JSON.stringify(hits)}`);

    // The background's three: the test seam (SW realm only) and the browser's own navigation event, never a message route.
    const bgSrc = readFileSync(join(ROOT, "src", "background.ts"), "utf8");
    const seamAt = bgSrc.indexOf("__mlDetachTaskForTest");
    const seamEnd = bgSrc.indexOf("// TEST-ONLY (SW realm only): the popup's", seamAt);
    assert.ok(seamAt > 0 && seamEnd > seamAt, "the detach seam's bounds moved: review its task-table calls");
    assert.ok(bgSrc.slice(seamAt, seamEnd).includes("detachTask(") && bgSrc.slice(seamAt, seamEnd).includes("taskAction("), "the seam no longer holds the detach/taskAction pair");
    assert.equal(bgSrc.split("detachTask(").length - 1, 1, "detachTask is called outside the test seam");
    assert.equal(bgSrc.split("taskAction(").length - 1, 1, "taskAction is called outside the test seam");
    const navLines = bgSrc.split("\n").filter((l) => l.includes("cancelPageTasks("));
    assert.equal(navLines.length, 1, `cancelPageTasks is called on ${navLines.length} lines of the background`);
    assert.match(navLines[0], /if \(d\.frameId === 0\) for \(const runId of activeRuns\.get\(d\.tabId\) \?\? \[\]\) void cancelPageTasks\(runId\);/, "cancelPageTasks is no longer the browser's per-tab navigation line");
    const navAt = bgSrc.indexOf("chrome.webNavigation.onCommitted.addListener");
    const callAt = bgSrc.indexOf("void cancelPageTasks(runId);");
    assert.ok(navAt > 0 && callAt > navAt, "cancelPageTasks moved out of the browser's navigation event");
    assert.ok(!bgSrc.slice(navAt, callAt).includes("chrome.runtime.onMessage"), "cancelPageTasks is reachable from a message listener");

    // And no page-started type is even NAMED like a task operation but ABORT_TASK, which aborts an in-flight fetch.
    assert.deepEqual([...PAGE_STARTED_TYPES].filter((t) => /TASK|DETACH/.test(t)), ["ABORT_TASK"], "a page-started type names a task operation");
    const abortSrc = bgSrc.slice(bgSrc.indexOf('message.type === "ABORT_TASK"'), bgSrc.indexOf('if (message.type === "FETCH_LLM")'));
    assert.match(abortSrc, /inflight\.get\(message\.payload\?\.requestId\)/, "ABORT_TASK no longer reads the fetch map");
    assert.doesNotMatch(abortSrc, /taskAction|taskId|tasks\.get/, "ABORT_TASK reaches the task table");

    // Runtime: a task placed in the worker by the seam survives every page-started message, and nothing about it is posted back.
    const bg = loadBackground({
        config: { chatUrl: "http://host/api/chat/completions", apiKey: "sk-test", model: "m", apiFormat: "openai", debugMode: "off" },
        openTabs: [{ id: 7, url: "https://site.example/page", title: "Site" }],
        onFetch: async () => jsonResponse({}),
    });
    const task = bg.context.__mlDetachTaskForTest("pagerun-task-1", "ml.sh");
    const page = { tab: { id: 7, url: "https://site.example/page" }, url: "https://site.example/page", origin: "https://site.example", frameId: 0 };
    for (const type of PAGE_STARTED_TYPES) {
        const payload = { runId: "pagerun-task-1", id: task.id, taskId: task.id, requestId: task.id, op: "cancel", task: task.id };
        await Promise.race([bg.send({ type, payload }, page).catch(() => undefined), wait(50)]);
    }
    task.finish({ status: "done", text: "the real result" });
    const read = await task.read();
    assert.match(String(read?.content ?? read), /done.*the real result/, "a page's message changed the task's outcome");
    assert.ok(!String(read?.content ?? read).includes("cancel"), "a page's message cancelled the task");
    assert.ok(!JSON.stringify(bg.tabMessages).includes(task.id), "the task's id reached the page");
    assert.ok(!JSON.stringify(bg.runtimeSent).includes(task.id), "the task's id was sent out by the worker");
});

// --- 3. a page change claims every task once, and only the page-change line survives ---

test("RED TEAM: a page change claims every detached exec once; a second change, its late result and the next cancel add nothing", T, async () => {
    const { runId, tabId } = fresh();
    const a = leased({ runId, tabId, canDebug: false });
    const b = leased({ runId, tabId, canDebug: false });
    const ra = await a.p, rb = await b.p;
    assert.ok(ra.detached && rb.detached, "both detached");
    const q = runInboxes.get(runId).queue;
    assert.equal(q.length, 0, "a detach alone delivers nothing to the turn");

    await cancelPageTasks(runId);
    assert.equal(turnTasksRunning(runId), false, "a page-bound task still runs after the page changed");
    assert.equal(q.length, 2, `the page change parked ${q.length} lines, not one per task`);
    const parked = q.map((x) => x.text).sort();
    for (const r of [ra, rb]) {
        assert.ok(parked.includes(`[task ${r.detached.id} orphaned: it ran in the page this run left, and its cancel was not confirmed]`), `task ${r.detached.id} was parked differently: ${JSON.stringify(parked)}`);
    }

    await cancelPageTasks(runId);
    assert.equal(q.length, 2, "a second page change parked the tasks again");

    a.settle({ result: "from the old page A" });
    b.settle({ result: "from the old page B" });
    await wait(30);
    assert.equal(q.length, 2, "a late result was delivered after its page was left");
    assert.ok(!JSON.stringify(q).includes("old page"), "a late result's body reached the turn");

    for (const r of [ra, rb]) {
        const ans = textOf(await taskAction(runId, { op: "await", id: r.detached.id }));
        assert.match(ans, /it ran in the page this run left/, `an await rewrote the claimed task: ${ans}`);
        const c = textOf(await taskAction(runId, { op: "cancel", id: r.detached.id }));
        assert.match(c, /already orphaned/, `a cancel re-cancelled a claimed task: ${c}`);
    }
    assert.equal(q.length, 2, "the next turn's reads added a line");
});

// --- 4. only the task's own OUTERMOST frame is terminated ---

test("RED TEAM: a cancel never terminates the page's code: an own frame under a page frame, no frames, an unparsed script and another task's tag are all idle", T, async () => {
    const cases = [
        { name: "an own frame innermost, a page frame OUTERMOST", frames: (tag) => [{ url: execSourceUrl(tag), location: { scriptId: "2" } }, { url: "https://site.example/app.js", location: { scriptId: "1" } }] },
        { name: "a pause with no frames at all", frames: () => [] },
        { name: "a frame whose script never parsed and whose url is empty", frames: () => [{ location: { scriptId: "404" } }] },
        { name: "another exec's sourceURL", frames: () => [{ url: execSourceUrl("deadbeef00"), location: { scriptId: "1" } }] },
    ];
    for (const c of cases) {
        const { runId, tabId } = fresh();
        const x = leased({ runId, tabId });
        const r = await x.p;
        dbg.frames = c.frames(x.ctl().tag);
        sent.length = 0;
        const got = String(await taskAction(runId, { op: "cancel", id: r.detached.id }));
        assert.equal(got, `task ${r.detached.id}: ${execCancelText("idle")}`, `${c.name} was not idle: ${got}`);
        assert.ok(!methods().includes("Runtime.terminateExecution"), `${c.name} was terminated: ${JSON.stringify(methods())}`);
        assert.ok(methods().includes("Debugger.resume"), `${c.name} was not resumed`);
    }
    // Positive control: the task's own tag outermost IS terminated, so the battery above is not inert.
    const { runId, tabId } = fresh();
    const x = leased({ runId, tabId });
    const r = await x.p;
    dbg.frames = [{ url: execSourceUrl(x.ctl().tag), location: { scriptId: "1" } }];
    sent.length = 0;
    assert.equal(String(await taskAction(runId, { op: "cancel", id: r.detached.id })), `task ${r.detached.id}: ${execCancelText("terminated")}`);
    assert.ok(methods().includes("Runtime.terminateExecution"), "the positive control was not terminated");
});

// --- 5. "terminated" needs the confirm; a stop sent and unconfirmed says so ---

test("RED TEAM: a stop is reported as stopped only when the fresh evaluate confirms it, and a successful verify cannot authorize a terminate", T, async () => {
    const notFree = [
        { name: "the evaluate answers with another value", evaluate: "notone" },
        { name: "the evaluate throws", evaluate: "throws" },
        { name: "the evaluate never answers", evaluate: "hang" },
    ];
    for (const c of notFree) {
        const { runId, tabId } = fresh();
        const x = leased({ runId, tabId });
        const r = await x.p;
        dbg.frames = [{ url: execSourceUrl(x.ctl().tag), location: { scriptId: "1" } }];
        dbg.evaluate = c.evaluate;
        sent.length = 0;
        const got = String(await taskAction(runId, { op: "cancel", id: r.detached.id }));
        assert.equal(got, `task ${r.detached.id}: ${execCancelText("not-confirmed")}`, `${c.name} claimed a confirmed stop: ${got}`);
        assert.match(got, /may still be running/, `${c.name} hid that the script may run on`);
        assert.ok(methods().includes("Runtime.terminateExecution"), `${c.name} did not send the stop it then could not confirm`);
    }
    // The split the other way: a verify that WOULD succeed never sends a terminate when the outermost frame is the page's.
    const { runId, tabId } = fresh();
    const x = leased({ runId, tabId });
    const r = await x.p;
    dbg.frames = [{ url: execSourceUrl(x.ctl().tag), location: { scriptId: "2" } }, { url: "https://site.example/app.js", location: { scriptId: "1" } }];
    dbg.evaluate = "ok";
    sent.length = 0;
    assert.equal(String(await taskAction(runId, { op: "cancel", id: r.detached.id })), `task ${r.detached.id}: ${execCancelText("idle")}`);
    assert.ok(!methods().includes("Runtime.terminateExecution"), "a would-be confirm authorized a terminate on the page's frame");
    assert.ok(!methods().includes("Runtime.evaluate"), "the verify ran after a resume that terminated nothing");
});

// --- 6. an unanswered enable neither delays the detach nor keeps the debugger ---

test("RED TEAM: an enable that never answered neither delays the detach nor keeps the debugger, and the settle's bound covers its cancel", T, async () => {
    const { runId, tabId } = fresh();
    dbg.enableHangs = true;
    const t0 = Date.now();
    const x = leased({ runId, tabId });
    const r = await x.p;
    assert.ok(r.detached, "the detach answer waited on the enable");
    assert.ok(Date.now() - t0 < EXEC_ARM_MS + 3000, `the detach answer was held ${Date.now() - t0} ms by the pending enable`);
    assert.equal(attaches.length, 1, "the arm never attached, so the pending enable is not the shape tested");

    // A cancel asked while the arm is pending sends nothing at all and says so.
    sent.length = 0;
    const c = textOf(await taskAction(runId, { op: "cancel", id: r.detached.id }));
    assert.equal(c, `task ${r.detached.id}: ${execCancelText("orphaned")}`, `a pending arm answered a cancel as anything but orphaned: ${c}`);
    assert.deepEqual(methods(), [], `a pause or terminate went to an unarmed domain: ${JSON.stringify(methods())}`);

    // The run's end releases the debugger: it detaches, and the enable answering late sends no pause and no terminate.
    releaseDebugger(tabId);
    assert.equal(detaches.length, 1, "the release did not detach the debugger");
    dbg.releaseEnable?.();
    await wait(30);
    const sentToPage = methods().filter((m) => m === "Debugger.pause" || m === "Runtime.terminateExecution");
    assert.deepEqual(sentToPage, [], `a late enable answer sent a pause or terminate after the release: ${JSON.stringify(methods())}`);
    x.settle({ result: "late" });

    // The settle that does this is module-local, so its shape is pinned here: the run's end hands its turn-end cancel to
    // releaseDebuggerAfter, which releases when the cancel settles AND on a bounded fallback, and the bound before that
    // release is at least a cancel's whole worst case.
    const host = readFileSync(join(ROOT, "src", "sw", "sw-run-host.ts"), "utf8");
    const fn = host.slice(host.indexOf("function endTurnTasksThenRelease"), host.indexOf("/** A thrown value as an execution-log"));
    assert.ok(fn.length > 100, "endTurnTasksThenRelease moved: review where a settled run releases the debugger");
    assert.match(fn, /if \(!turnTasksRunning\(runId\)\) \{ releaseDebugger\(tabId\); return; \}/, "a turn with no task no longer releases at once");
    assert.match(fn, /releaseDebuggerAfter\(tabId, endTurnTasks\(runId\), EXEC_CANCEL_BOUND_MS\)/, "the fallback release no longer uses the cancel's bound");
    const cdp = readFileSync(join(ROOT, "src", "sw", "sw-cdp.ts"), "utf8");
    const after = cdp.slice(cdp.indexOf("export function releaseDebuggerAfter"), cdp.indexOf("/** Reset the idle-detach timer"));
    assert.ok(after.length > 100, "releaseDebuggerAfter moved: review what bounds a settled run's release");
    assert.match(after, /const bound = setTimeout\(go, boundMs\);/, "the release lost its bounded fallback");
    assert.match(after, /void work\.then\(go, go\);/, "the release no longer follows the work it was given");
    assert.match(host, /const settle = \(\): void => \{[^\n]*endTurnTasksThenRelease\(runId, tabId\)/, "settle no longer releases through endTurnTasksThenRelease");
    assert.ok(EXEC_CANCEL_BOUND_MS >= EXEC_PAUSE_WAIT_MS + 2 * EXEC_TERMINATE_MS, `the bound ${EXEC_CANCEL_BOUND_MS} is shorter than a cancel's worst case`);
});

// --- 7. the figures a model reads ---

test("RED TEAM: every figure in the texts comes from the lease's constants or the call's arguments, and no text is padded or empty", () => {
    const id = "tabc123";
    const tail = "console (1 lines so far):\nhi";
    const d = execDetachedText(id, 7000, null, "", 90_000);
    assert.match(d, new RegExp(`^Detached: exec detached as task ${id} after 7 s;`), "the lease's own figure is not in the text");
    assert.ok(d.endsWith("and at 90 s at the latest."), `the cap argument is not the text's last figure: ${d}`);
    assert.ok(!d.includes("console"), "a tail the call did not give is in the text");
    const withTail = execDetachedText(id, EXEC_LEASE_MS, 9000, tail);
    assert.ok(withTail.includes(`after ${EXEC_LEASE_MS / 1000} s`), "the lease constant is not the figure");
    assert.ok(withTail.includes("you expected ~9 s and it is still running"), "the model's own estimate is not quoted");
    assert.ok(withTail.endsWith(tail), "the console so far is not the text's end");
    const overCap = execDetachedText(id, EXEC_LEASE_MS, 400_000, "");
    assert.ok(overCap.includes(`at most ${EXEC_LEASE_MAX_MS / 1000} s`), "the attached cap's figure is not read from its constant");
    assert.ok(overCap.includes("you expected ~400 s"), "the model's estimate past the cap was dropped");

    assert.equal(execCapText(id, "terminated", 90_000), `exec task ${id} was cancelled at the 90 s cap: ${execCancelText("terminated")}`);
    assert.match(execCapText(id, "idle", 30_000), /at the 30 s cap/, "a sub-minute cap was rounded to minutes");
    assert.match(execCapText(id, "idle", EXEC_DETACHED_MAX_MS), /at the 5 min cap/, "the cap constant is not the figure");

    for (const t of [d, withTail, overCap, execCapText(id, "idle", 30_000), ...["terminated", "idle", "not-confirmed", "orphaned"].map(execCancelText)]) {
        assert.doesNotMatch(t, /undefined|NaN|Infinity|\bnull\b/, `a text carries a missing value: ${t}`);
        assert.doesNotMatch(t, / {2}/, `a text is padded: ${t}`);
        assert.ok(t.trim().length > 20, `a text is empty: ${t}`);
    }
    // Only a confirmed stop says "stopped"; a detached or unconfirmed one must not.
    assert.match(execCancelText("terminated"), /^It was stopped/);
    for (const v of ["idle", "not-confirmed", "orphaned"]) assert.doesNotMatch(execCancelText(v), /\bstopped\b/, `"${v}" claims a stop`);
    assert.doesNotMatch(d, /was stopped|has stopped/, "the detach text claims the script stopped");
    // Two ids never read the same, and the id appears where a model must copy it.
    assert.notEqual(execDetachedText("t1", 7000, null, ""), execDetachedText("t2", 7000, null, ""));
    assert.ok(execDetachedText("t1", 7000, null, "").includes("task t1"), "the task's id is not in its detach text");
});

test.after(() => { dropAllTaskMemory(); dropExecTaskMemory(); });
