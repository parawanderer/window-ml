// sign-in-docs.test.mjs — the "sign-in prompts" worked example in agent_api_docs (docs/spec/ASYNC_CALLS.md, "A detached call
// that asks the person to sign in", piece 3): it is found where the detached texts point, and every call and pipe it
// teaches runs.

// The section is model-facing: a call in it that the tool's schema refuses, or a pipe the dialect refuses or that drops
// the link or the code, teaches the model a step that fails. So each is extracted from the section's own text and run,
// never retyped here. That each executor's detached text ends with the hint is in tests/sh-lease.test.mjs and
// tests/python-lease.test.mjs, which have the worker set up.
import { test } from "node:test";
import assert from "node:assert/strict";

const { apiDocsTool, signInPromptsSection } = await import("../src/tools/api-docs-tool.ts");
const { SIGN_IN_HINT } = await import("../src/sw/sw-tasks.ts");

const SECTION = signInPromptsSection();
const docs = () => apiDocsTool((d) => d, { invocation: async () => null, config: async () => null });

/** The object literal of the first `<name>({…})` call in `text`, evaluated (the section's own text, never input). A
 *  backslash is kept as the character the model reads, never taken as a JS escape: `'https\|code'` must reach the pipe
 *  with its backslash, as a model copying the example would send it. */
function callArgs(text, name) {
    const at = text.indexOf(`${name}({`);
    assert.ok(at >= 0, `the text has a ${name}({…}) call`);
    let depth = 0, i = at + name.length + 1, quote = null;
    for (; i < text.length; i++) {
        const c = text[i];
        if (quote) { if (c === "\\") i++; else if (c === quote) quote = null; continue; }
        if (c === "\"" || c === "'") quote = c;
        else if (c === "{") depth++;
        else if (c === "}" && --depth === 0) break;
    }
    return Function(`return (${text.slice(at + name.length + 1, i + 1).replace(/\\/g, "\\\\")});`)();
}

/** Each argument checked against the tool's JSON schema: a known property, its type and enum, every required one there. */
function assertFitsSchema(args, tool) {
    const { properties, required = [] } = tool.parameters;
    for (const [k, v] of Object.entries(args)) {
        assert.ok(k in properties, `${tool.name} has no parameter "${k}"`);
        const p = properties[k];
        if (p.type) assert.equal(typeof v, p.type, `${tool.name}.${k} is a ${p.type}`);
        if (p.enum) assert.ok(p.enum.includes(v), `${tool.name}.${k} is one of ${p.enum.join(", ")}`);
    }
    for (const k of required) assert.ok(k in args, `${tool.name} requires "${k}"`);
}

/** What a `task tail` of a detached `gh auth login --web` shows: gh writes both lines to stderr when it has no terminal
 *  (cli/cli v2.106.0, internal/authflow/flow.go:83 and :95-97), and the tail labels each stream (sh-tail.ts). */
const GH_TAIL = [
    "stdout: (empty)",
    "stderr:",
    "! First copy your one-time code: 1A2B-3C4D",
    "Open this URL to continue in your web browser: https://github.com/login/device",
].join("\n");

// --- found where the detached texts point ---

test("the detached hint's own call reaches the section, and the default view names it", async () => {
    const args = callArgs(SIGN_IN_HINT, "agent_api_docs");
    const tool = docs();
    assertFitsSchema(args, tool);
    assert.match(await tool.run(args), /^## Sign-in prompts$/m, "the hint's search returns the section");
    for (const term of ["sign-in", "sign in", "login"]) assert.match(await tool.run({ search: term }), /^## Sign-in prompts$/m, term);
    const view = await tool.run({});
    assert.match(view, /"Sign-in prompts"/);
    assert.match(view, /how to show a sign-in prompt/);
    assert.doesNotMatch(view, /Give the call a time limit/, "the default view names the section, never prints it");
});

// --- every call and pipe the section teaches runs ---

test("step 1's ml.sh.run call is one parseShRun accepts, with a time limit past the host's default", async () => {
    const { parseShRun, SH_HOST_TIMEOUT_MS } = await import("../src/shell/sh-call.ts");
    const m = SECTION.match(/ml\.sh\.run\((\[[^\]]*\]), (\{[^}]*\})\)/);
    assert.ok(m, "step 1 names an ml.sh.run(argv, options) call");
    const argv = JSON.parse(m[1]);
    const opts = Function(`return (${m[2]});`)();
    const req = parseShRun([argv, opts]);
    assert.deepEqual(req.argv, ["gh", "auth", "login", "--web"]);
    assert.ok(req.timeoutMs > SH_HOST_TIMEOUT_MS, "longer than the 120 s a call that names none gets: a device code outlives that");
    assert.doesNotMatch(SECTION, /ml\.sh\(/, "never the bare ml.sh( form, which is not callable");
});

test("step 2's task call and step 3's dereference call fit their tools' schemas", async () => {
    const { taskTool } = await import("../src/tools/task-tool.ts");
    const { defineTool } = await import("../src/ml/ml-tool-factories.ts");
    const { buildDereferenceTool } = await import("../src/tools/tools.ts");
    const task = callArgs(SECTION, "task");
    assertFitsSchema(task, taskTool(defineTool));
    assert.equal(task.op, "tail");
    const deref = callArgs(SECTION, "dereference");
    assertFitsSchema(deref, buildDereferenceTool(defineTool));
    assert.match(SECTION, new RegExp(`names a pointer to that output, e\\.g\\. ${deref.token}\\.`), "step 3 reads the pointer step 2 named");
    assert.match(SECTION, new RegExp(`\\(${deref.token}:out\\)`), "step 4 embeds that same pointer");
});

test("step 3's pipe, run over gh's real device prompt, returns the link line and the code line and nothing else", async () => {
    const { runPipe } = await import("../src/pointers/text-pipe.ts");
    const { pipe } = callArgs(SECTION, "dereference");
    const out = runPipe(GH_TAIL, pipe);
    assert.deepEqual(out.split("\n"), [
        "! First copy your one-time code: 1A2B-3C4D",
        "Open this URL to continue in your web browser: https://github.com/login/device",
    ]);
});

// --- what the text tells the model ---

test("the hint and the section are single-spaced, tell the model to embed and never retype, and never to open, fetch or navigate", () => {
    for (const [name, text] of [["SIGN_IN_HINT", SIGN_IN_HINT], ["the section", SECTION]]) {
        assert.doesNotMatch(text, / {2}/, `${name}: no run of two spaces`);
        assert.doesNotMatch(text, /\b(visit|navigate|fetch_url|click)\b/i, `${name}: no step that goes to the link`);
    }
    assert.match(SECTION, /never the link or code retyped/);
    assert.match(SECTION, /Do not open the link yourself/);
    assert.match(SECTION, /do not await the task before answering/);
    const opens = [...SECTION.matchAll(/[^.\n]*\bopen\b[^.\n]*/gi)].map((m) => m[0].trim());
    assert.deepEqual(opens, ["To sign in, open this link and enter the code:", "Do not open the link yourself, and do not await the task before answering: the person cannot see your answer until you finish"],
        "\"open\" appears only in what the PERSON is told and in the model's prohibition");
});
