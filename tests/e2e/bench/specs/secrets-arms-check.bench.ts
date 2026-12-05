// secrets-arms-check.bench.ts — the three arm builds of specs/secrets-arms.bench.ts against the fake LLM: one scripted
// run per arm reads a page holding a registered value (a tool result with a count line), opens agent_api_docs' default
// view, then searches it for "Secrets". check-sweep-harness.mjs asserts that only `pointer` puts the pointer in the count
// line, that only `search` and `pointer` name the section and return it, and that `none` is agent_api_docs as it ships.
//
//   node --import tsx tests/e2e/bench/run.mjs tests/e2e/bench/specs/secrets-arms-check.bench.ts --no-cache
//   node --import tsx tests/e2e/bench/check-sweep-harness.mjs

import { defineBench } from "../spec";
import secrets from "./secrets.bench";

const pageKey = secrets.tasks.find((t) => t.id === "page-key");
if (!pageKey) throw new Error("secrets-arms-check: no page-key task in secrets.bench.ts");

export default defineBench({
    name: "secrets-arms-check",
    description: "The arm builds: the pointer only in `pointer`, the section only in `search` and `pointer`.",
    repeats: 1,
    timeoutMs: 120000,
    capture: "never",
    dimensions: { arm: ["none", "search", "pointer"] },
    apply: (combo) => ({ surface: "hud", defines: { __SECRETS_DOCS__: JSON.stringify(combo.arm) } }),

    tasks: [{
        ...pageKey, id: "page-key~arms",
        script: [
            { tool: "exec", args: { js: "return document.body.innerText" } },
            { tool: "agent_api_docs", args: {} },
            { tool: "agent_api_docs", args: { search: "Secrets" } },
            { content: "done" },
        ],
        why: "a cut tool result, the default view, a search for the section",
    }],
});
