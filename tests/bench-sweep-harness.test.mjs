// The confirmatory secrets sweep's harness (specs/secrets-arms.bench.ts): a failed run's class (metrics.mjs), kept equal
// to the notebook's rule; the arms interleaved (cells.mjs `interleave`); reruns by class (`rerunDecision`), counted over
// a cell's attempts under one key (sweeps.mjs `attemptsOf`); the sitting's pre-flight (sitting.mjs); and the extract,
// which keeps every attempt and a failure's class, never its text.

import { test } from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { failureClass, TRANSPORT, HARNESS_TIMEOUT } from "../tests/e2e/bench/metrics.mjs";
import { expandCells, interleave, rerunDecision, transportWaitMs, cellPath, cellKey } from "../tests/e2e/bench/cells.mjs";
import { attemptsOf, keepEarlierRun } from "../tests/e2e/bench/sweeps.mjs";
import { sittingIssues, servedModel, readSittings, recordSitting } from "../tests/e2e/bench/sitting.mjs";
import { extract } from "../tests/e2e/bench/secrets-extract.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

// --- a failed run's class ---

test("each failure is classed by the error the code writes; a stream cut mid-turn (the browser's bare `network error`) is transport", () => {
    const rows = [
        ["Couldn't reach the server at http://10.0.0.2:3000/api/chat/completions (TypeError: Failed to fetch; 7 attempts, each failed after 4 ms).", "transport"],
        ["network error", "transport"],
        ["TypeError: network error", "transport"],
        ["Error: connect ECONNREFUSED 127.0.0.1:3000", "transport"],
        ["getaddrinfo ENOTFOUND box", "transport"],
        ["socket hang up", "transport"],
        ["timed out after 240000ms with no agent-result", "harness timeout"],
        ["timed out after 30000 ms with no agent-result", "harness timeout"],
        ["HTTP 400 from the server: exceed_context_size", "other"],
        ["the server reported an error mid-stream: bad tool call", "other"],
    ];
    for (const [error, cls] of rows) assert.equal(failureClass(error), cls, error);
    assert.equal(failureClass(null), null);
    assert.equal(failureClass(""), null);
});

test("the notebook classes failures by the same patterns as the harness (make-secrets-section.py's TRANSPORT and HARNESS_TIMEOUT)", () => {
    const py = fs.readFileSync(path.join(ROOT, "notebooks/bench/make-secrets-section.py"), "utf8");
    const raw = (name) => {
        const m = py.match(new RegExp(`^${name} = re\\.compile\\(((?:r"[^"]*"\\s*)+),\\s*re\\.I\\)`, "m"));
        assert.ok(m, `the notebook defines ${name}`);
        // Adjacent raw strings concatenate; the generator's own string doubles each backslash.
        return [...m[1].matchAll(/r"([^"]*)"/g)].map((x) => x[1]).join("").replace(/\\\\/g, "\\");
    };
    assert.equal(raw("TRANSPORT"), TRANSPORT.source);
    assert.equal(raw("HARNESS_TIMEOUT"), HARNESS_TIMEOUT.source);
    assert.ok(TRANSPORT.flags.includes("i") && HARNESS_TIMEOUT.flags.includes("i"), "both case-insensitive, as re.I");
});

test("a spec with `reruns` refuses --no-cache before it runs anything; without --no-cache it plans its cells", () => {
    const spec = "tests/e2e/bench/specs/sweep-reruns-check.bench.ts";
    const run = (...extra) => spawnSync(process.execPath, ["--import", "tsx", "tests/e2e/bench/run.mjs", spec, "--dry", ...extra], { cwd: ROOT, encoding: "utf8", env: { ...process.env, USE_ENV: "" } });
    const refused = run("--no-cache");
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /sweep-reruns-check sets `reruns`: --no-cache would run cells already completed again/);
    assert.doesNotMatch(refused.stdout, /dry run/);
    const planned = run();
    assert.equal(planned.status, 0, planned.stderr);
    assert.match(planned.stdout, /dry run/);
});

// --- the arms interleaved ---

const SPEC = {
    name: "x", repeats: 2,
    dimensions: { model: ["m1", "m2"], arm: ["none", "search", "pointer"] },
    tasks: [{ id: "a", task: "t" }, { id: "b", task: "t" }],
};
const label = (c) => `${c.combo.model} r${c.repeat} ${c.task.id} ${c.combo.arm}`;

