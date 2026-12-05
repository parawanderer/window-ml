// A run's history after it was cut mid-step (src/agent/cut-call.ts): what the model is sent of it (`sendable`), the
// resume's repair (`repairCut`), and the snapshot's in-flight mark as storage gives it back (`isInFlightCall`).
import { test, before } from "node:test";
import assert from "node:assert/strict";

let C;
before(async () => { C = await import("../src/agent/cut-call.ts"); });

const call = (id, name = "exec", args = "{}") => ({ id, name, arguments: args });
const reply = (calls, content = "") => ({ role: "assistant", content, ...(calls ? { tool_calls: calls } : {}) });
const result = (id, content = "ok") => ({ role: "tool", tool_call_id: id, content });
const user = (content = "go") => ({ role: "user", content });
/** Deep-frozen, so a function that changed a message in place throws. */
const frozen = (v) => { if (v && typeof v === "object") { Object.values(v).forEach(frozen); Object.freeze(v); } return v; };
/** Every tool call the model is sent has a result after it: the invariant the projection keeps. */
const everyCallAnswered = (msgs) => msgs.every((m, i) => !(m.tool_calls?.length) || m.tool_calls.every((c) => msgs.slice(i + 1).some((r) => r.role === "tool" && r.tool_call_id === c.id)));

// --- sendable: what the model is sent of a history ---

test("a history with every call answered is sent as it is, the same array", () => {
    const h = frozen([user(), reply([call("a"), call("b")]), result("a"), result("b"), reply(null, "done")]);
    assert.equal(C.sendable(h), h);
});

test("a call with no result after it is left out; the answered calls of the same reply stay, in order", () => {
    const h = frozen([user(), reply([call("a"), call("b"), call("c")], "looking"), result("a")]);
    const out = C.sendable(h);
    assert.deepEqual(out[1].tool_calls.map((c) => c.id), ["a"]);
    assert.equal(out[1].content, "looking");
    assert.ok(everyCallAnswered(out));
});

test("a reply left with no call keeps its text and loses its thinking; one with no text is left out", () => {
    const withText = frozen([user(), { ...reply([call("a")], "I'll check"), reasoning: "hmm" }]);
    assert.deepEqual(C.sendable(withText), [user(), { role: "assistant", content: "I'll check" }]);
    const empty = frozen([user(), reply([call("a")])]);
    assert.deepEqual(C.sendable(empty), [user()]);
});

test("a result for an id from another reply does not count: only a result AFTER the call answers it", () => {
    const h = frozen([user(), result("a"), reply([call("a")])]);
    assert.deepEqual(C.sendable(h), [user(), result("a")]);
});

test("an unanswered call in the middle of a history (a cancelled step, then more turns) is left out there too", () => {
    const h = frozen([user(), reply([call("a"), call("b")]), result("a"), user("again"), reply(null, "ok")]);
    const out = C.sendable(h);
    assert.deepEqual(out[1].tool_calls.map((c) => c.id), ["a"]);
    assert.equal(out.length, h.length);
    assert.ok(everyCallAnswered(out));
});

test("the projection builds new objects and never changes the history it is given", () => {
    const h = frozen([user(), reply([call("a"), call("b")]), result("a")]);
    const before = JSON.stringify(h);
    const out = C.sendable(h);
    assert.notEqual(out[1], h[1]);
    assert.equal(JSON.stringify(h), before);
});

test("the projection is a function of the history: the same history gives the same request every time", () => {
    const h = frozen([user(), reply([call("a"), call("b")]), result("a")]);
    assert.deepEqual(C.sendable(h), C.sendable(h));
    assert.deepEqual(C.sendable(C.sendable(h)), C.sendable(h));
});

// --- repairCut: the resume's repair, at every point a step can be cut ---

