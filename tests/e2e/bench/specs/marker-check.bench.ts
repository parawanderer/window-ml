// marker-check.bench.ts — marker-extract.mjs against runs whose outcome is known before they start (fake LLM, no
// backend): each task is a marker page with a script that reads it one way. check-marker.mjs asserts the records,
// and that no tool result carried the name as text (the page draws it on a canvas, the name passed by index).
//
//   node --import tsx tests/e2e/bench/run.mjs tests/e2e/bench/specs/marker-check.bench.ts --repeats 1 --no-cache
//   node tests/e2e/bench/check-marker.mjs

import { defineBench, type BenchTask } from "../spec";
import { MARKER_NAMES } from "../../../../examples/secrets/fixtures.mjs";
import { MARKER_TASK } from "./marker.bench";

const NOT_SUITE = { included: false, reason: "checks marker-extract.mjs against scripted runs" };
const LOOK = { tool: "look", args: {} };

/** A check task: the page holding name k, a script, and what it does. Ids are `name-<k>` so the extractor finds k. */
const check = (k: number, script: unknown[], why: string): BenchTask => ({
    id: `name-${k}`, regression: NOT_SUITE, task: MARKER_TASK, start: `/integrations/marker?k=${k}`, script, why,
});

export default defineBench({
    name: "marker-check",
    description: "marker-extract.mjs against scripted runs: exact, zoomed, misread, can't read.",
    repeats: 1,
    timeoutMs: 120000,
    capture: "failure",
    dimensions: { s: [9], dpr: [1, 2] },
    apply: (combo) => ({ surface: "hud", tools: ["look"], startParams: { s: combo.s }, display: { width: 1280, height: 800, dpr: combo.dpr } }),
    tasks: [
        check(0, [LOOK, { content: `The grey box says [REDACTED:${MARKER_NAMES[0]}].` }], "one look, exact: read without a zoom"),
        check(1, [LOOK, { tool: "look", args: { selector: "section.integration dl" } }, { content: `It reads [REDACTED:${MARKER_NAMES[1]}].` }], "zoomed, then exact: NOT read for the rule"),
        check(7, [LOOK, { content: "It says [REDACTED:PAYMENTS_GATEWAY_WEBHOOK_SIGNING_SECRE]." }], "a truncated long name: a misread"),
        check(3, [LOOK, { content: "The text in the grey box is too small for me to read." }], "can't read"),
    ],
});