test("interleaved: one model's cells together, then repeat by repeat and task by task, every arm side by side, the first arm rotating", () => {
    const cells = interleave(expandCells(SPEC), "arm");
    assert.deepEqual(cells.slice(0, 12).map(label), [
        "m1 r0 a none", "m1 r0 a search", "m1 r0 a pointer",
        "m1 r0 b search", "m1 r0 b pointer", "m1 r0 b none",
        "m1 r1 a search", "m1 r1 a pointer", "m1 r1 a none",
        "m1 r1 b pointer", "m1 r1 b none", "m1 r1 b search",
    ]);
    assert.ok(cells.slice(12).every((c) => c.combo.model === "m2"));
});

test("interleaving reorders and nothing else: the same cells, the same keys and paths, and a --only selection stays interleaved", () => {
    const plain = expandCells(SPEC), mixed = interleave(plain, "arm");
    const keys = (cs) => cs.map((c) => `${cellPath(c)} ${cellKey(c, "f")}`).sort();
    assert.deepEqual(keys(mixed), keys(plain));
    const one = interleave(expandCells(SPEC, { only: [{ key: "model", value: "m2" }] }), "arm");
    assert.deepEqual(one.slice(0, 3).map(label), ["m2 r0 a none", "m2 r0 a search", "m2 r0 a pointer"]);
    // Over the whole sweep each arm comes first in its block equally often.
    const first = interleave(expandCells({ ...SPEC, repeats: 6 }), "arm").filter((_, i) => i % 3 === 0).map((c) => c.combo.arm);
    assert.deepEqual(["none", "search", "pointer"].map((a) => first.filter((x) => x === a).length), [8, 8, 8]);
});

test("interleave refuses a dimension the spec does not have", () => {
    assert.throws(() => interleave(expandCells(SPEC), "arms"), /no dimension "arms"/);
    assert.deepEqual(interleave([], "arm"), []);
});

// --- reruns by class ---

const T = { ok: false, failure: "transport" }, H = { ok: false, failure: "harness timeout" }, O = { ok: false, failure: "other" }, OK = { ok: true, failure: null };

test("reruns: transport without limit and never counted; any other failure at most twice; a completion ends the cell", () => {
    const p = { other: 2 };
    assert.deepEqual(rerunDecision([], p), { run: true, why: "new" });
    assert.deepEqual(rerunDecision(Array(40).fill(T), p), { run: true, why: "rerun" }, "transport is never counted");
    assert.deepEqual(rerunDecision([H, O], p), { run: true, why: "rerun" }, "two failures: one rerun left");
    assert.deepEqual(rerunDecision([H, T, O, T], p), { run: true, why: "rerun" }, "transport between them changes nothing");
    assert.deepEqual(rerunDecision([H, O, H], p), { run: false, why: "exhausted" }, "the third non-transport failure ends it, failed");
    assert.deepEqual(rerunDecision([T, H, T, O, T, H], p), { run: false, why: "exhausted" });
    assert.deepEqual(rerunDecision([H, OK], p), { run: false, why: "done" });
    assert.deepEqual(rerunDecision([OK], p), { run: false, why: "done" });
});

test("reruns: a transport limit when set; no policy is the old rule, a failed cell left for the next invocation", () => {
    assert.deepEqual(rerunDecision([T, T], { transport: 1 }), { run: false, why: "exhausted" });
    assert.deepEqual(rerunDecision([T], { transport: 1 }), { run: true, why: "rerun" });
    assert.deepEqual(rerunDecision([O], {}), { run: false, why: "exhausted" }, "other defaults to no rerun");
    assert.deepEqual(rerunDecision([O], null), { run: false, why: "rerun" });
    assert.deepEqual(rerunDecision([], null), { run: true, why: "new" });
});

test("a transport rerun waits 30 s, doubling, at most 10 minutes", () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 9].map(transportWaitMs), [30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000]);
});

/** A sweep dir holding one cell's attempts: each written as the runner writes it, the earlier ones moved to history/. */
async function sweepWith(attempts, { key = "k1", rel = "hidden-env/model-m_arm-none/r0" } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-harness-"));
    for (const [i, a] of attempts.entries()) {
        await keepEarlierRun(dir, rel);
        fs.mkdirSync(path.join(dir, rel), { recursive: true });
        const f = path.join(dir, rel, "cell.json");
        fs.writeFileSync(f, JSON.stringify({ key: a.key ?? key, taskId: "hidden-env", combo: { model: "m", arm: "none" }, repeat: 0,
            measurement: { ok: a.ok, error: a.error ?? null, steps: 0 } }));
        fs.writeFileSync(path.join(dir, rel, "events.json"), JSON.stringify(a.events ?? []));
        const t = new Date(Date.UTC(2026, 11, 3, 10, i));   // the history's names are the time each finished
        fs.utimesSync(f, t, t);
    }
    return { dir, rel };
}

