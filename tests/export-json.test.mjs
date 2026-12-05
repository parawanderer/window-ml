"use strict";
// The JSON export: the machine-readable run format. Unlike the markdown/PDF sinks this
// serializes the Session directly, so these tests are about FIDELITY (nothing invented,
// nothing silently dropped) rather than layout. Schema: export-schema.ts (root, beside contract.ts).
import { test } from "node:test";
import assert from "node:assert";
const { sessionToJson, serializeSessionJson } = await import("../src/sidebar/export/export-json.ts");

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const usage = (p, c) => ({ promptTokens: p, completionTokens: c, totalTokens: p + c });

const agentSession = (over = {}) => ({
    hash: "abc12345", kind: "agent", model: "gemma4:31b", tag: "session",
    createdTs: 1_700_000_000_000, lastTs: 1_700_000_009_000, status: "ok",
    config: {}, turns: [], task: "count the rows",
    maxSteps: 20,
    steps: [
        { step: 1, seq: 1, ts: 1_700_000_001_000, thought: "I should look", usage: usage(100, 20) },
        { step: 1, seq: 2, ts: 1_700_000_002_000, toolMs: 812, tool: "exec",
          arguments: { js: "document.querySelectorAll('tr').length" },
          result: "42", usage: usage(10, 5) },
        { step: 2, seq: 3, ts: 1_700_000_003_000, tool: "answer", arguments: { text: "42" }, result: "ok" },
    ],
    answers: [{ text: "42 rows", ts: 1_700_000_009_000, atStep: 3, status: "ok" }],
    summary: "42 rows",
    ...over,
});

test("agent run: every step survives, ordered by seq, with arguments verbatim", () => {
    const doc = sessionToJson(agentSession());

    assert.equal(doc.schema, 1);
    assert.equal(doc.session.kind, "agent");
    assert.deepEqual(doc.session.steps.map(s => s.seq), [1, 2, 3]);
    // the model's arguments are not normalised, re-keyed or stringified
    assert.deepEqual(doc.session.steps[1].arguments, { js: "document.querySelectorAll('tr').length" });
    assert.equal(doc.session.steps[1].tool, "exec");
    assert.equal(doc.session.steps[1].durationMs, 812, "toolMs surfaces as durationMs");
});

test("steps arrive sorted even when the session holds them out of order", () => {
    const s = agentSession();
    s.steps = [s.steps[2], s.steps[0], s.steps[1]];
    assert.deepEqual(sessionToJson(s).session.steps.map(x => x.seq), [1, 2, 3]);
});

test("transient view state is not exported: a pending step is absent, and so is an approval gate", () => {
    const s = agentSession();
    s.steps = [...s.steps,
        { step: 3, seq: 4, tool: "click", pending: true },
        { step: 3, seq: 5, tool: "python_exec", awaitingApproval: true }];

    const steps = sessionToJson(s).session.steps;
    assert.equal(steps.length, 3, "only completed steps are records of what happened");
    assert.ok(!steps.some(x => "pending" in x || "awaitingApproval" in x));
});

test("a step whose model-facing result differs keeps BOTH (the raw-view rule)", () => {
    const s = agentSession();
    s.steps[1].result = "42\n…lots more the UI kept…";
    s.steps[1].modelResult = "42";

    const st = sessionToJson(s).session.steps[1];
    assert.equal(st.result, "42\n…lots more the UI kept…");
    assert.equal(st.modelResult, "42", "what the model actually saw is recoverable");
});

test("an identical modelResult is omitted rather than duplicated", () => {
    const s = agentSession();
    s.steps[1].modelResult = s.steps[1].result;
    assert.ok(!("modelResult" in sessionToJson(s).session.steps[1]));
});

test("outcome gathers the run flags, and turnsRun counts distinct steps not records", () => {
    const doc = sessionToJson(agentSession({ hitCap: true }));
    const o = doc.session.outcome;

    // 3 step records across 2 loop turns — .length would over-count against maxSteps
    assert.equal(doc.session.steps.length, 3);
    assert.equal(o.turnsRun, 2);
    assert.equal(o.hitCap, true);
    // flags are always present, so a consumer needs no defaulting
    assert.equal(o.cancelled, false);
    assert.equal(o.resumed, false);
    assert.equal(o.error, null);
});

