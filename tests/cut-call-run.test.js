// The cut call in a worker-hosted run (docs/dev/architecture.md, "The cut call"): the snapshot names the call a run is on
// from its START until its result is in the history, a run resurrected after an eviction gives that call the resume's result
// and leaves the calls after it out of what the model is sent, and the resumed turn numbers its steps past the cut turn's.
const { test } = require("node:test");
const assert = require("node:assert");
const { jsonResponse, loadBackground } = require("./helpers");

const CUT_RESULT = "[no result: this call was in flight when the run stopped and may or may not have taken effect: check before repeating it]";
const NOOP = { name: "noop", requiresApproval: false, description: "", parameters: {}, capabilities: [] };
const config = () => ({ chatUrl: "http://host/api/chat/completions", apiKey: "sk-test", model: "default-model", apiFormat: "openai", ocrModel: "" });
const toolCall = (id, name = "noop") => ({ id, type: "function", function: { name, arguments: "{}" } });
const pageTool = (msg) => msg?.type === "RUN_TOOL_IN_PAGE" && !msg.payload?.renderOnly && !msg.payload?.readonlyTry && !msg.payload?.precheck;
const settle = async (until, n = 40) => { for (let i = 0; i < n && !until(); i++) await new Promise((r) => setTimeout(r, 0)); };

/** Count every write of one storage key, keeping what was written readable. */
function countWrites(store, key) {
    const log = [];
    let val = store[key];
    Object.defineProperty(store, key, { configurable: true, enumerable: true, get: () => val, set: (v) => { val = v; log.push(structuredClone(v)); } });
    return log;
}

// --- the snapshot names the call in flight ---

test("the snapshot names the call in flight from its START, under the session's step and seq, and the result's checkpoint clears it", async () => {
    let n = 0, atTool, atNext;
    const bg = loadBackground({
        config: config(),
        onFetch: () => {
            if (++n === 2) atNext = structuredClone(bg.localStore.ml_bgrun_cut1);
            return n === 1 ? jsonResponse({ choices: [{ message: { content: "", tool_calls: [toolCall("c1")] } }] }) : jsonResponse({ choices: [{ message: { content: "done" } }] });
        },
        onTabMessage: (_t, msg) => {
            if (pageTool(msg)) { atTool = structuredClone(bg.localStore.ml_bgrun_cut1); return { result: "ok" }; }
            return undefined;
        },
    });
    await bg.send({ type: "START_RUN", payload: {
        runId: "cut1", task: "go", systemPrompt: "S", tools: [NOOP], model: "m", think: null, maxSteps: 5,
        autoApprovePython: false, autoApproveReadonly: false, surface: "devtools", stepBase: 10, seqBase: 5,
    } }, { tab: { id: 3 } });
    assert.deepEqual(atTool?.inFlight, { tool: "noop", step: 11, seq: 6 }, "named while the call runs, as the session's events number it");
    assert.equal(atTool.messages.at(-1).tool_calls?.[0]?.id, "c1", "the snapshot holds the reply that made the call");
    // The START write is the snapshot a resurrection reads after a cut mid-call: its bases are past the steps and seqs
    // emitted so far, or the resumed turn's steps would patch the cut turn's rows.
    assert.equal(atTool.p.stepBase, 11, "the START snapshot's step base is past the steps emitted so far");
    assert.equal(atTool.p.seqBase, 6, "and its seq base past the seqs");
    assert.ok(atNext, "a snapshot exists at the next model call");
    assert.equal(atNext.inFlight, undefined, "the result's checkpoint clears the mark");
    assert.ok(atNext.messages.some((m) => m.role === "tool" && m.tool_call_id === "c1"), "and holds the result");
    assert.equal(atNext.p.stepBase, 11, "a mid-turn snapshot's step base is past the steps emitted so far");
    assert.equal(atNext.p.seqBase, 6, "and its seq base past the seqs");
});

