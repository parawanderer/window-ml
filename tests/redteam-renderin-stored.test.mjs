// redteam-renderin-stored.test.mjs — RED TEAM (e4): a registered value the PAGE supplied must not survive in a
// step's In render (`renderIn`) — the pretty view a person reads, the step the sidebar keeps, and both exports.
// renderOut has crossed the stored scrub since the exec-out work; renderIn has not, so an element's label, a typed
// value, a hoisted table row or a fetched page's text travels in it raw.
//
// The three emissions a step's In passes (small-fixes, 2026-11-30): the pending START (agent-loop.ts `preIn`, which
// sw-run-host's `sendTool` computes with `renderOnly`), the DONE (`tr.renderIn`, which also covers the panel's
// carry-over at debug-reducer.ts:264 — a DONE with no In keeps the START's, so a scrubbed START covers it), and the
// approval card, which calls the same scrub on its own copy. The exports are sessionToJson (export-json.ts:352) and
// serializeSession (export.ts:675).
//
// Every row fails while renderIn reaches the store as the tool built it, and passes once it is scrubbed exactly as
// renderOut is. The scrub is `forStored`: plain `[REDACTED:<NAME>]` markers, no cuts, and a field the scrub cannot
// read is DROPPED rather than kept raw.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const T = { timeout: 20000 };

const VALUE = "REALSECRET-4b1d-77";
const NAME = "PLUG_PASSWORD";
const MARK = `[REDACTED:${NAME}]`;
/** No text a person's log or export gets may hold the value, or any front of it long enough to mean something. */
const leaks = (s) => typeof s === "string" && (s.includes(VALUE) || s.includes(VALUE.slice(0, 6)));