test("totals sum the parts, and attribute per model", () => {
    const t = sessionToJson(agentSession()).session.totals;
    assert.equal(t.steps, 3);
    assert.equal(t.tokensIn, 110);
    assert.equal(t.tokensOut, 25);
    assert.equal(t.wallMs, 9000);
    assert.deepEqual(t.byModel, [{ model: "gemma4:31b", calls: 2, tokensIn: 110, tokensOut: 25 }]);
});

test("delegated sub-call tokens are counted apart from the run's own", () => {
    const s = agentSession();
    s.steps[1].subUsage = { prompt: 700, completion: 30, calls: 1 };

    const t = sessionToJson(s).session.totals;
    assert.equal(t.subcallTokens, 730);
    assert.equal(t.tokensIn, 110, "a sub-call does not inflate the driver's own prompt tokens");
});

test("agent messages interleave the task, follow-ups and answers in the order they happened", () => {
    const s = agentSession({
        says: [{ text: "now sort it", ts: 1_700_000_005_000, atStep: 3 }],
        answers: [
            { text: "42 rows", ts: 1_700_000_004_000, atStep: 3, status: "ok" },
            { text: "sorted", ts: 1_700_000_008_000, atStep: 6, status: "ok" },
        ],
    });

    const m = sessionToJson(s).session.messages;
    assert.deepEqual(m.map(x => x.role), ["assistant", "user", "assistant"]);
    assert.deepEqual(m.map(x => x.text), ["42 rows", "now sort it", "sorted"]);
});

test("a run with no recorded per-turn answers still exports its task and final answer", () => {
    const s = agentSession({ says: undefined, answers: undefined });
    const m = sessionToJson(s).session.messages;
    assert.deepEqual(m.map(x => x.role), ["user", "assistant"]);
    assert.equal(m[0].text, "count the rows");
    assert.equal(m[1].text, "42 rows");
});

test("chat session: turns become user/assistant pairs with model provenance and usage", () => {
    const doc = sessionToJson({
        hash: "def", kind: undefined, model: "m", tag: "session",
        createdTs: 1000, lastTs: 3000, status: "ok", config: { save: true },
        turns: [{ id: "t1", ts: 2000, user: "hi", images: null, assistant: "hello",
                  model: "qwen3:32b", extend: "utility", usage: usage(7, 3), status: "ok" }],
    });

    assert.equal(doc.session.kind, "chat");
    assert.ok(!("steps" in doc.session), "a chat has no steps key at all");
    assert.deepEqual(doc.session.messages.map(m => m.role), ["user", "assistant"]);
    assert.equal(doc.session.messages[1].model, "qwen3:32b");
    assert.equal(doc.session.messages[1].extend, "utility");
    assert.equal(doc.session.totals.tokensIn, 7);
    assert.deepEqual(doc.session.totals.byModel, [{ model: "qwen3:32b", calls: 1, tokensIn: 7, tokensOut: 3 }]);
});

test("a turn still awaiting its reply exports only the user half", () => {
    const doc = sessionToJson({
        hash: "def", model: "m", tag: "session", createdTs: 1000, lastTs: 2000,
        status: "pending", config: {},
        turns: [{ id: "t1", ts: 2000, user: "hi", images: null, status: "pending" }],
    });
    assert.deepEqual(doc.session.messages.map(m => m.role), ["user"],
        "an empty assistant message would read as 'it said nothing'");
});

test("images ride inline as data URLs, so the export is one file", () => {
    const s = agentSession({ taskImages: [PNG] });
    s.steps[1].renderOut = { type: "image", src: PNG };

    const doc = sessionToJson(s);
    assert.deepEqual(doc.session.taskImages, [PNG]);
    assert.equal(doc.session.steps[1].renderOut.src, PNG);
});