test("storage writes of the run's snapshot per step: turn start, the call's START, its result", async () => {
    let n = 0, log;
    const bg = loadBackground({
        config: config(),
        onFetch: () => (++n === 1 ? jsonResponse({ choices: [{ message: { content: "", tool_calls: [toolCall("c1")] } }] }) : jsonResponse({ choices: [{ message: { content: "done" } }] })),
        onTabMessage: (_t, msg) => (pageTool(msg) ? { result: "ok" } : undefined),
    });
    log = countWrites(bg.localStore, "ml_bgrun_cnt");
    await bg.send({ type: "START_RUN", payload: {
        runId: "cnt", task: "go", systemPrompt: "S", tools: [NOOP], model: "m", think: null, maxSteps: 5,
        autoApprovePython: false, autoApproveReadonly: false, surface: "devtools",
    } }, { tab: { id: 3 } });
    const marks = log.map((s) => (s.inFlight ? "start" : s.messages.at(-1)?.role ?? "none"));
    // One write at the turn's start (empty history: a first turn), one naming the call at its START, one after its result.
    // A reply with text adds one at its thought. Before the cut call: the turn start, the thought, the DONE (without the
    // result) and one per streamed-output chunk.
    assert.deepEqual(marks, ["none", "start", "tool"], JSON.stringify(marks));
    assert.equal(log.filter((s) => s.inFlight).length, 1, "exactly one write names the call");
});

// --- a run resurrected after an eviction ---

const snap = (runId, tabId, over = {}) => ({
    version: "9.9.9", ts: Date.now(), tabId,
    messages: [{ role: "user", content: "read the page" }, { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "noop", arguments: {} }, { id: "c2", name: "noop", arguments: {} }] }],
    p: {
        runId, task: "read the page", tools: [NOOP], model: "m", think: null, maxSteps: 5, systemPrompt: "s", surface: "devtools",
        autoApprovePython: false, autoApproveReadonly: false, rebuild: { tools: ["noop"] }, crossPage: true, stepBase: 3, seqBase: 4,
    },
    ...over,
});

/** Resurrect `runId` from its seeded snapshot and let it run to its result; the requests the model got and every event fanned. */
async function resurrect(seed) {
    const events = [], bodies = [];
    const bg = loadBackground({
        config: config(), manifestVersion: "9.9.9",
        onFetch: (call) => { bodies.push(call.body); return jsonResponse({ choices: [{ message: { content: "resumed and finished" } }] }); },
        onTabMessage: (_t, msg) => { if (msg?.type === "ML_DEBUG_TO_PAGE") events.push(msg.event); },
        local: { [`ml_bgrun_${seed.p.runId}`]: seed },
    });
    await bg.send({ type: "CONTENT_READY", payload: {} }, { tab: { id: seed.tabId } });
    void bg.send({ type: "RUN_READOPTED", payload: { runId: seed.p.runId } }, { tab: { id: seed.tabId } });
    await settle(() => events.some((e) => e?.kind === "agent-result"));
    return { bg, events, bodies };
}

test("a run evicted while a call ran: the model is sent the resume's result for it, and the call after it is left out", async () => {
    const { events, bodies } = await resurrect(snap("ev1", 7, { inFlight: { tool: "noop", step: 3, seq: 4 } }));
    assert.equal(bodies.length, 1);
    const sent = bodies[0].messages;
    const asst = sent.find((m) => m.role === "assistant" && m.tool_calls);
    assert.deepEqual(asst.tool_calls.map((c) => c.id), ["c1"], "the never-started call is not sent");
    const results = sent.filter((m) => m.role === "tool");
    assert.deepEqual(results.map((m) => [m.tool_call_id, m.content]), [["c1", CUT_RESULT]], "the resume's result, once, for the call in flight");
    // The cut call's row: the resume's result in place of "running", under the step and seq its START had.
    const row = events.find((e) => e?.kind === "agent-step" && e.resumeResult);
    assert.ok(row, "the cut call's row is re-emitted");
    assert.deepEqual([row.step, row.seq, row.tool, row.result, row.neverStarted], [3, 4, "noop", CUT_RESULT, ["noop"]]);
    assert.equal(row.pending, undefined, "the row is no longer running");
    // The resumed turn numbers its steps past the cut turn's: nothing it emits patches the cut turn's rows.
    const later = events.filter((e) => e?.kind === "agent-step" && !e.resumeResult);
    assert.ok(later.every((e) => e.step > 3 && (e.seq == null || e.seq > 4)), JSON.stringify(later.map((e) => [e.step, e.seq])));
});