// The worker's chrome, as much of it as the scrub, the registry and the panel's exports read.
const sync = { chatUrl: "http://host/api/chat/completions", apiKey: "sk-test-config-key" };
globalThis.chrome = {
    runtime: { id: "ext-id", lastError: undefined, onMessage: { addListener() {} }, getURL: (p) => p },
    storage: {
        local: { get: async (d) => ({ ...(d ?? {}) }), set: async () => {}, remove: async () => {} },
        sync: { get: async (d) => ({ ...(d ?? {}), ...sync }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        onChanged: { listeners: [], addListener(f) { this.listeners.push(f); } },
    },
};
const { _setRegistryForTest } = await import("../src/sw/sw-secret-registry.ts");
const { forStored, forModel, forLive, forPerson } = await import("../src/sw/sw-scrub.ts");
const { runAgentLoop } = await import("../src/agent/agent-loop.ts");
const { sessionToJson } = await import("../src/sidebar/export/export-json.ts");
await import("./stub-css.mjs");   // export.ts imports the panel's CSS
const { serializeSession } = await import("../src/sidebar/export/export.ts");

_setRegistryForTest([{ name: NAME, value: VALUE }]);

/**
 * One worker-hosted step, driven through the real loop: `preIn` is what the host answers `renderFor` with (the
 * pending START's In), `doneIn` what the tool returns (the DONE's In).
 * @param {{ preIn?: object, doneIn?: object, scrub?: Function }} opts
 * @returns the START and the DONE events the loop emitted
 */
async function runOne({ preIn, doneIn, scrub = forStored } = {}) {
    const emits = [];
    let turn = 0;
    await runAgentLoop("go", { tools: [{ name: "probe" }], maxSteps: () => 3, runHash: "abc12345" }, {
        callModel: async () => (turn++ === 0 ? { content: "", tool_calls: [{ id: "c1", name: "probe", arguments: { js: "1" } }] } : { content: "done", tool_calls: [] }),
        approve: async () => true, autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        ...(preIn ? { renderFor: async () => preIn } : {}),
        runTool: async () => ({ result: "ok", ...(doneIn ? { renderIn: doneIn } : {}) }),
        pushToolResult: (m, call, content) => m.push({ role: "tool", tool_call_id: call.id, content }),
        emit: (ev) => emits.push(ev),
        forModel: async (_n, r) => (await forModel(r)).text,
        scrubText: (t, live) => (live ? forLive(t) : forPerson(t)),
        scrubStored: scrub,
    });
    return {
        start: emits.find((e) => e.pending === true && e.tool === "probe"),
        done: emits.find((e) => e.tool === "probe" && e.result != null),
    };
}

/**
 * Every In field of every RenderDescriptor member that can carry text the PAGE supplied, with the value planted in
 * it. Enumerated by the union's members, not sampled: a member added later that takes page text needs its own line
 * here, and the field-name list is the audit.
 */
const IN_FIELDS = [
    ["action.target — a clicked element's accessible name", (v) => ({ type: "action", verb: "Click", kind: "button", target: v, selector: "#buy" })],
    ["action.input — a value being typed", (v) => ({ type: "action", verb: "Type", kind: "field", target: "#q", input: v })],
    ["action.ask — a page's text put as the reader's question", (v) => ({ type: "action", verb: "Ask", ask: `What is ${v}?` })],
    ["action.askBody — the RAW fetched content given to the reader", (v) => ({ type: "action", verb: "Ask", ask: "q", askBody: `page says ${v}` })],
    ["action.pipe — the model's pipeline over the fetched text", (v) => ({ type: "action", verb: "Fetch", pipe: `grep ${v}` })],
    ["action.attempts[].url — a page-named alternate URL", (v) => ({ type: "action", verb: "Fetch", attempts: [{ strategy: "declared", url: `http://p/${v}`, outcome: "hit" }], resolvedBy: "declared" })],
    ["action.attempts[].note — a rung's own explanation", (v) => ({ type: "action", verb: "Fetch", attempts: [{ strategy: "convert", url: "http://p/", outcome: "hit", note: `named ${v}` }] })],
    ["elements.items[].text — an element's text", (v) => ({ type: "elements", items: [{ path: "div > span", text: v }] })],
    ["elements.items[].path — a DOM path carrying an attribute", (v) => ({ type: "elements", items: [{ path: `#${v}` }] })],
    ["code.text — the source, page text pasted into it", (v) => ({ type: "code", text: `const x = ${JSON.stringify(v)}` })],
    ["code.note", (v) => ({ type: "code", text: "x", note: `read from ${v}` })],
    ["code.revision.before — the earlier source", (v) => ({ type: "code", text: "x", revision: { ref: "r1", tool: "exec", before: `return ${JSON.stringify(v)}`, claim: "c" } })],
    ["code.rules[].source", (v) => ({ type: "code", text: "x", rules: [{ effect: "e", source: `if (u === ${JSON.stringify(v)})`, note: "n" }] })],
    ["python-in.code — the cell's source", (v) => ({ type: "python-in", mode: "script", code: `q = ${JSON.stringify(v)}` })],
    ["python-in.tables[].rows — hoisted page rows", (v) => ({ type: "python-in", mode: "script", code: "x = 1", tables: [{ name: "t", source: "page", columns: ["a"], rows: [[v]] }] })],
    ["python-in.tables[].columns — hoisted page column names", (v) => ({ type: "python-in", mode: "script", code: "x = 1", tables: [{ name: "t", source: "page", columns: [v] }] })],
    ["python-in.revision.before", (v) => ({ type: "python-in", mode: "script", code: "x", revision: { ref: "r1", tool: "python_exec", before: `q = ${JSON.stringify(v)}`, claim: "c" } })],
    ["table.columns — a page table's header", (v) => ({ type: "table", columns: [v], rows: [["1"]] })],
    ["table.rows — a page table's cells", (v) => ({ type: "table", columns: ["a"], rows: [[v]] })],
    ["keyval.pairs — a page's key/value read", (v) => ({ type: "keyval", pairs: [[v, v]] })],
    ["locate.picked — the page's role/name", (v) => ({ type: "locate", mode: "marks", model: "m", substeps: [], picked: `button "${v}"` })],
    ["locate.substeps[].prompt — the crop's prompt over page text", (v) => ({ type: "locate", mode: "marks", model: "m", substeps: [{ label: "pick", prompt: `which is ${v}?` }], picked: "button" })],
    ["locate.substeps[].output — the reader's reply", (v) => ({ type: "locate", mode: "marks", model: "m", substeps: [{ label: "pick", output: `it is ${v}` }], picked: "button" })],
    ["look.output — a delegated reader's text", (v) => ({ type: "look", image: "data:image/png;base64,AAAA", output: `shows ${v}` })],
    ["look.prompt — what the reader was asked over the crop", (v) => ({ type: "look", image: "data:image/png;base64,AAAA", output: "o", prompt: `read ${v}` })],
    ["look.label", (v) => ({ type: "look", image: "data:image/png;base64,AAAA", output: "o", label: v })],
    ["setting.why — the model's reason", (v) => ({ type: "setting", key: "model", name: "Model", class: "ordinary", from: "a", to: "b", why: `because ${v}`, synced: false })],
    ["setting.from/to — the config values shown in full", (v) => ({ type: "setting", key: "server", name: "Server", class: "ordinary", from: `http://${v}/`, to: `http://${v}:8080/`, synced: false })],
    ["packages.request.name — the requested package, echoed", (v) => ({ type: "packages", ecosystem: "pypi", request: { name: v }, verdict: { ok: false, reason: "not-on-index", at: "x" } })],
    ["packages.verdict.at — the index's own text in a refusal", (v) => ({ type: "packages", ecosystem: "pypi", request: { name: "x" }, verdict: { ok: false, reason: "not-on-index", at: `project ${v}` } })],
    ["image.label — a screenshot's caption", (v) => ({ type: "image", src: "data:image/png;base64,AAAA", label: v })],
];

/** What a stored step must look like after the scrub: no value, the marker where it stood. */
function assertScrubbed(desc, label, where) {
    const text = JSON.stringify(desc);
    assert.ok(!leaks(text), `${label} (${where}): the value survives — ${text.slice(0, 300)}`);
    assert.ok(text.includes(MARK), `${label} (${where}): the value is replaced, not merely dropped — ${text.slice(0, 300)}`);
}

// --- the START and the DONE ------------------------------------------------------------------------------------

test("every In field that can hold page text is scrubbed at the pending START and at the DONE", T, async () => {
    for (const [label, make] of IN_FIELDS) {
        const { start, done } = await runOne({ preIn: make(VALUE), doneIn: make(VALUE) });
        assert.ok(start, `${label}: the pending START was emitted`);
        assertScrubbed(start.renderIn, label, "START");
        assert.ok(done, `${label}: the DONE was emitted`);
        assertScrubbed(done.renderIn, label, "DONE");
    }
});

test("a START In of a kind this build cannot draw is still scrubbed, not passed through", async () => {
    // A future member the loop has never heard of: it carries strings, so it crosses the scrub the same way.
    const odd = { type: "future", title: `t ${VALUE}`, nested: { deep: [VALUE] } };
    const { start } = await runOne({ preIn: odd });
    assertScrubbed(start.renderIn, "an unknown member", "START");
});

// --- the panel's carry-over, and the approval card ------------------------------------------------------------

test("a DONE with no In keeps the START's SCRUBBED In — the panel's carry-over cannot resurrect the value", async () => {
    const { start, done } = await runOne({ preIn: { type: "action", verb: "Click", target: VALUE } });
    assertScrubbed(start.renderIn, "carry-over", "START");
    // debug-reducer.ts:264 merges `renderIn: step.renderIn ?? steps[i].renderIn`; the DONE carries none, so the
    // stored row is the START's — which is already scrubbed.
    const merged = { renderIn: done.renderIn ?? start.renderIn };
    assertScrubbed(merged.renderIn, "carry-over", "stored row");
});

test("a scrub that fails drops the In rather than keeping it raw", async () => {
    const scrub = async () => { throw new Error("the registry is gone"); };
    const { start, done } = await runOne({ preIn: { type: "action", target: VALUE }, doneIn: { type: "action", target: VALUE }, scrub });
    assert.ok(!leaks(JSON.stringify(start.renderIn ?? null)), `START: ${JSON.stringify(start.renderIn)}`);
    assert.equal(done.renderIn, undefined, "a DONE In the scrub could not read is absent, never raw");
});

// --- both exports ----------------------------------------------------------------------------------------------

/** One stored session holding the step the loop emitted. */
function sessionWithStep({ renderIn }) {
    return { hash: "abc12345", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok", config: {}, turns: [], task: "go", maxSteps: 3,
        steps: [{ step: 1, seq: 1, ts: 1, tool: "probe", arguments: { js: "1" }, result: "ok", renderIn }],
        answers: [], summary: "" };
}

test("neither export of the stored step holds the value: sessionToJson and the Markdown export", T, async () => {
    const { start, done } = await runOne({ preIn: { type: "action", verb: "Click", target: VALUE }, doneIn: { type: "elements", items: [{ path: "div", text: VALUE }] } });
    const session = sessionWithStep({ renderIn: done.renderIn ?? start.renderIn });
    const json = JSON.stringify(sessionToJson(session));
    assert.ok(!leaks(json), `the JSON export (json.session.steps): ${json.slice(0, 400)}`);
    assert.ok(json.includes(MARK), "the JSON export says what was cut");
    const { md } = serializeSession(session);
    assert.ok(!leaks(md), `the Markdown export: ${md.slice(0, 400)}`);
});

// --- the upgrade: what was stored before this keeps its raw In -------------------------------------------------

test("UPGRADE a step stored before the fix keeps its raw In; a step the loop emits now is scrubbed", T, async () => {
    // The stated limit: nothing re-scrubs a stored session, so an old row reads as it was written.
    const old = sessionWithStep({ renderIn: { type: "action", verb: "Click", target: VALUE } });
    assert.ok(JSON.stringify(sessionToJson(old)).includes(VALUE), "an old step stays as stored");
    // New rows cannot be made that way: the loop hands the panel a scrubbed In.
    const { start, done } = await runOne({ preIn: { type: "action", verb: "Click", target: VALUE }, doneIn: { type: "action", verb: "Click", target: VALUE } });
    assertScrubbed(start.renderIn, "upgrade", "START");
    assertScrubbed(done.renderIn, "upgrade", "DONE");
});