test("absent means absent: optional fields are omitted, never null", () => {
    const doc = sessionToJson(agentSession());
    const thought = doc.session.steps[0];

    assert.ok(!("tool" in thought), "a thought-only step has no tool key");
    assert.ok(!("result" in thought));
    assert.ok(!("title" in doc.session), "no AI title was generated");
    // the one deliberate exception, so consumers need no defaulting
    assert.equal(doc.session.outcome.error, null);
});

test("serializing twice produces byte-identical output apart from exportedAt", () => {
    const s = agentSession();
    const strip = (t) => t.replace(/"exportedAt": "[^"]+"/, '"exportedAt": "X"');
    assert.equal(strip(serializeSessionJson(s)), strip(serializeSessionJson(s)),
        "stable key order is what makes two exports diffable");
});

test("the file body is valid JSON and ends with a newline", () => {
    const text = serializeSessionJson(agentSession());
    assert.doesNotThrow(() => JSON.parse(text));
    assert.ok(text.endsWith("\n"));
});

// Real runs emit several records per loop turn (a thought, then the tool it chose) sharing
// one `seq`, so sorting must not reorder them relative to each other.
test("records sharing a seq keep their original order", () => {
    const s = agentSession();
    s.steps = [
        { step: 1, seq: 1, thought: "first" },
        { step: 1, seq: 1, tool: "exec", result: "second" },
        { step: 2, seq: 2, thought: "third" },
    ];
    const steps = sessionToJson(s).session.steps;
    assert.deepEqual(steps.map(x => x.thought ?? x.result), ["first", "second", "third"]);
});

/* ------------------------------- the timeline ------------------------------- */
// `session.events` is the resource panel's event lane, published. It is DERIVED, so what these
// assert is the arithmetic a consumer would otherwise have to reinvent — and get wrong in the
// same three ways every time: spans run backwards from a finish stamp, a tool step is one event
// with phases rather than three events, and a delegated sub-call belongs to a different model.

const timed = (p, c, over = {}) => ({ promptTokens: p, completionTokens: c, totalTokens: p + c, genMs: 900, evalMs: 700, promptEvalMs: 120, ...over });

/** An agent run with everything a timeline can carry: a load, a tool step that waited at an approval gate,
 *  a delegated sub-call underneath it, and a final turn that just answers.
 *
 *  Shaped like the loop's ACTUAL emits: a turn's usage rides its THOUGHT record and the tool call it decided
 *  on is a separate record with the same `step`. A fixture that put both on one record described a shape the
 *  product never produces — and hid the fact that a composite block's model half was never being drawn. */
const timedSession = () => ({
    hash: "abc12345", kind: "agent", model: "gemma4:31b", tag: "session",
    createdTs: 1_700_000_000_000, lastTs: 1_700_000_012_000, status: "ok", config: {}, turns: [],
    task: "count the rows", maxSteps: 20,
    steps: [
        // turn 1: the model decided (900ms, after a 4s load), the human approved (1.5s), the tool ran (800ms)
        { step: 1, seq: 1, ts: 1_700_000_005_000, thought: "look", usage: timed(100, 20, { loadMs: 4000 }) },
        { step: 1, seq: 2, ts: 1_700_000_008_000, toolMs: 800, approveMs: 1500, tool: "exec",
          arguments: { js: "1" }, result: "42",
          subUsage: { byModel: [{ model: "reader:7b", prompt: 90, completion: 8, calls: 1 }],
                      calls_: [{ model: "reader:7b", ts: 1_700_000_007_500, ms: 400, prompt: 90, completion: 8 }] } },
        // turn 2: no tool call — it just answered, so this generation stands on its own
        { step: 2, seq: 3, ts: 1_700_000_012_000, thought: "42 rows", usage: timed(120, 9) },
    ],
});

const eventsOf = (s) => sessionToJson(s).session.events;
const ofKind = (evts, kind) => evts.filter(e => e.kind === kind);

