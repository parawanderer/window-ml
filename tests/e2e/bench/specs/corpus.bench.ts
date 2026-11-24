// corpus.bench.ts — the table-work corpus: 32 tasks that load attached CSVs and operate on them (examples/corpus/tables.mjs),
// run from the HUD so each run is the worker's, its Python is worker-hosted, and the files are at /files/attached/. What
// it is for is the CELLS, not the score: every python_exec cell a run writes, kept with its live outcome (inside the
// read-only dialect or asked, the refusal when asked, whether it raised), for the dialect's manifests and the cell replay
// (notebooks/python-dialect/cell-replay). `bench/corpus-extract.mjs` reads a sweep into that record. Six more tasks, the
// forms stratum, invite an unbounded form (`while`, recursion, a `class`, a generator) and are reported apart.
//
//   CORPUS_MODELS=a,b CORPUS_REPEATS=3 CORPUS_TASKS=id,id USE_ENV=1 node --import tsx tests/e2e/bench/run.mjs tests/e2e/bench/specs/corpus.bench.ts --dry
//
// Every gate is approved (`approve: "auto"`), so an asked cell reruns on the full path and the model never reads a
// refusal: its cells are what it writes unsteered. No prompt names pandas, the dialect or a route; the four tasks of the
// `inline` stratum have a table small enough to be framed whole into the message, the rest only an outline. A
// real-model sweep needs Shane's yes.

import { defineBench } from "../spec";
import { FORM_TASKS, TABLES, TASKS, corpusRight } from "../../../../examples/corpus/tables.mjs";

/** The models, overridden by CORPUS_MODELS (comma-separated). */
const MODELS = (process.env.CORPUS_MODELS || "qwen3.8-flash-next:vision").split(",").map((s) => s.trim()).filter(Boolean);

/** Repeats per task and model (3, the coordinator's ruling on the corpus plan), overridden by CORPUS_REPEATS. */
const REPEATS = Math.max(1, Number.parseInt(process.env.CORPUS_REPEATS ?? "", 10) || 3);

/** The 32 tasks and the forms stratum's six (reported apart, never pooled: tables.mjs FORM_TASKS). */
const ALL = [...TASKS, ...FORM_TASKS];

/** The tasks to run, by id without its `corpus-` prefix (CORPUS_TASKS, comma-separated, for the pilot); all 38 by default. */
const ONLY = (process.env.CORPUS_TASKS || "").split(",").map((s) => s.trim()).filter(Boolean);
for (const id of ONLY) if (!ALL.some((t) => t.id === id)) throw new Error(`CORPUS_TASKS: no task ${id}`);

/** Not in the regression suite: it collects cells, it does not check a shipped run. */
const NOT_SUITE = { included: false, reason: "collects python_exec cells for the dialect's manifests, not a check of the shipped run" };

/** The sweep's name (CORPUS_SWEEP, for a rerun kept beside the baseline instead of moving it to history/); `corpus` by default. */
const SWEEP = process.env.CORPUS_SWEEP || "corpus";
if (!/^corpus[\w-]*$/.test(SWEEP)) throw new Error(`CORPUS_SWEEP: ${SWEEP} must start with "corpus"`);

export default defineBench({
    name: SWEEP,
    description: "Thirty-two table-work tasks, and six that invite an unbounded form, over attached CSVs from the HUD, every gate approved, to collect the Python cells a model writes unsteered with their live dialect outcome.",
    repeats: REPEATS,
    timeoutMs: 600000,
    approve: "auto",

    dimensions: {
        model: MODELS,
    },

    apply: (combo) => ({ backend: { model: combo.model } }),

    tasks: ALL.filter((t) => !ONLY.length || ONLY.includes(t.id)).map((t) => ({
        id: `corpus-${t.id}`,
        regression: NOT_SUITE,
        task: t.prompt,
        files: t.files.map((name) => ({ name, type: "text/csv", text: TABLES[name]() })),
        python: true,
        surface: "hud",
        succeeded: ({ answer }: { answer: string }) => corpusRight(t, answer),
    })),
});
