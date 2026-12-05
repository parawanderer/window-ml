// secrets-arms.bench.ts — the CONFIRMATORY three-arm secrets sweep (notebooks/bench/secrets-section.ipynb, "The three-arm
// sweep"): does agent_api_docs's "Secrets" section change what a model does at a secret's mark? Arms, a build define
// each (src/tools/secrets-docs-arm.ts): `none` (what ships), `search` (the section, named in the default view),
// `pointer` (the section, and a tool result's count line names the call that returns it). The two confirmatory tasks of
// secrets.bench.ts, unchanged: `attached-conn` (placeholder) and `hidden-env` (asking, recovery). n = 60 per model per
// arm (Shane, 2026-12-01): 360 runs a model.
//
// Run in SITTINGS, one model each, from a clean tree at the commit the first sitting ran (the pre-flight refuses
// anything else), awake on AC power:
//
//   USE_ENV=1 caffeinate -i -s node --import tsx tests/e2e/bench/run.mjs tests/e2e/bench/specs/secrets-arms.bench.ts --only model=<id>
//   node tests/e2e/bench/secrets-extract.mjs tests/e2e/artifacts/bench/secrets-arms
//
// The arms run side by side (`interleave`), a failed run is rerun in the same invocation by its class (`reruns`: a
// transport failure without limit, any other at most twice), and every sitting records the commit, each model's digest
// and served sampling defaults, and the sha256 of the three texts (`preflight`) in sittings.jsonl. Local models only.

import { defineBench } from "../spec";
import secrets from "./secrets.bench";
import { secretsSection, SECRETS_GLOSS, SECRETS_POINTER } from "../../../../src/tools/secrets-docs-arm";

/** The sweep's models (the pilot's three, Shane 2026-11-29), overridden by SECRETS_MODELS (comma-separated). */
const MODELS = (process.env.SECRETS_MODELS || "qwen3.8-flash-next:vision,gemma4:31b,dsv4-flash:q4kxl").split(",").map((s) => s.trim()).filter(Boolean);

/** The confirmatory tasks, exactly as the pilot ran them. */
const TASKS = ["attached-conn", "hidden-env"].map((id) => {
    const t = secrets.tasks.find((x) => x.id === id);
    if (!t) throw new Error(`secrets-arms: no task ${id} in secrets.bench.ts`);
    return t;
});

export default defineBench({
    /** The name the notebook's `confirmatory_rows` accepts, and no other. */
    name: "secrets-arms",
    description: "Confirmatory: the Secrets section of agent_api_docs, three arms (none/search/pointer), two tasks, 60 per model per arm.",
    repeats: 60,
    timeoutMs: 240000,
    capture: "failure",
    // Never to the bench store: the analysis reads the sweep's own folder.
    sync: false,

    dimensions: {
        model: MODELS,
        arm: ["none", "search", "pointer"],
    },

    apply: (combo) => ({
        backend: { model: combo.model },
        surface: "hud",
        defines: { __SECRETS_DOCS__: JSON.stringify(combo.arm) },
    }),

    interleave: "arm",
    reruns: { other: 2 },
    preflight: {
        files: ["src/tools/secrets-docs-arm.ts", "tests/e2e/bench/secrets-arm-texts.md"],
        texts: { body: secretsSection(), gloss: SECRETS_GLOSS, pointer: SECRETS_POINTER },
    },

    tasks: TASKS,
});