test("timeline: a generation span runs BACKWARDS from the stamp, which is when it finished", () => {
    // Turn 2 answered without calling anything, so its generation is its own span.
    const gen = ofKind(eventsOf(timedSession()), "gen")[0];
    // The step is stamped at +12000 and the call took 900ms, so it began at +11100 — not at +12000.
    assert.equal(gen.at, new Date(1_700_000_011_100).toISOString());
    assert.equal(gen.endedAt, new Date(1_700_000_012_000).toISOString());
    assert.equal(gen.durationMs, 900, "the duration rides along; deriving it from two ISO strings is every consumer's job otherwise");
    assert.equal(gen.seq, 3, "and it points back at the step that produced it");
});

test("timeline: a tool step is ONE event whose phases separate the model, the human and the tool", () => {
    const tool = ofKind(eventsOf(timedSession()), "tool")[0];

    assert.equal(tool.tool, "exec");
    assert.deepEqual(tool.phases, [
        // The model's time comes from the turn's THOUGHT record, which is where the loop puts it — the tool
        // record carries none, so a block built from that record alone would lose this phase entirely.
        { kind: "model", ms: 900 },    // deciding to make the call
        { kind: "wait", ms: 1500 },    // a human at the approval gate — wall clock, but not work
        { kind: "tool", ms: 800 },     // the call itself
    ]);
    assert.equal(tool.durationMs, 3200);
    assert.equal(tool.phases.reduce((n, p) => n + p.ms, 0), tool.durationMs,
        "phases are contiguous from `at`, which is what makes durations lossless");
    // …and the generation is not ALSO drawn on its own, which would report the same seconds twice.
    assert.equal(ofKind(eventsOf(timedSession()), "gen").length, 1, "only turn 2's answer stands alone");
});

test("timeline: a delegated sub-call is its own event, under its step, naming the READER", () => {
    const events = eventsOf(timedSession());
    const sub = ofKind(events, "embed")[0];
    const step = ofKind(events, "tool")[0];

    assert.equal(sub.model, "reader:7b", "the vision reader's cost is attributable, not buried in the driver's step");
    assert.equal(sub.parent, step.id, "lineage: the sub-call belongs to the step that spawned it");
    assert.equal(step.parent, ofKind(events, "run")[0].id, "which in turn belongs to the run");
    assert.deepEqual(sub.cost, { inTokens: 90, outTokens: 8, tokPerSec: 20, genBasis: "wall" });
});

test("timeline: a real model load is its own event — 'not there yet' is not 'slow'", () => {
    const load = ofKind(eventsOf(timedSession()), "load")[0];
    assert.equal(load.durationMs, 4000);
    assert.equal(load.model, "gemma4:31b");

    // A resident model reports a few ms of bookkeeping on EVERY call; drawing those would fill
    // the timeline with loads that never happened.
    const s = timedSession();
    s.steps[0].usage.loadMs = 5;
    assert.equal(ofKind(eventsOf(s), "load").length, 0);
});

test("timeline: an unmeasurable rate is OMITTED, not exported as null", () => {
    const s = timedSession();
    for (const st of s.steps) { delete st.usage?.genMs; delete st.usage?.evalMs; }

    const run = ofKind(eventsOf(s), "run")[0];
    assert.ok(!("tokPerSec" in run.cost), "nothing timed these calls, so there is no rate to report");
    assert.ok(!("genBasis" in run.cost));
    assert.equal(run.cost.inTokens, 220, "the tokens are still exact");
});

test("timeline: a CHAT session gets one too — turns generate, and wait for loads, like anything else", () => {
    const doc = sessionToJson({
        hash: "abc12345", kind: "chat", model: "gemma4:31b", tag: "session",
        createdTs: 1_700_000_000_000, lastTs: 1_700_000_005_000, status: "ok", config: {},
        turns: [{ user: "hi", assistant: "hello", ts: 1_700_000_002_000, status: "ok", usage: timed(5, 3) }],
    });
    // The session's own span first, then the generation inside it. A chat is a `session`, not a `run`:
    // `run` means an agent loop with steps, and the lane draws the two differently, so collapsing them
    // put a "run" band around an ml.chat() (and, more visibly, around an embedding model's calls).
    assert.deepEqual(doc.session.events.map(e => e.kind), ["session", "gen"]);
    assert.equal(doc.session.events[1].durationMs, 900, "a chat turn's generation is timed like any other");
});

