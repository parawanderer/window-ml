// sweep-reruns-check.bench.ts — the in-invocation reruns of a confirmatory sweep (spec `reruns`, run.mjs `runAttempts`)
// against the fake LLM: a cell whose stream is cut twice and then completes takes three attempts and ends done; a cell
// that times out every time ends after three attempts, final and failed. check-sweep-harness.mjs reads the attempts back
// from the sweep's history. One invocation, fake LLM only; the transport waits make it about two minutes. A spec with
// `reruns` refuses --no-cache: the cells run afresh at each new commit (the key covers it), and at the same commit a
// second invocation serves them from the cache, the timeout cell as final.
//
//   node --import tsx tests/e2e/bench/run.mjs tests/e2e/bench/specs/sweep-reruns-check.bench.ts
//   node --import tsx tests/e2e/bench/check-sweep-harness.mjs

import { defineBench } from "../spec";

const NOT_SUITE = { included: false, reason: "checks the harness's reruns against scripted failures; no model is measured" };

/** The first two model calls of this process have their stream cut; every later one answers. The runs share the
 *  runner's process, so the count spans the cell's attempts. */
let calls = 0;
const cutTwice = () => (++calls <= 2 ? { emit: [{ kind: "think", text: "reading" }, { kind: "drop" }] } : { content: "done" });

export default defineBench({
    name: "sweep-reruns-check",
    description: "In-invocation reruns: transport twice then done; a harness timeout three times, then final.",
    repeats: 1,
    timeoutMs: 20000,
    capture: "never",
    dimensions: {},
    apply: () => ({ surface: "hud" }),
    reruns: { other: 2 },

    tasks: [
        { id: "cut-twice", regression: NOT_SUITE, task: "Say done.", script: [cutTwice], why: "transport, transport, done: three attempts" },
        { id: "always-quiet", regression: NOT_SUITE, task: "Say done.", script: [{ emit: [{ kind: "think", text: "hm" }, { kind: "pause", ms: 60000 }] }],
            why: "a harness timeout every time: three attempts, then final and failed" },
    ],
});
