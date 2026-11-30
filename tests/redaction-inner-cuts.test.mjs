// redaction-inner-cuts.test.mjs — pill slice 2 (SECRET_HANDLES.md, "Cuts made inside a tool"): a scrub INSIDE a tool (a
// detached cell's tail, `task` tail, a task's outcome, an `ml.sh` task's streams through JSON) records its cuts, they ride
// on the tool's result, and the loop's own scrub carries them into the step's `redactions` beside its own. Each cut must
// land on its own `[REDACTED:<NAME>]` in the text the model read; a forged marker draws none. Driven against the fake
// native host with the worker's modules imported directly (the harness of tests/sh-lease.test.mjs).

import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeNativeHost } from "./fake-native-host.mjs";

const T = { timeout: 20000 };
const VALUE = "REALSECRET-4b1d-77";
const NAME = "PLUG_PASSWORD";
const MARK = `[REDACTED:${NAME}]`;

const sync = { shellEnabled: true, shellRoots: ["/w/i0"], shellSandbox: true, shellPath: [], chatUrl: "http://host/api/chat/completions", apiKey: "sk-test-config-key" };
let native = null;
const sessionStore = {};
globalThis.chrome = {
    runtime: {
        id: "ext-id", lastError: undefined, onMessage: { addListener() {} }, getURL: (p) => p,
        connectNative: (name) => {
            const onMsg = [], onDisc = [];
            let closed = false;
            const end = { send: (m) => { if (!closed) setTimeout(() => { for (const f of onMsg) f(JSON.parse(JSON.stringify(m))); }, 0); }, close: () => { closed = true; } };
            const receive = native ? native(name, end) : null;
            return { name, postMessage: (m) => receive?.(JSON.parse(JSON.stringify(m))), disconnect: () => { closed = true; },
                onMessage: { addListener: (f) => onMsg.push(f) }, onDisconnect: { addListener: (f) => onDisc.push(f) } };
        },
    },
    storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        sync: { get: async (d) => ({ ...(d ?? {}), ...sync }), set: async () => {} },
        session: {
            get: async (k) => { const keys = typeof k === "string" ? [k] : Array.isArray(k) ? k : Object.keys(k ?? sessionStore); return Object.fromEntries(keys.filter((x) => x in sessionStore).map((x) => [x, sessionStore[x]])); },
            set: async (o) => { Object.assign(sessionStore, JSON.parse(JSON.stringify(o))); }, remove: async (k) => { for (const x of [k].flat()) delete sessionStore[x]; },
        },
        onChanged: { addListener() {} },
    },
};
const { _setRegistryForTest } = await import("../src/sw/sw-secret-registry.ts");
const { forModel, redactedNote } = await import("../src/sw/sw-scrub.ts");
const { carryCuts, cutsInJson, shiftCuts, scrubRegistry } = await import("../src/secret-registry.ts");
const { shRun, shRead, taskOutcomeOf, takeInnerCuts, takeShSpans } = await import("../src/sw/sw-shell-call.ts");
const { SH_HEAD_BYTES } = await import("../src/shell/sh-call.ts");
const { taskAction, endTasks, openTasks, hydrateTasks, dropAllTaskMemory } = await import("../src/sw/sw-tasks.ts");
const { runInboxes } = await import("../src/sw/sw-runs.ts");
const { TokenStore } = await import("../src/pointers/token-pipe.ts");
const { runAgentLoop } = await import("../src/agent/agent-loop.ts");
const { splitCuts } = await import("../src/sidebar/transcript/turn-scan.ts");

_setRegistryForTest([{ name: NAME, value: VALUE }]);

/** Every cut sits on its own marker in `text`. */
const onMarks = (text, cuts) => { for (const [at, name] of cuts) assert.ok(text.startsWith(`[REDACTED:${name}]`, at), `a cut at ${at} is not on its marker: ${JSON.stringify(text.slice(at, at + 30))}`); };
/** The names the view would draw as pills. */
const pills = (text, cuts) => splitCuts(text, cuts).filter((p) => "mark" in p).map((p) => p.mark);