test("timeline: a session with nothing timed has no events key at all", () => {
    const s = agentSession();
    for (const st of s.steps) { delete st.usage; delete st.toolMs; delete st.ts; }
    s.createdTs = s.lastTs = 0;
    assert.ok(!("events" in sessionToJson(s).session), "an empty array would read as 'measured, and nothing happened'");
});

test("timeline: in-flight work is EXCLUDED by default — a record of a run is what finished", () => {
    const s = timedSession();
    s.liveTurn = { step: 3, startedTs: 1_700_000_009_000 };
    s.steps.push({ step: 3, seq: 3, ts: 1_700_000_009_500, tool: "click", pending: true });

    const events = eventsOf(s);
    assert.ok(events.every(e => !e.open), "a span whose right edge is 'when the file was written' measures nothing");
    assert.ok(events.every(e => !("elapsedMs" in e)));
});

test("timeline: …and INCLUDED on request, as open events a consumer cannot mistake for measurements", () => {
    // The workbench case: rendering a session's timeline WHILE it runs, which otherwise shows nothing at all
    // during the longest span there is and then a finished block arriving back-dated.
    const s = timedSession();
    s.liveTurn = { step: 3, startedTs: 1_700_000_009_000 };
    s.steps.push({ step: 3, seq: 3, ts: 1_700_000_009_500, tool: "click", pending: true });

    const events = sessionToJson(s, { includeInFlight: true }).session.events;
    const open = events.filter(e => e.open);
    assert.equal(open.length, 3, "the generation, the tool, and the run that contains them");

    for (const e of open) {
        assert.ok(!("endedAt" in e), "it has not ended, so there is no end to report");
        assert.ok(!("durationMs" in e), "that field means a measured length");
        assert.ok(e.elapsedMs >= 0, "how long it has been going, to the document's exportedAt");
    }
    // Finished events in the same document are unaffected — the two are distinguishable per event, not per file.
    assert.ok(events.some(e => !e.open && e.durationMs > 0 && e.endedAt));
});

test("timeline: an open event is not an instant, even though neither has an end", () => {
    // Both spellings lack `endedAt` and they mean opposite things: an instant is a moment with no duration, an
    // open span a duration with no end yet. `open` is what tells them apart.
    const s = timedSession();
    s.liveTurn = { step: 3, startedTs: 1_700_000_009_000 };
    const [live] = sessionToJson(s, { includeInFlight: true }).session.events.filter(e => e.kind === "gen" && e.open);
    assert.equal(live.open, true);
    assert.ok(!("endedAt" in live));
    assert.ok("elapsedMs" in live, "an instant would have neither");
});

test("a session picked up on another page carries its resumes, in order, with what each lost", () => {
    // A resume is neither a step nor a message: it is a fact about the session. A differ that does not know the
    // session moved page reads the divergence that follows as the model behaving differently.
    const doc = sessionToJson(agentSession({
        resumes: [
            { id: "abc12345-r1", ts: 1_700_086_400_000, url: "https://new.example/page", fromUrl: "https://old.example/", afterMs: 86_391_000, dropped: ["the page's state object", "approval grants"] },
            { id: "abc12345-r2", ts: 1_700_172_800_000, url: "https://third.example/", afterMs: 86_400_000, dropped: ["cached fetches"] },
        ],
    }));
    const r = doc.session.resumes;
    assert.equal(r.length, 2);
    assert.equal(r[0].url, "https://new.example/page");
    assert.equal(r[0].fromUrl, "https://old.example/");
    assert.equal(r[0].afterMs, 86_391_000);
    assert.deepEqual(r[0].dropped, ["the page's state object", "approval grants"]);
    assert.equal(r[0].at, new Date(1_700_086_400_000).toISOString());
    // The one with no prior page says nothing rather than inventing one.
    assert.equal("fromUrl" in r[1], false);
    assert.equal(r[1].url, "https://third.example/");
});

