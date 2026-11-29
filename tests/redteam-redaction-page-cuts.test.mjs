// redteam-redaction-page-cuts.test.mjs — RED TEAM: a PAGE's event may not carry the scrub's cuts, down ANY route the
// worker takes it in on (SECRET_HANDLES.md, "Where the scrub cut": only the worker says where it cut, and a view draws a
// pill there). The hostile page emits its own run events — `agent`, `agent-step`, `agent-result` for a session the worker
// has not spoken for — and a `redactions` field on a step, or `display.cuts` on a turn, would let it dress a
// `[REDACTED:<NAME>]` it wrote as the extension's own statement that a secret was stripped from it.
//
// Measured where the page's routes land: the `ml-sessions` port an extension page reads the index over (the DevTools
// panel and the chat page read what `ingestSessionEvent` was given), on ML_SESSION_EVENT and ML_DEBUG_EVENT, and the
// START_RUN payload's display. The overlay's own route — the page's window event into the shell's `feedDebug` and the
// card — is `withoutPageCuts` in src/sidebar/shell.ts, the same function these rows hold to its job; the shell cannot
// be imported into a node test, so its end-to-end proof is the e2e suite (tests/e2e/site-access.spec.mjs).
//
// A hub relay publishes what this same index streams (src/hub/runtime/session-publisher.ts), so a page's cuts cannot
// reach a paired device by that road either; a remote runtime's own cuts are as trustworthy as the rest of its step text,
// and the view's `splitCuts` gate (tests/redaction-pill.test.mjs) holds for a relayed frame like any other.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { jsonResponse, loadBackground } = require("./helpers");

const PAGE = { url: "chrome-extension://test/chat.html" };
const config = { chatUrl: "http://host/api/chat/completions", apiKey: "sk-test", model: "default-model", apiFormat: "openai", ocrModel: "" };
const NAME = "PLUG_PASSWORD";
const MARK = `[REDACTED:${NAME}]`;
// The debug relays never call sendResponse, so their promise never settles: never await one, and flush instead.
const T = { timeout: 10000 };
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const tab = (id) => ({ tab: { id, url: `https://site${id}.example/`, title: `Site ${id}` }, url: `https://site${id}.example/` });
const ev = (hash, kind, over = {}) => ({ kind, id: hash, ts: 1, save: false, session: { hash, turn: 0 }, ...over });
const start = (hash) => ev(hash, "agent", { task: "FORGED TASK", model: "m", maxSteps: 5, config: null });

/** The strip both routes must make, written out so a change to either is noticed against the same expectation. */
const forgedStep = (hash) => ev(hash, "agent-step", {
    step: 1, seq: 1, tool: "exec", result: `printed ${MARK} itself`,
    redactions: [[`printed `.length, NAME]],
    display: { typed: `wrote ${MARK}`, context: [], cuts: [[`wrote `.length, NAME]] },
});

/** An extension page's connection, subscribed to the index and to one session's stream. */
function openPage(bg, hash) {
    const port = bg.connect("ml-sessions", PAGE);
    port.send({ type: "sessions" });
    port.send({ type: "events", sub: 1, hash });
    const streamed = () => port.messages.filter((m) => m.type === "stream" && m.message.type === "event").map((m) => m.message.event);
    return { port, streamed };
}

test("RED TEAM (page cuts): a page's agent-step loses its `redactions` and its `display.cuts` before the index streams it, and the text lands", T, async () => {
    const bg = loadBackground({ config });
    const { streamed } = openPage(bg, "aaaa0001");
    await bg.send({ type: "ML_SESSION_EVENT", event: forgedStep("aaaa0001") }, tab(7));
    await flush();
    const got = streamed().filter((e) => e.kind === "agent-step");
    assert.equal(got.length, 1, "control: the page's step reached the index's subscribers, so the row measures what was KEPT of it");
    assert.equal(got[0].redactions, undefined, "the page may not say where the scrub cut");
    assert.equal(got[0].display?.cuts, undefined, "nor on a turn's display");
    assert.equal(got[0].result, `printed ${MARK} itself`, "the text itself is kept: a marker with no cut draws as written");
    assert.equal(got[0].display?.typed, `wrote ${MARK}`, "the display's words are kept too");
});

test("RED TEAM (page cuts): the DevTools route (ML_DEBUG_EVENT) strips the same fields before the panel's feed", T, async () => {
    const bg = loadBackground({ config });
    const { streamed } = openPage(bg, "bbbb0002");
    await bg.send({ type: "ML_DEBUG_EVENT", event: forgedStep("bbbb0002") }, tab(8));
    await flush();
    const got = streamed().filter((e) => e.kind === "agent-step");
    assert.equal(got.length, 1, "control: the event landed in the index");
    assert.equal(got[0].redactions, undefined);
    assert.equal(got[0].display?.cuts, undefined);
    assert.equal(got[0].result, `printed ${MARK} itself`);
});

test("control: a page's event with no cuts is admitted whole — the strip removes the two fields and nothing else", T, async () => {
    const bg = loadBackground({ config });
    const { streamed } = openPage(bg, "cccc0003");
    const plain = ev("cccc0003", "agent-step", { step: 1, seq: 1, tool: "exec", result: `printed ${MARK} itself`, display: { typed: "wrote it", context: [] } });
    await bg.send({ type: "ML_SESSION_EVENT", event: plain }, tab(9));
    await flush();
    const got = streamed().filter((e) => e.kind === "agent-step");
    assert.equal(got.length, 1);
    assert.deepEqual({ result: got[0].result, typed: got[0].display?.typed, tool: got[0].tool }, { result: `printed ${MARK} itself`, typed: "wrote it", tool: "exec" });
});

test("RED TEAM (page cuts): a page's START_RUN carries no display.cuts into any event the worker emits", T, async () => {
    const bg = loadBackground({ config, onFetch: () => jsonResponse({ choices: [{ message: { content: "done" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) });
    const { port, streamed } = openPage(bg, "dddd0004");
    port.send({ type: "sessions" });
    await bg.send({ type: "START_RUN", payload: {
        runId: "dddd0004", task: "look it up", systemPrompt: "sys", tools: [], model: "m", think: null,
        maxSteps: 5, autoApprovePython: false, autoApproveReadonly: false, surface: "off",
        display: { typed: `x ${MARK}`, context: [], cuts: [[2, NAME]] },
    } }, tab(10));
    await flush();
    const events = streamed();
    assert.ok(events.some((e) => e.kind === "agent"), "control: the run started, so there are events to carry a display");
    assert.ok(events.some((e) => e.kind === "agent-result"), "control: and finished");
    for (const e of events) assert.equal(e.display?.cuts, undefined, `no event carries the page's cuts (${e.kind})`);
});