let rootN = 0;
/** A host whose `done` is held until `finish()`, so a call outruns its lease and detaches; its stdout is `out`. */
function slowHost(out) {
    const host = fakeNativeHost({ done: () => ({ out, err: "", code: 0 }) });
    const held = [];
    let end;
    const inner = host.onNative;
    native = (name, e) => { end = e; return inner(name, { send: (m) => { if (m?.event === "done") { held.push(m); return; } e.send(m); }, close: e.close }); };
    host.finish = () => { for (const m of held.splice(0)) end.send(m); };
    sync.shellRoots = [`/w/i${++rootN}`];
    return host;
}
const ctxFor = (runId) => ({ runId, seq: 3, local: { step: 1, seq: 3 }, signal: new AbortController().signal, tokens: new TokenStore() });
function liveRun(runId) {
    runInboxes.set(runId, { tabId: 7, queue: [] });
    openTasks(runId, () => {});
}

// --- carrying: an inner scrub's cuts through the loop's scrub ---

test("an inner cut is carried past the loop's own cut before it and the config's placeholder, and both land on their markers", async () => {
    const before = `key sk-test-config-key; fresh ${VALUE}; inner ${MARK} end`;
    const inner = [[before.indexOf(MARK), NAME]];
    const r = await forModel(before);
    const all = carryCuts(inner, before, r.text, r.cuts);
    assert.equal(all.length, 2);
    onMarks(r.text, all);
    assert.deepEqual(pills(r.text, all), [NAME, NAME]);
});

test("a forged marker before the inner cut keeps its place in the order and draws as text; only the recorded one is carried", () => {
    const before = `forged ${MARK} real ${MARK}`;
    const real = before.lastIndexOf(MARK);
    const after = `x${before}`;   // a text the second scrub moved by one
    const out = carryCuts([[real, NAME]], before, after, []);
    assert.deepEqual(out, [[real + 1, NAME]]);
    assert.deepEqual(pills(after, out), [NAME], "one pill, the second marker");
});

test("an inner cut that is not on its marker, or names another, is dropped; orders that do not line up drop every inner cut", () => {
    const before = `a ${MARK} b`;
    assert.deepEqual(carryCuts([[3, NAME]], before, before, []), [], "off by one");
    assert.deepEqual(carryCuts([[2, "OTHER_NAME"]], before, before, []), [], "another name");
    assert.deepEqual(carryCuts([[2, NAME]], before, "a [API key] b", []), [], "a marker taken by a placeholder");
    assert.deepEqual(carryCuts([[2, NAME]], before, before, []), [[2, NAME]], "control: on its marker, carried");
    assert.deepEqual(carryCuts(undefined, before, before, [[2, NAME]]), [[2, NAME]], "no inner cuts: the loop's own");
});

test("cuts follow a string through JSON escaping, and a clip through a marker drops that cut", () => {
    const s = scrubRegistry(`"q"\n\ttab ${VALUE} then ${VALUE}`, [{ find: VALUE, put: MARK, name: NAME }]);
    const json = JSON.stringify(s.text);
    const moved = cutsInJson(s.text, s.cuts);
    onMarks(json, moved);
    assert.equal(moved.length, 2);
    const keep = s.cuts[1][0] + 4;
    assert.deepEqual(cutsInJson(s.text, s.cuts, keep).length, 1, "the clipped marker's cut is gone");
    assert.deepEqual(shiftCuts([[1, NAME]], 5), [[6, NAME]]);
});

// --- an ml.sh task's outcome: the streams' cuts through `taskOutcomeOf` ---