test("a session that never moved page says nothing about resumes", () => {
    assert.equal("resumes" in sessionToJson(agentSession()).session, false);
    assert.equal("resumes" in sessionToJson(agentSession({ resumes: [] })).session, false);
});

test("a step's nested asks export with their facts, how each ended and when", () => {
    const asks = [{ id: "a0123456789abcdef01234567", kind: "sh", facts: { argv: ["git", "status"], sandboxed: true }, state: "denied", raisedAt: 1_700_000_002_100, answeredAt: 1_700_000_004_100, note: "not now" }];
    const s = agentSession();
    s.steps[1] = { ...s.steps[1], asks };
    const doc = sessionToJson(s);
    assert.deepEqual(doc.session.steps[1].asks, asks);
    assert.equal(doc.session.steps[0].asks, undefined, "a step that asked nothing carries no field");
});

test("a waiting ask exports without its facts, the one copy the sidebar holds raw; an answered one keeps the kept facts", () => {
    // A waiting ask's facts are the live card's raw ones (sw-asks.ts): an export taken mid-ask must hold no registered value.
    const raw = { argv: ["curl", "-H", "Authorization: Bearer tok-9f8e7d6c5b4a3210"] };
    const asks = [
        { id: "a0123456789abcdef01234567", kind: "sh", facts: raw, state: "pending", raisedAt: 1 },
        { id: "a0123456789abcdef01234568", kind: "sh", facts: { argv: ["ls"] }, state: "denied", raisedAt: 1, answeredAt: 2 },
    ];
    const s = agentSession();
    s.steps[1] = { ...s.steps[1], asks };
    const out = sessionToJson(s).session.steps[1].asks;
    assert.doesNotMatch(JSON.stringify(out), /tok-9f8e7d6c5b4a3210/);
    assert.deepEqual(out[0], { ...asks[0], facts: { withheld: "the ask is waiting for the person; its facts are exported once it is answered" } });
    assert.deepEqual(out[1], asks[1], "an answered ask is exported as it is");
    assert.equal(asks[0].facts, raw, "the session itself is not changed");
});

test("an allowed ask's outcome exports verbatim: the sandbox the host applied and the protected names that changed", () => {
    const outcome = { ran: "host-sandbox", envelope: { write: "today", exec: "any" }, asked: { write: "roots", exec: "program-only" },
        protectedChanged: [{ root: "/w", name: ".envrc", change: "created" }], protectedChangedTruncated: true };
    const asks = [{ id: "a0123456789abcdef01234567", kind: "sh", facts: { argv: ["npm", "install"] }, state: "allowed", raisedAt: 1, answeredAt: 2, outcome }];
    const s = agentSession();
    s.steps[1] = { ...s.steps[1], asks };
    assert.deepEqual(sessionToJson(s).session.steps[1].asks[0].outcome, outcome);
});

test("a step's ml.sh span exports the held files it carries, verbatim", () => {
    const shCalls = [{ program: "ls", durationMs: 4, unasked: { by: "default", argv: ["ls"], hiddenSecrets: ["/w/.env"], outcome: { ran: "host-sandbox", envelope: null, protectedChanged: null } } }];
    const s = agentSession();
    s.steps[1] = { ...s.steps[1], shCalls };
    assert.deepEqual(sessionToJson(s).session.steps[1].shCalls[0].unasked.hiddenSecrets, ["/w/.env"]);
});

test("a step's ml.sh calls export verbatim, a call no one was asked about with what allowed it and the argv the host got", () => {
    const shCalls = [{ program: "ls", durationMs: 4, unasked: { by: "default", argv: ["ls", "-la"], outcome: { ran: "host-sandbox", envelope: null, protectedChanged: null } } }];
    const s = agentSession();
    s.steps[1] = { ...s.steps[1], shCalls };
    const doc = sessionToJson(s);
    assert.deepEqual(doc.session.steps[1].shCalls, shCalls);
    assert.equal(doc.session.steps[0].shCalls, undefined, "a step that made no call carries no field");
});


// --- a step's `cell` (docs/spec/CELL_FACTS.md) ---

