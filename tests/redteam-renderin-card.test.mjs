// redteam-renderin-card.test.mjs — RED TEAM (e4): the APPROVAL CARD's own In emission. A step's In has three
// emissions (small-fixes, 2026-11-30): the loop's pending START (`preIn`), its DONE (`tr.renderIn`), and the card,
// which sw-run-host builds ITSELF — `sendTool({ renderOnly: true })` to the page, whose `render` (builtin-tools.ts
// click → `actionRender`) draws the element it is about to act on. The card does not reuse the loop's preIn, so a
// START scrubbed by the loop says nothing about it. This file drives that path in the real worker: a gated call on
// an element whose label is the registered value, the person DENIES it, and nothing the card drew, the panel keeps,
// or either export writes holds the value.
//
// The page's answer to `renderOnly` is played by `onRender` (there is no DOM in this harness); the descriptor is the
// shape `actionRender` returns — a `target` naming the element, with the element's label in it. Everything after the
// answer is the real bundle: the gate, the scrub, the store, the panel's reducer, both exports.
//
// Fails while the card emits its In unscrubbed (c096f775) and passes once it is scrubbed exactly as renderOut is
// (`forStored`: `[REDACTED:<NAME>]` markers, a field the scrub cannot read dropped rather than kept raw).

import { test } from "node:test";
import assert from "node:assert/strict";
import { runOn } from "./isolated-harness.mjs";

const T = { timeout: 60000 };

const VALUE = "REALSECRET-4b1d-77";
const NAME = "PLUG_PASSWORD";
const MARK = `[REDACTED:${NAME}]`;
/** No text a person's card, log or export gets may hold the value, or any front of it long enough to mean something. */
const leaks = (s) => typeof s === "string" && (s.includes(VALUE) || s.includes(VALUE.slice(0, 6)));

// The panel's own reducer and exports: what a person reads back after the run, from the events the worker sent.
const { onDebug } = await import("../src/sidebar/debug-reducer.ts");
const { sessionMap } = await import("../src/sidebar/store.ts");
await import("./stub-css.mjs");   // export.ts imports the panel's CSS
const { sessionToJson } = await import("../src/sidebar/export/export-json.ts");
const { serializeSession } = await import("../src/sidebar/export/export.ts");

/** The card's In as the page draws it for a click on the element labelled with the value. */
const CARD_IN = { type: "action", verb: "Click", kind: "button", target: VALUE, selector: "#plug" };

test("a denied gated call: the card's In, the stored step and both exports hold the marker, never the value", T, async () => {
    const events = [];
    const { hash } = await runOn("none", [{ name: "click", args: { selector: "#plug" } }], {
        fetches: [],
        localExtra: { ml_secret_registry: [{ name: NAME, value: VALUE }] },
        onRender: () => ({ renderIn: CARD_IN }),          // the page's `render` output (actionRender)
        onStep: (_bg, ev) => events.push(ev),
        onApproval: () => false,                           // the person says no
    });

    // 1. The card's own emission, the step every surface draws approve/deny from.
    const card = events.find((e) => e.tool === "click" && e.awaitingApproval === true);
    assert.ok(card, `the card's awaiting-approval step was emitted; got ${JSON.stringify(events.map((e) => [e.tool, e.awaitingApproval, e.approval]))}`);
    const shown = JSON.stringify(card.renderIn ?? null);
    assert.ok(!leaks(shown), `the card's In holds the value — ${shown.slice(0, 400)}`);
    assert.ok(shown.includes(MARK), `the card's In says what was cut — ${shown.slice(0, 400)}`);

    // 2. The denial, and a DONE that carries no In of its own: the reducer's carry-over keeps the card's.
    const denied = events.find((e) => e.tool === "click" && e.approval === "denied");
    assert.ok(denied, "the denial was emitted");
    assert.equal(denied.renderIn, undefined, "the DONE after a denial has no In (the tool never ran)");

    // 3. The stored step, through the panel's REAL reducer, in the order the surfaces get them.
    onDebug({ kind: "agent", id: hash, ts: 1, session: { hash }, task: "probe", model: "m", maxSteps: 80 });
    for (const ev of events) onDebug(ev);
    const stored = sessionMap.get(hash);
    assert.ok(stored, "the panel stored the session");
    const step = (stored.steps || []).find((s) => s.tool === "click");
    assert.ok(step, "the panel stored the step");
    const kept = JSON.stringify(step.renderIn ?? null);
    assert.ok(!leaks(kept), `the stored step's In holds the value — ${kept.slice(0, 400)}`);
    assert.ok(kept.includes(MARK), `the stored step's In says what was cut — ${kept.slice(0, 400)}`);

    // 4. Both exports of what was stored.
    const json = JSON.stringify(sessionToJson(stored));
    assert.ok(!leaks(json), `the JSON export holds the value — ${json.slice(0, 400)}`);
    const { md } = serializeSession(stored);
    assert.ok(!leaks(md), `the Markdown export holds the value — ${md.slice(0, 400)}`);
});