test("a detached ml.sh call's outcome carries its streams' cuts through the JSON, and `task await` answers with them", T, async () => {
    const host = slowHost(`"quoted"\nDSN=pg://app:${VALUE}@db\n`);
    liveRun("run-inner-await");
    const r = await shRun(ctxFor("run-inner-await"), [["ls"], { expectMs: 30 }]);
    assert.equal(r.code, "Detached", JSON.stringify(r).slice(0, 200));
    const waiting = taskAction("run-inner-await", { op: "await", id: r.task, timeout_ms: 5000 });
    setTimeout(() => host.finish(), 30);
    const a = await waiting;
    assert.equal(typeof a, "object", `the answer carries its cuts: ${JSON.stringify(a).slice(0, 200)}`);
    assert.match(a.content, /^task t[0-9a-f]{6} done after \d+ s: ml\.sh exit 0/);
    assert.ok(!a.content.includes(VALUE));
    assert.equal(a.redactions.length, 1);
    onMarks(a.content, a.redactions);
    // A later await, the tail of an ended task and a cancel of it read the same text with the same cut, moved by their line.
    for (const op of ["await", "tail", "cancel"]) {
        const b = await taskAction("run-inner-await", { op, id: r.task });
        assert.equal(typeof b, "object", op);
        onMarks(b.content, b.redactions);
    }
    await endTasks("run-inner-await");
});

test("the outcome's cuts are stored with the row and read back by a worker started since; a row stored before them draws none", T, async () => {
    const host = slowHost(`v=${VALUE}\n`);
    liveRun("run-inner-store");
    const r = await shRun(ctxFor("run-inner-store"), [["ls"], { expectMs: 30 }]);
    const waiting = taskAction("run-inner-store", { op: "await", id: r.task, timeout_ms: 5000 });
    setTimeout(() => host.finish(), 30);
    await waiting;
    const key = Object.keys(sessionStore).find((k) => k.includes("run-inner-store"));
    assert.ok(key && sessionStore[key][0].cuts?.length === 1, `the row keeps its cuts: ${JSON.stringify(sessionStore[key])}`);
    dropAllTaskMemory();
    await hydrateTasks("run-inner-store");
    const back = await taskAction("run-inner-store", { op: "await", id: r.task });
    onMarks(back.content, back.redactions);
    // The UPGRADE: a row as the code before this wrote it (no `cuts`), and one whose cuts were tampered with.
    const old = { ...sessionStore[key][0] }; delete old.cuts;
    sessionStore[key] = [old];
    dropAllTaskMemory();
    await hydrateTasks("run-inner-store");
    const plain = await taskAction("run-inner-store", { op: "await", id: r.task });
    assert.equal(typeof plain, "string", "no cuts: the answer is its text, and the marker draws as text");
    assert.ok(plain.includes(MARK));
    sessionStore[key] = [{ ...old, cuts: [["0", NAME], [-1, NAME], [3, "lower"], "x"] }];
    dropAllTaskMemory();
    await hydrateTasks("run-inner-store");
    assert.equal(typeof await taskAction("run-inner-store", { op: "await", id: r.task }), "string", "malformed cuts are dropped");
    await endTasks("run-inner-store");
});

test("taskOutcomeOf with no recorded cuts carries none, even when a stream holds a marker", () => {
    const o = taskOutcomeOf({ ok: { code: 0, signal: null, ok: true, stdout: { token: "@tool:x", size: 20, truncated: false, sha256: "", text: `${MARK}`, complete: true }, stderr: { token: null, size: 0, truncated: false, sha256: "", text: "", complete: true } } });
    assert.equal(o.cuts, undefined, "a marker the program printed is not a cut");
});

// --- the step: the tool's cuts through the loop's hook, as sw-run-host.ts installs it ---