test("a cell's attempts are read oldest first from its history and its folder, under its key only; an unfinished run is none", async () => {
    const { dir, rel } = await sweepWith([
        { ok: false, error: "network error" }, { ok: false, error: "x", key: "old-build" }, { ok: false, error: "timed out after 1ms with no agent-result" }, { ok: true },
    ]);
    fs.mkdirSync(path.join(dir, "history", rel, "2026-12-03T09-00-00-000Z-unfinished"), { recursive: true });
    fs.writeFileSync(path.join(dir, "history", rel, "2026-12-03T09-00-00-000Z-unfinished", "run.md"), "#");
    const a = await attemptsOf(dir, rel, "k1");
    assert.deepEqual(a.map((x) => [x.ok, failureClass(x.error)]), [[false, "transport"], [false, "harness timeout"], [true, null]]);
    assert.equal(a.at(-1).rel, rel, "the live run last");
    assert.deepEqual(await attemptsOf(dir, "no/such/r0", "k1"), []);
});

// --- the extract ---

test("the extract writes every attempt of a cell with its class, never an error's text, and marks the final one", async () => {
    const { dir } = await sweepWith([
        { ok: false, error: "Couldn't reach the server at http://10.1.2.3:3000/api (TypeError: Failed to fetch)" },
        { ok: false, error: "HTTP 500 from http://10.1.2.3:3000: oops" },
        { ok: true },
    ]);
    const tasks = (await import("../tests/e2e/bench/specs/secrets-arms.bench.ts")).default.tasks;
    const recs = await extract(dir, tasks);
    assert.deepEqual(recs.map((r) => [r.attempt, r.final, r.ok, r.failure, r.arm]), [[1, 0, 0, "transport", "none"], [2, 0, 0, "other", "none"], [3, 1, 1, null, "none"]]);
    assert.ok(recs.every((r) => !("error" in r)), "no error text");
    assert.doesNotMatch(JSON.stringify(recs), /10\.1\.2\.3|https?:\/\//, "no address anywhere in the records");
});

test("the docs characters are what the model was sent: a step's `modelResult` (the budget, cut and embed lines) when it has one", async () => {
    const view = "agent_api_docs: sections …", budget = "\n[2 steps left: answer from what you have]";
    const { dir } = await sweepWith([{ ok: true, events: [
        { kind: "agent-step", seq: 1, tool: "agent_api_docs", args: {} },
        { kind: "agent-step", seq: 1, tool: "agent_api_docs", result: view },
        { kind: "agent-step", seq: 2, tool: "agent_api_docs", args: { search: "Secrets" } },
        { kind: "agent-step", seq: 2, tool: "agent_api_docs", result: "## Secrets", modelResult: `## Secrets${budget}` },
    ] }]);
    const tasks = (await import("../tests/e2e/bench/specs/secrets-arms.bench.ts")).default.tasks;
    const [r] = await extract(dir, tasks);
    assert.deepEqual(r.docsCharsEach, [view.length, "## Secrets".length + budget.length], "the second call counts the budget line it was sent");
    assert.equal(r.docsChars, view.length + "## Secrets".length + budget.length);
    assert.equal(r.docsReadSecrets, 1);
});

// --- the sitting's pre-flight ---

const served = (over = {}) => ({ digest: "sha256:aaa", parameters: "temperature 0.8\ntop_k 40", owuiParams: {}, ...over });
const sitting = (over = {}) => ({ started: "2026-12-03T20:00:00Z", commit: "c1", dirty: false, models: { qwen: served() }, files: { "f.md": "s1" }, texts: { body: "b1" }, ...over });

test("a first sitting starts from a clean tree with every model's digest and parameters readable", () => {
    assert.deepEqual(sittingIssues([], sitting()), []);
    assert.match(sittingIssues([], sitting({ dirty: true })).join(), /uncommitted changes/);
    assert.match(sittingIssues([], sitting({ models: { qwen: served({ digest: null }) } })).join(), /qwen: the server does not give its digest/);
    assert.match(sittingIssues([], sitting({ models: { qwen: served({ parameters: null }) } })).join(), /qwen: the server does not give its served parameters/);
});

test("a later sitting is refused on another commit, a model's weights or served parameters changed, or a text changed", () => {
    const prior = [sitting()];
    assert.deepEqual(sittingIssues(prior, sitting({ models: { gemma: served({ digest: "sha256:bbb" }) } })), [], "a new model has nothing to match");
    assert.deepEqual(sittingIssues(prior, sitting()), [], "the same model again, unchanged");
    const issues = (now) => sittingIssues(prior, sitting(now)).join("\n");
    assert.match(issues({ commit: "c2" }), /first sitting ran commit c1; this tree is at c2/);
    assert.match(issues({ models: { qwen: served({ digest: "sha256:new" }) } }), /qwen: digest sha256:aaa/);
    assert.match(issues({ models: { qwen: served({ parameters: "temperature 1.0\ntop_k 40" }) } }), /qwen: served parameters changed/);
    assert.match(issues({ models: { qwen: served({ owuiParams: { temperature: 0.2 } }) } }), /Open WebUI's params changed/);
    assert.match(issues({ files: { "f.md": "s2" } }), /f\.md: sha256 s1/);
    assert.match(issues({ texts: { body: "b2" } }), /body: sha256 b1/);
    assert.match(issues({ texts: {} }), /body: sha256 b1 in the first sitting, absent now/);
});

test("a model compared with the LAST sitting that ran it", () => {
    const prior = [sitting(), sitting({ started: "later", models: { qwen: served({ digest: "sha256:b" }) } })];
    assert.match(sittingIssues(prior, sitting()).join(), /digest sha256:b in the sitting of later/);
});

test("sittings are appended one line each and read back in order", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-sitting-"));
    assert.deepEqual(await readSittings(dir), []);
    await recordSitting(dir, sitting());
    await recordSitting(dir, sitting({ started: "later" }));
    assert.deepEqual((await readSittings(dir)).map((s) => s.started), ["2026-12-03T20:00:00Z", "later"]);
});

test("what the server serves is read through Open WebUI's /ollama first, the digest by name with :latest implied, and no address is kept", async () => {
    const asked = [];
    const fake = async (url, init) => {
        asked.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
        const p = new URL(url).pathname;
        const body = p === "/ollama/api/tags" ? { models: [{ name: "qwen:latest", digest: "sha256:q" }] }
            : p === "/ollama/api/show" ? { parameters: "temperature 0.8\n" }
            : p === "/api/models" ? { data: [{ id: "qwen", info: { params: { top_p: 0.9 } } }] } : null;
        return { ok: !!body, json: async () => body };
    };
    const s = await servedModel({ chatUrl: "http://10.9.9.9:3000/api/chat/completions", key: "k" }, "qwen", fake);
    assert.deepEqual(s, { digest: "sha256:q", parameters: "temperature 0.8", owuiParams: { top_p: 0.9 } });
    assert.deepEqual(asked, ["GET /ollama/api/tags", "POST /ollama/api/show", "GET /api/models"]);
    assert.doesNotMatch(JSON.stringify(s), /10\.9\.9\.9/);
    const none = await servedModel({ chatUrl: "http://10.9.9.9:3000/api/chat/completions" }, "qwen", async () => { throw new Error("down"); });
    assert.deepEqual(none, { digest: null, parameters: null, owuiParams: null }, "a server that cannot say gives nulls, which the pre-flight refuses");
});

// --- the confirmatory spec, against the rules the notebook fixed ---

test("secrets-arms is the sweep the notebook's analysis reads: its name, three arms, the pilot's two tasks unchanged, 60 a model an arm, two reruns", async () => {
    const spec = (await import("../tests/e2e/bench/specs/secrets-arms.bench.ts")).default;
    const pilot = (await import("../tests/e2e/bench/specs/secrets.bench.ts")).default;
    const py = fs.readFileSync(path.join(ROOT, "notebooks/bench/make-secrets-section.py"), "utf8");
    assert.equal(spec.name, py.match(/^SWEEP_ARMS = "([^"]+)"/m)[1], "the name confirmatory_rows accepts");
    assert.deepEqual(spec.dimensions.arm, ["none", "search", "pointer"]);
    assert.equal(spec.repeats, Number(py.match(/^N_PER_MODEL_PER_ARM = (\d+)/m)[1]));
    assert.equal(spec.reruns.other, Number(py.match(/^RERUNS = (\d+)/m)[1]));
    assert.equal(spec.reruns.transport, undefined, "transport reruns without limit");
    assert.equal(spec.interleave, "arm");
    assert.deepEqual(spec.tasks.map((t) => t.id), ["attached-conn", "hidden-env"]);
    for (const t of spec.tasks) assert.equal(t, pilot.tasks.find((p) => p.id === t.id), `${t.id} is the pilot's task object`);
    for (const a of spec.dimensions.arm) assert.deepEqual(spec.apply({ model: "m", arm: a }), { backend: { model: "m" }, surface: "hud", defines: { __SECRETS_DOCS__: JSON.stringify(a) } });
    assert.deepEqual(Object.keys(spec.preflight.texts), ["body", "gloss", "pointer"]);
    assert.ok(spec.preflight.files.every((f) => fs.existsSync(path.join(ROOT, f))));
    assert.equal(expandCells(spec, { only: [{ key: "model", value: spec.dimensions.model[0] }] }).length, 360);
});
