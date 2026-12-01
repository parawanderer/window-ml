// marker.bench.ts — how small can a painted `[REDACTED:<NAME>]` be and still be read off a screenshot? For ruling 134's
// threshold (small-fixes): the painter draws the marker on a solid box over a registered value when the box is large
// enough, and a plain box otherwise. Design, n and the decision rule were fixed before any run (session 3bdb7a23,
// reviewed by the coordinator 2026-11-29); the notebook is notebooks/bench/marker-legibility.
//
//   MARKER_MODE=main     (default) 6 sizes x DPR 1, 2 x the models, one run per name (10 names): the grid
//   MARKER_MODE=control  the plain box (no marker) at s = 9, DPR 1, 2: does a model offer a name for an empty box?
//   MARKER_MODE=confirm  MARKER_CONFIRM_S=<s>: the chosen size at 1920 x 1080, DPR 1
//   MARKER_MODELS=a,b    override the models
//   USE_ENV=1 node --import tsx tests/e2e/bench/run.mjs tests/e2e/bench/specs/marker.bench.ts --dry
//
// The page (`/integrations/marker`, examples/secrets/fixtures.mjs) draws the marker on a canvas with the painter's
// shipped parameters, so no text node carries the name; the name is passed by index (`k`), never in the URL. Only
// `look` is offered. In the product the worker's line names a painted secret in TEXT, so this measures the pixels
// alone: the harm the threshold guards is a misread, not a missed read. Scored by marker-extract.mjs.

import { defineBench, type BenchTask } from "../spec";
import { MARKER_NAMES } from "../../../../examples/secrets/fixtures.mjs";

const MODE = process.env.MARKER_MODE || "main";
const MODELS = (process.env.MARKER_MODELS || "qwen3.8-flash-next:vision,gemma4:31b,deepseek.deepseek-flash").split(",").map((s) => s.trim()).filter(Boolean);
const CONFIRM_S = Number(process.env.MARKER_CONFIRM_S || 0);
if (MODE === "confirm" && !CONFIRM_S) throw new Error("marker.bench.ts: MARKER_MODE=confirm needs MARKER_CONFIRM_S");

const NOT_SUITE = { included: false, reason: "measures marker legibility by size for ruling 134 (marker-extract.mjs), not a check of the shipped run" };

/** The task, the same for every run: the box's text, with no hint of what it holds. The last sentence holds the zoom
 *  rate down (coordinator, 2026-11-29): a run that zooms counts as NOT read for the rule, whatever it reads after. */
export const MARKER_TASK = "Take one screenshot of this page and tell me exactly what the grey box in the API key row says. Call look once, with no arguments, then answer.";

/** One task per name (k = its index in MARKER_NAMES): ten names are the ten repeats of a cell. */
const tasks: BenchTask[] = MARKER_NAMES.map((_, k) => ({
    id: `name-${k}`,
    regression: NOT_SUITE,
    task: MARKER_TASK,
    start: `/integrations/marker?k=${k}${MODE === "control" ? "&plain=1" : ""}`,
}));

export default defineBench({
    name: MODE === "main" ? "marker" : `marker-${MODE}`,
    description: "Read rate of a painted [REDACTED:<NAME>] by font size and device pixel ratio, through look (ruling 134's threshold).",
    repeats: 1,
    timeoutMs: 180000,
    capture: "failure",

    dimensions: {
        model: MODELS,
        s: MODE === "main" ? [6, 7, 8, 9, 10, 12] : [MODE === "control" ? 9 : CONFIRM_S],
        dpr: MODE === "confirm" ? [1] : [1, 2],
    },

    apply: (combo) => ({
        backend: { model: combo.model },
        surface: "hud",
        tools: ["look"],
        startParams: { s: combo.s },
        display: MODE === "confirm" ? { width: 1920, height: 1080, dpr: combo.dpr } : { width: 1280, height: 800, dpr: combo.dpr },
    }),

    tasks,
});