test("a step whose tool carries inner cuts draws them beside the loop's own, and a forged marker in the same result draws none", T, async () => {
    const out = `forged ${MARK}; inner ${MARK}; fresh ${VALUE}`;
    const inner = [[out.lastIndexOf(MARK), NAME]];
    const emits = [];
    let turn = 0;
    await runAgentLoop("go", { tools: [{ name: "task" }], maxSteps: () => 3 }, {
        callModel: async () => (turn++ === 0 ? { content: "", tool_calls: [{ id: "c1", name: "task", arguments: {} }] } : { content: "done", tool_calls: [] }),
        approve: async () => true, autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        runTool: async () => ({ result: out, redactions: inner }),
        pushToolResult: (m, call, content) => m.push({ role: "tool", tool_call_id: call.id, content }),
        emit: (ev) => emits.push(ev),
        forModel: async (_n, result, cuts) => { const m = await forModel(result); return { text: m.text + redactedNote(m.counts), redactions: carryCuts(cuts, result, m.text, m.cuts) }; },
        scrubText: (t) => t,
    });
    const done = emits.find((e) => e.tool === "task" && e.result != null);
    assert.equal(done.redactions.length, 2, JSON.stringify(done.redactions));
    onMarks(done.result, done.redactions);
    assert.ok(!done.redactions.some(([at]) => at === done.result.indexOf(MARK)), "the forged marker at the front is not a cut");
});

// --- where no position can be carried: what crossed into the script, counted per name for the step ---

/** A host that answers at once, printing `out`. */
function fastHost(out) {
    const host = fakeNativeHost({ done: () => ({ out, err: "", code: 0 }) });
    native = host.onNative;
    sync.shellRoots = [`/w/i${++rootN}`];
    return host;
}

test("an ml.sh head and an ml.sh.read the scrub cut are counted per name for their step, drained once with the spans", T, async () => {
    const pad = "b".repeat(SH_HEAD_BYTES + 100);
    fastHost(`head ${VALUE}\n${pad}${VALUE} tail`);
    const ctx = ctxFor("run-inside");
    const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
    assert.ok("ok" in r, JSON.stringify(r).slice(0, 200));
    assert.ok(r.ok.stdout.text.includes(MARK), "the head crossed with its marker");
    const x = await shRead(ctx, [r.ok.stdout.token, { offset: SH_HEAD_BYTES + 100, length: 60 }]);
    assert.ok("ok" in x && x.ok.text.includes(MARK), JSON.stringify(x).slice(0, 200));
    assert.deepEqual(takeInnerCuts("run-inside", 3), { [NAME]: 2 }, "one in the head, one in the read");
    assert.equal(takeInnerCuts("run-inside", 3), undefined, "taken once");
    assert.equal(takeInnerCuts("run-inside", 4), undefined, "another step has none");
    takeShSpans("run-inside", 3);
});

test("a head with nothing registered in it counts nothing, and a marker the program printed is not a cut", T, async () => {
    fastHost(`printed ${MARK} by the program\n`);
    const r = await shRun(ctxFor("run-inside-none"), [["ls"], { expectMs: 5000 }]);
    assert.ok("ok" in r);
    assert.equal(takeInnerCuts("run-inside-none", 3), undefined);
    takeShSpans("run-inside-none", 3);
});

test("the step carries the counts beside its result, and the result's own text is left as the script wrote it", T, async () => {
    const emits = [];
    let turn = 0;
    await runAgentLoop("go", { tools: [{ name: "exec" }], maxSteps: () => 3 }, {
        callModel: async () => (turn++ === 0 ? { content: "", tool_calls: [{ id: "c1", name: "exec", arguments: {} }] } : { content: "done", tool_calls: [] }),
        approve: async () => true, autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        runTool: async () => ({ result: `the script printed ${MARK}`, strippedInside: { [NAME]: 1 } }),
        pushToolResult: (m, call, content) => m.push({ role: "tool", tool_call_id: call.id, content }),
        emit: (ev) => emits.push(ev),
        forModel: async (_n, result, cuts) => { const m = await forModel(result); return { text: m.text + redactedNote(m.counts), redactions: carryCuts(cuts, result, m.text, m.cuts) }; },
        scrubText: (t) => t,
    });
    const done = emits.find((e) => e.tool === "exec" && e.result != null);
    assert.deepEqual(done.strippedInside, { [NAME]: 1 });
    assert.equal(done.redactions, undefined, "the script's marker has no position, so no pill in the text");
});
