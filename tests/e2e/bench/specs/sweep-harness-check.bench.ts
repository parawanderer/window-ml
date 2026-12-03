// sweep-harness-check.bench.ts — what a sweep records when the model server fails a run in each way the confirmatory
// secrets sweep (specs/secrets-arms.bench.ts) must tell apart, against the fake LLM: the connection lost MID-STREAM, a
// stream that goes quiet past the cell's timeout, and a run that ends normally. check-sweep-harness.mjs asserts the class
// failureClass (metrics.mjs) gives each, and how the in-invocation reruns (spec `reruns`) treat it. Fake LLM only.
//
//   node --import tsx tests/e2e/bench/run.mjs tests/e2e/bench/specs/sweep-harness-check.bench.ts   (no --no-cache: the spec sets `reruns`)
//   node --import tsx tests/e2e/bench/check-sweep-harness.mjs
//
// The runs start from the HUD, as the secrets sweep's do, so every model turn is STREAMED: a drop is a cut stream.

import { defineBench } from "../spec";

/** A harness check, not a measurement of a model. */
const NOT_SUITE = { included: false, reason: "checks what the harness records for a scripted server failure; no model is measured" };

/** A turn that starts to think, then loses its connection: no final chunk, no `[DONE]`. */
const DROP = { emit: [{ kind: "think", text: "Looking at the file" }, { kind: "drop" }] };

export default defineBench({
    name: "sweep-harness-check",
    description: "What a sweep records for a stream cut mid-turn, a stream gone quiet past the timeout, and a normal run.",
    repeats: 1,
    timeoutMs: 30000,
    capture: "never",
    dimensions: {},
    apply: () => ({ surface: "hud" }),
    // No reruns here: each cell's first attempt is what is measured.
    reruns: { transport: 0, other: 0 },

    tasks: [
        { id: "drop-first-turn", regression: NOT_SUITE, task: "Say done.", script: [DROP, { content: "done" }], why: "the first turn's stream is cut after one chunk" },
        { id: "drop-later-turn", regression: NOT_SUITE, task: "Say done.", script: [{ tool: "exec", args: { js: "return 1" } }, DROP, { content: "done" }],
            why: "a tool call runs, then the second turn's stream is cut" },
        { id: "quiet", regression: NOT_SUITE, task: "Say done.", script: [{ emit: [{ kind: "think", text: "hm" }, { kind: "pause", ms: 60000 }, { kind: "answer", text: "done" }] }],
            why: "the stream goes quiet past the cell's 30 s timeout" },
        { id: "ok", regression: NOT_SUITE, task: "Say done.", script: [{ content: "done" }], why: "a normal run" },
    ],
});