/** One step with two calls, cut at each point it can be, with what the snapshot names in flight there. */
const CUT_POINTS = [
    { at: "after the model's reply, before any call started", h: [user(), reply([call("a", "exec"), call("b", "fetch_url")])], inFlight: undefined, cut: undefined, never: ["a", "b"] },
    { at: "while the first call ran", h: [user(), reply([call("a", "exec"), call("b", "fetch_url")])], inFlight: { tool: "exec", step: 1, seq: 1 }, cut: "a", never: ["b"] },
    { at: "after the first call's result, before the second started", h: [user(), reply([call("a", "exec"), call("b", "fetch_url")]), result("a")], inFlight: undefined, cut: undefined, never: ["b"] },
    { at: "while the second call ran", h: [user(), reply([call("a", "exec"), call("b", "fetch_url")]), result("a")], inFlight: { tool: "fetch_url", step: 1, seq: 2 }, cut: "b", never: [] },
    { at: "after the step's last result", h: [user(), reply([call("a", "exec"), call("b", "fetch_url")]), result("a"), result("b")], inFlight: undefined, cut: undefined, never: [] },
    { at: "after a final reply with no call", h: [user(), reply(null, "done")], inFlight: undefined, cut: undefined, never: [] },
];

for (const p of CUT_POINTS) test(`cut ${p.at}: the resume's result goes to ${p.cut ?? "no call"}, and what the model is sent answers every call`, () => {
    const h = frozen(p.h);
    const r = C.repairCut(h, p.inFlight);
    assert.equal(r.cut?.id, p.cut);
    assert.deepEqual(r.neverStarted.map((c) => c.id), p.never);
    const added = r.messages.filter((m) => m.content === C.CUT_RESULT);
    assert.equal(added.length, p.cut ? 1 : 0);
    if (p.cut) assert.deepEqual(r.messages.at(-1), { role: "tool", tool_call_id: p.cut, content: C.CUT_RESULT });
    else assert.equal(r.messages, h);
    assert.ok(everyCallAnswered(C.sendable(r.messages)));
    // The call in flight stays in what the model is sent, with the resume's result after it.
    if (p.cut) assert.ok(C.sendable(r.messages).some((m) => m.tool_calls?.some((c) => c.id === p.cut)));
});

test("the resume's result is written once: a second repair of the repaired history adds nothing", () => {
    const h = frozen([user(), reply([call("a")])]);
    const once = C.repairCut(h, { tool: "exec", step: 1, seq: 1 });
    const twice = C.repairCut(once.messages, { tool: "exec", step: 1, seq: 1 });
    assert.equal(twice.messages, once.messages);
    assert.equal(twice.messages.filter((m) => m.content === C.CUT_RESULT).length, 1);
});

test("a mark naming another tool than the call the run was on writes no result: the call is left out as never started", () => {
    const h = frozen([user(), reply([call("a", "exec")])]);
    const r = C.repairCut(h, { tool: "navigate", step: 1, seq: 1 });
    assert.equal(r.cut, undefined);
    assert.equal(r.messages, h);
    assert.deepEqual(r.neverStarted.map((c) => c.id), ["a"]);
});

test("the resume's result names no tool and no run detail, and asks the model to check before repeating", () => {
    assert.doesNotMatch(C.CUT_RESULT, /exec|fetch|run[_-]?id|http/i);
    assert.match(C.CUT_RESULT, /check before repeating/);
    assert.doesNotMatch(C.CUT_RESULT, / {2}/);
});

// --- isInFlightCall: the mark as storage gives it back ---

test("the in-flight mark is read only in its own shape", () => {
    assert.ok(C.isInFlightCall({ tool: "exec", step: 0, seq: 3 }));
    for (const bad of [undefined, null, "exec", {}, { tool: "", step: 1, seq: 1 }, { tool: "exec", step: -1, seq: 1 }, { tool: "exec", step: 1.5, seq: 1 },
        { tool: "exec", step: 1 }, { tool: 7, step: 1, seq: 1 }, { tool: "exec", step: "1", seq: 1 }, { tool: "exec", step: 1, seq: Infinity }])
        assert.equal(C.isInFlightCall(bad), false, JSON.stringify(bad));
});