test("a step's `cell` reaches the JSON export unchanged", () => {
    const cell = { lang: "python", ran: "outside", class: "B", why: { kind: "not-in-dialect", name: "os" }, wire: [{ member: "ml.fetch", calls: 2 }], marked: true };
    const s = agentSession();
    s.steps[1] = { ...s.steps[1], cell };
    assert.deepEqual(sessionToJson(s).session.steps[1].cell, cell);
});

test("UPGRADE: a step stored before `cell` existed exports with no `cell` key (absent is unknown)", () => {
    const doc = sessionToJson(agentSession());
    for (const st of doc.session.steps) assert.equal("cell" in st && st.cell !== undefined, false);
    assert.doesNotMatch(JSON.stringify(doc), /"cell"/);
});

// --- a chat turn's tool calls carry their turn ---

const chatWithStep = () => ({
    hash: "def", kind: undefined, model: "m", tag: "session", createdTs: 1000, lastTs: 3000, status: "ok", config: { save: true },
    turns: [{ id: "def-1", ts: 2000, user: "hi", images: null, assistant: "hello", model: "m", status: "ok" }],
    steps: [{ step: 1, seq: 1, turn: "def-1", ts: 2100, tool: "read_pages", arguments: { file: "a.pdf", pages: "3" }, result: "text" }],
});

test("a step's `turn` is written through to its JSON row, and a step with none writes none", () => {
    const withTurn = sessionToJson({ ...agentSession(), steps: [{ step: 1, seq: 1, turn: "abc-1", ts: 1_700_000_001_000, tool: "read_pages", arguments: {}, result: "r" }] });
    assert.equal(withTurn.session.steps[0].turn, "abc-1");
    const without = sessionToJson(agentSession());
    assert.ok(without.session.steps.every((s) => s.turn === undefined));
});

// A chat's tool calls reach the JSON export with their `turn`, as the Markdown export writes them: the export carries
// what the MODEL saw (AGENTS.md). A chat with no calls keeps no `steps` key (the test above).
test("a chat's JSON export carries its tool calls, each with its `turn`", () => {
    const doc = sessionToJson(chatWithStep());
    assert.ok(Array.isArray(doc.session.steps), "a chat that made calls exports them");
    assert.equal(doc.session.steps.length, 1);
    assert.equal(doc.session.steps[0].turn, "def-1");
    assert.equal(doc.session.steps[0].result, "text");
});

// --- a resume with no tab: the divider's `url` is absent (TABLESS_RUN.md, "Resuming with no page") ---

test("UPGRADE: a resume with no tab carries no `url`, beside an old one that does", () => {
    const doc = sessionToJson(agentSession({
        resumes: [
            { id: "abc12345-r1", ts: 1_700_086_400_000, url: "https://new.example/page", afterMs: 1000, dropped: ["approval grants"] },
            { id: "abc12345-r2", ts: 1_700_172_800_000, fromUrl: "https://new.example/page", afterMs: 2000, dropped: ["approval grants"] },
        ],
    }));
    const r = doc.session.resumes;
    assert.equal(r[0].url, "https://new.example/page");
    assert.equal("url" in r[1], false, "no page is named for a resume with no tab");
    assert.equal(r[1].fromUrl, "https://new.example/page");
});

// --- a call the run was stopped on, and the calls of its reply that never started ---

test("resumeResult and neverStarted reach the JSON export; absent, they are not keys", () => {
    const s = agentSession();
    s.steps[1] = { ...s.steps[1], result: "cut", resumeResult: true, neverStarted: ["fetch_url", "<img src=x>"] };
    s.steps.splice(2, 0, { step: 2, ts: 1_700_000_002_500, neverStarted: ["exec"] });
    const steps = sessionToJson(s).session.steps;
    assert.equal(steps[1].resumeResult, true);
    assert.deepEqual(steps[1].neverStarted, ["fetch_url", "<img src=x>"]);
    assert.deepEqual(steps[2].neverStarted, ["exec"]);
    assert.equal("tool" in steps[2], false);
    assert.doesNotMatch(JSON.stringify(sessionToJson(agentSession())), /resumeResult|neverStarted/);
});