test("the resume's result is stored with the history, and the mark is not: a second eviction writes nothing again", async () => {
    let during;
    const events = [];
    const seed = snap("ev2", 7, { inFlight: { tool: "noop", step: 3, seq: 4 } });
    const bg = loadBackground({
        config: config(), manifestVersion: "9.9.9",
        onFetch: () => { during = structuredClone(bg.localStore.ml_bgrun_ev2); return jsonResponse({ choices: [{ message: { content: "resumed and finished" } }] }); },
        onTabMessage: (_t, msg) => { if (msg?.type === "ML_DEBUG_TO_PAGE") events.push(msg.event); },
        local: { ml_bgrun_ev2: seed },
    });
    await bg.send({ type: "CONTENT_READY", payload: {} }, { tab: { id: 7 } });
    void bg.send({ type: "RUN_READOPTED", payload: { runId: "ev2" } }, { tab: { id: 7 } });
    await settle(() => events.some((e) => e?.kind === "agent-result"));
    assert.ok(during, "the resumed turn's snapshot, as the model call sees it");
    assert.equal(during.inFlight, undefined, "the mark is used once");
    assert.deepEqual(during.messages.filter((m) => m.role === "tool").map((m) => [m.tool_call_id, m.content]), [["c1", CUT_RESULT]]);
});

test("upgrade: a snapshot written before the in-flight mark resumes with no result written; its unanswered calls are left out and named", async () => {
    const { events, bodies } = await resurrect(snap("old1", 7));
    const sent = bodies[0].messages;
    assert.ok(!sent.some((m) => m.content === CUT_RESULT), "no result is invented without the mark");
    assert.ok(!sent.some((m) => m.role === "assistant" && m.tool_calls?.length), "every unanswered call is left out");
    const row = events.find((e) => e?.kind === "agent-step" && e.neverStarted);
    assert.deepEqual(row?.neverStarted, ["noop", "noop"]);
    assert.equal(row.seq, undefined, "on a row of its own, patching no call's row");
});

test("a tool whose name the stored scrub would change: the mark names it as the history does, and the resume still writes the result", async () => {
    // A tool named like a secret: `forStored` would write `[REDACTED:…]` (or, with the secrets unreadable, the withheld
    // text), never the name the history's call carries, and the resume would then send a started call as never started.
    const NAME = "sk-cutcall-secret-tool-0123456789";
    const tool = { ...NOOP, name: NAME };
    let atTool;
    const bg = loadBackground({
        config: { ...config(), apiKey: NAME },
        onFetch: () => jsonResponse({ choices: [{ message: { content: "", tool_calls: [toolCall("c1", NAME)] } }] }),
        onTabMessage: (_t, msg) => {
            if (pageTool(msg)) { atTool ??= structuredClone(bg.localStore.ml_bgrun_sec1); return { result: "ok" }; }
            return undefined;
        },
    });
    await bg.send({ type: "START_RUN", payload: {
        runId: "sec1", task: "go", systemPrompt: "S", tools: [tool], model: "m", think: null, maxSteps: 1,
        autoApprovePython: false, autoApproveReadonly: false, surface: "devtools",
    } }, { tab: { id: 7 } });
    assert.ok(atTool, "the snapshot at the call's START");
    assert.equal(atTool.inFlight?.tool, NAME, "the mark names the call as the history does");
    // The worker is evicted there: a resurrection reads that snapshot.
    const { events, bodies } = await resurrect({ ...atTool, p: { ...atTool.p, tools: [tool], rebuild: { tools: [NAME] }, crossPage: true } });
    const results = bodies[0].messages.filter((m) => m.role === "tool");
    assert.deepEqual(results.map((m) => [m.tool_call_id, m.content]), [["c1", CUT_RESULT]], "the started call gets the resume's result");
    assert.ok(events.some((e) => e?.kind === "agent-step" && e.resumeResult), "and its row is the resume's");
    assert.ok(!events.some((e) => e?.neverStarted?.length), "nothing is named never started");
});

test("a malformed mark from storage is ignored: no result is written, and the calls are left out", async () => {
    for (const inFlight of [{ tool: "noop" }, { tool: "noop", step: -1, seq: 4 }, "noop", { tool: "", step: 3, seq: 4 }]) {
        const { events, bodies } = await resurrect(snap("bad1", 7, { inFlight }));
        assert.ok(!bodies[0].messages.some((m) => m.content === CUT_RESULT), JSON.stringify(inFlight));
        assert.ok(!events.some((e) => e?.resumeResult), JSON.stringify(inFlight));
    }
});

test("a mark naming a different tool than the call the run was on writes no result", async () => {
    const { bodies } = await resurrect(snap("oth1", 7, { inFlight: { tool: "navigate", step: 3, seq: 4 } }));
    assert.ok(!bodies[0].messages.some((m) => m.content === CUT_RESULT));
});
