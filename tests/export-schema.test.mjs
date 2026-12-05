"use strict";
// The GENERATED JSON Schema: the export contract in a form a Python or Go consumer can use.
//
// Two jobs. First, the checked-in `docs/spec/export.schema.json` must match what the generator produces
// right now — it is a published file people link to and generate models from, so an edit to
// export-schema.ts that leaves it stale is worse than no spec at all. Second, and less obviously: the
// schema must actually describe the documents we really emit. A generated schema can be perfectly
// self-consistent and still not match reality, which is the failure that would send a consumer chasing
// their own parser for our bug.

import { test } from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { buildSchema, SCHEMAS } from "../scripts/gen-export-schema.mjs";
const { sessionToJson } = await import("../src/sidebar/export/export-json.ts");
const { schemaUrl } = await import("../src/export-schema.ts");
import { validate } from "./helpers-validate.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA_PATH = join(ROOT, "docs/spec/export.schema.json");

const usage = (p, c) => ({ promptTokens: p, completionTokens: c, totalTokens: p + c, genMs: 40, evalMs: 12, loadMs: 3 });

const agentSession = (over = {}) => ({
    hash: "abc12345", kind: "agent", model: "gemma4:31b", tag: "session",
    createdTs: 1_700_000_000_000, lastTs: 1_700_000_009_000, status: "ok",
    config: {}, turns: [], task: "count the rows",
    pageUrl: "https://example.com/sales?q=1", pageTitle: "Sales",
    maxSteps: 20,
    steps: [
        { step: 1, seq: 1, ts: 1_700_000_001_000, thought: "I should look", usage: usage(100, 20) },
        { step: 1, seq: 2, ts: 1_700_000_002_000, toolMs: 812, tool: "exec",
          arguments: { js: "document.querySelectorAll('tr').length" }, result: "42",
          modelResult: "42 (clipped)", token: "a39f599", elements: 3,
          renderOut: { type: "elements", count: 3 }, argIssues: ["unknown property `foo`"] },
        { step: 2, seq: 3, ts: 1_700_000_003_000, tool: "answer", arguments: { text: "42" }, result: "ok" },
    ],
    answers: [{ text: "42 rows", ts: 1_700_000_009_000, atStep: 3, status: "ok" }],
    summary: "42 rows",
    ...over,
});

test("the checked-in spec is what the generator produces (regenerate it, do not hand-edit)", () => {
    const generated = JSON.stringify(buildSchema(), null, 2) + "\n";
    const onDisk = readFileSync(SCHEMA_PATH, "utf8");
    assert.equal(generated, onDisk,
        "docs/spec/export.schema.json is stale — run `node scripts/gen-export-schema.mjs`");
});

test("a real export validates against the generated schema", () => {
    const doc = sessionToJson(agentSession(), {
        version: "1.4.0",
        build: { commit: "a".repeat(40), shortCommit: "aaaaaaa", dirty: true, dirtyFiles: ["contract.ts"], dirtyDiff: "diff --git …", commitDate: "2026-09-03T13:06:07+02:00", repoUrl: "https://example.invalid/r", buildTime: "2026-09-03T11:46:52.846Z" },
        includeDirtyDiff: true,
    });
    const errs = validate(doc, buildSchema());
    assert.deepEqual(errs, [], `export does not conform:\n${errs.join("\n")}`);
});

test("a CHAT export validates too — it takes a different branch (messages, no steps)", () => {
    const chat = {
        hash: "def45678", kind: "chat", tag: "session", model: "gemma4:31b",
        createdTs: 1_700_000_000_000, lastTs: 1_700_000_005_000, status: "ok",
        config: {}, steps: [],
        turns: [{ user: "hi", assistant: "hello", ts: 1_700_000_001_000, status: "ok", usage: usage(5, 3) }],
    };
    const errs = validate(sessionToJson(chat), buildSchema());
    assert.deepEqual(errs, [], `chat export does not conform:\n${errs.join("\n")}`);
});

test("the validator can actually fail — a wrong type is caught, not waved through", () => {
    // Without this, all three tests above would pass just as happily against a validator that returns [].
    const doc = sessionToJson(agentSession());
    doc.schema = "one";
    const errs = validate(doc, buildSchema());
    assert.ok(errs.some((e) => e.includes("$.schema")), `expected a complaint about $.schema, got: ${errs.join(", ")}`);
});

test("the open payloads stay open — a new render descriptor type must not invalidate old parsers", () => {
    const schema = buildSchema();
    const renderOut = schema.$defs.ExportStep.properties.renderOut;
    // Resolved in full — a consumer gets real types for the known variants — but with a trailing branch
    // that accepts anything, so a variant added later does not fail an old consumer's validator.
    assert.ok(renderOut.anyOf.length > 3, "the known descriptor variants must be described, not hidden behind an opaque object");
    assert.ok(renderOut.anyOf.some((b) => b.properties?.type?.const === "image"), "a known variant should be usable for codegen");
    assert.ok(/UNSTABLE/i.test(renderOut.anyOf.at(-1).description), "the last branch is the permissive one, and must say why");
    assert.equal(schema.$defs.DebugAgentConfig["x-unstable"], true, "an @unstable type is machine-identifiable, not just prose");

    const doc = sessionToJson(agentSession({
        steps: [{ step: 1, seq: 1, ts: 1, tool: "x", result: "y", renderOut: { type: "a-format-invented-later", whatever: { deeply: [1, 2] } } }],
    }));
    assert.deepEqual(validate(doc, schema), [], "an unknown descriptor type must still validate");
});

test("an unstable ENUM still accepts a value added later — the case tagging alone did not cover", () => {
    // A literal union is recognised as an enum BEFORE the union branch that appends a permissive variant, so
    // marking one @unstable used to attach the note and leave the enum closed: a validator built today would
    // reject tomorrow's document while claiming to tolerate it. The timeline's `kind` is the union that
    // forced this — the format is general, and other producers (a benchmark sweep) time spans a session has
    // no concept of.
    const schema = buildSchema();
    const kind = schema.$defs.ExportEvent.properties.kind;
    assert.ok(kind.anyOf?.[0]?.enum?.includes("tool"), "the known kinds stay an enum, so codegen still emits one");
    assert.ok(/UNSTABLE/i.test(kind.anyOf.at(-1).description), "…beside a branch that accepts the rest, and says why");

    const doc = sessionToJson(agentSession());
    doc.session.events = [{ kind: "sweep", label: "a kind from another producer", at: "2026-09-04T10:00:00.000Z" }];
    assert.deepEqual(validate(doc, schema), [], "an unknown event kind must validate");
});

test("the borrowed types INSIDE the promise are resolved, not left as anything", () => {
    const schema = buildSchema();
    // TokenUsage is imported from contract.ts; a consumer needs its real shape, not an opaque object.
    assert.ok(schema.$defs.TokenUsage?.properties?.promptTokens, "TokenUsage must be inlined with its fields");
    assert.equal(schema.$defs.ExportStep.properties.usage.$ref, "#/$defs/TokenUsage");
});

test("$schema pins the COMMIT, so a document says exactly what described it", () => {
    // Not `main`: main drifts away from what this file actually is, and a URL that describes a later
    // format is worse than no URL. raw.githubusercontent, not the github.com blob page, so it is
    // fetchable JSON.
    const url = schemaUrl({ repoUrl: "https://github.com/wanderdev0/window-ml", commit: "a".repeat(40) });
    assert.equal(url, `https://raw.githubusercontent.com/wanderdev0/window-ml/${"a".repeat(40)}/docs/spec/export.schema.json`);

    const doc = sessionToJson(agentSession(), { build: { repoUrl: "https://github.com/wanderdev0/window-ml", commit: "b".repeat(40) } });
    assert.ok(doc.$schema.includes("b".repeat(40)));
    assert.equal(Object.keys(doc)[0], "$schema", "it goes first — an editor looks at the head of the file");
});

test("$schema is omitted rather than guessed when there is nothing to pin to", () => {
    // A wrong URL gets validated against and quietly misleads, which is worse than its absence.
    assert.equal(schemaUrl(undefined), undefined);
    assert.equal(schemaUrl({ commit: "a".repeat(40) }), undefined, "no remote");
    assert.equal(schemaUrl({ repoUrl: "https://github.com/o/r" }), undefined, "no commit");
    assert.equal(schemaUrl({ repoUrl: "https://gitlab.com/o/r", commit: "a" }), undefined, "not GitHub");
    assert.equal(schemaUrl({ repoUrl: "git@github.com:o/r.git", commit: "a" }), undefined, "an unnormalised ssh remote is not a https URL");
    assert.ok(!("$schema" in sessionToJson(agentSession())), "no build stamp, no claim");
});

test("$schema is still emitted for a DIRTY build — best effort, flagged beside it", () => {
    // The commit's schema is the nearest published thing rather than an exact match. Suppressing the URL
    // would lose a mostly-right answer; `generator.build.dirty` is how a consumer knows to be careful.
    const doc = sessionToJson(agentSession(), { build: { repoUrl: "https://github.com/o/r", commit: "c".repeat(40), dirty: true } });
    assert.ok(doc.$schema.includes("c".repeat(40)));
    assert.equal(doc.generator.build.dirty, true);
});

// --- a null the exporter can write is a value the schema accepts ---

test("null survives a union of two or more other members (a NaN cell, an auto vision option)", () => {
    // The generator once dropped `null` from `string | number | boolean | null`, so the published schema rejected a
    // pandas NaN (`to_json` writes null) and `vision: null` (= auto). The permissive trailing branch of the unstable
    // render/config unions would hide that from a whole-document check, so each shape is validated against its OWN
    // definition, and the whole documents are checked too.
    const schema = buildSchema();
    const node = (ref) => ({ $ref: `#/$defs/${ref}` });
    const rows = [["a", 1, true, null], [null, null, null, null]];
    assert.deepEqual(validate({ name: "t", source: { kind: "fetch", label: "t.csv" }, rows, columns: ["a", "b", "c", "d"] }, node("TablePreview"), schema), [], "TablePreview cell");
    const tableBranch = (d) => d.anyOf.find((b) => b.properties?.type?.const === "table");
    const dfBranch = (d) => d.anyOf.find((b) => b.properties?.type?.const === "python-out");
    for (const side of ["renderIn", "renderOut"]) {
        const def = schema.$defs.ExportStep.properties[side];
        assert.deepEqual(validate({ type: "table", columns: ["a", "b", "c", "d"], rows }, tableBranch(def), schema), [], `${side} table cell`);
        assert.deepEqual(validate({ type: "python-out", df: { columns: ["a", "b"], rows: [[1, null], [null, "x"]] } }, dfBranch(def), schema), [], `${side} df cell`);
    }
    assert.deepEqual(validate({ vision: null }, { ...schema.$defs.DebugAgentConfig, required: [] }, schema), [], "DebugAgentConfig.vision null (auto)");

    const doc = sessionToJson(agentSession({
        agentConfig: { vision: null },
        steps: [{ step: 1, seq: 1, ts: 1, tool: "python_exec", result: "ok",
            renderOut: { type: "table", columns: ["a", "b", "c", "d"], rows },
            renderIn: { type: "python-in", mode: "script", code: "1", tables: [{ name: "t", source: { kind: "fetch", label: "t.csv" }, columns: ["a"], rows: [[null]] }] } }],
    }));
    assert.deepEqual(validate(doc, schema), [], "a whole export carrying nulls validates");
});

// --- every published schema, including the ones added after this was written ---

test("EVERY checked-in schema is what the generator produces, not just the ones someone listed", () => {
    // Iterated rather than listed: the generator is table-driven, and a document whose freshness check was
    // forgotten is a published spec that drifts silently — which is the one failure it exists to prevent.
    for (const spec of SCHEMAS) {
        const onDisk = JSON.parse(readFileSync(new URL(`../${spec.out}`, import.meta.url), "utf8"));
        assert.deepEqual(onDisk, buildSchema(spec.key), `${spec.out} is stale — run \`node scripts/gen-export-schema.mjs\``);
    }
});

test("an interface's BASE members are published too: `extends` used to be matched and thrown away", () => {
    const ev = buildSchema("run-log").$defs.RunLogEvent;
    // `run` is RunLogEvent's own; everything else comes from the HousekeepingEvent it extends, and a schema
    // describing only `run` would look complete and describe almost nothing.
    for (const k of ["t", "level", "subsystem", "kind", "reason", "key", "bytes", "ms", "origin", "tab", "detail", "run"])
        assert.ok(ev.properties[k], `RunLogEvent.${k}`);
    assert.deepEqual(ev.required.sort(), ["kind", "origin", "run", "subsystem", "t"]);
});

test("a generic's own `|` is not a union boundary: `Record<string, string | number | boolean>` survives", () => {
    // `detail` is a union since the cell facts (CELL_FACTS.md): the flat record, or the one nested `cell`/`facts` shape. The
    // flat branch is the generic whose own `|` must survive.
    const detail = buildSchema("run-log").$defs.RunLogEvent.properties.detail;
    const [flat, nested] = detail.anyOf;
    assert.equal(flat.type, "object");
    assert.deepEqual(flat.additionalProperties.anyOf.map((x) => x.type), ["string", "number", "boolean"]);
    assert.deepEqual(nested, { $ref: "#/$defs/CellFactsDetail" });
});

test("the log's open registries stay open: a new subsystem or kind must not fail an old consumer", () => {
    const ev = buildSchema("run-log").$defs.RunLogEvent;
    for (const k of ["subsystem", "kind", "reason"]) {
        assert.equal(ev.properties[k].type, "string");
        assert.equal(ev.properties[k].enum, undefined, `${k} must not be a closed enum`);
    }
});

test("a real execution-log export validates", async () => {
    const { runLogDocument } = await import("../src/log/run-log.ts");
    const doc = runLogDocument([
        { t: 1_700_000_000_000, run: "abc123", subsystem: "tab", kind: "pinned", reason: "hosting", origin: "worker", detail: { tab: 7 } },
        { t: 1_700_000_004_000, run: "abc123", subsystem: "page", kind: "discarded", ms: 4000, origin: "worker", detail: { tab: 7, tool: "wait" } },
    ], "abc123", 1_700_000_010_000);
    assert.equal(doc.exportedAt, "2023-11-14T22:13:30.000Z");
    assert.deepEqual(validate(doc, buildSchema("run-log")), []);
});

// --- a resume with no tab: the divider's `url` is absent (TABLESS_RUN.md, "Resuming with no page") ---

test("an export with a resume with no tab (no `url`) validates", () => {
    const doc = sessionToJson(agentSession({ resumes: [{ id: "x-r1", ts: 1_700_000_000_000, fromUrl: "https://old.example/", afterMs: 1, dropped: ["approval grants"] }] }));
    const errs = validate(doc, buildSchema());
    assert.deepEqual(errs, [], `export does not conform:\n${errs.join("\n")}`);
});

// --- a call the run was stopped on, and the calls of its reply that never started ---

test("an export with a resumeResult step and a neverStarted-only step validates", () => {
    const s = agentSession();
    s.steps = [...s.steps, { step: 9, seq: 9, ts: 1_700_000_005_000, tool: "exec", arguments: {}, result: "cut", resumeResult: true, neverStarted: ["fetch_url"] }, { step: 9, ts: 1_700_000_005_500, neverStarted: ["exec"] }];
    const errs = validate(sessionToJson(s), buildSchema());
    assert.deepEqual(errs, [], `export does not conform:\n${errs.join("\n")}`);
});

test("UPGRADE: an export of a session with neither field validates as before, and the schema marks both optional", () => {
    const errs = validate(sessionToJson(agentSession()), buildSchema());
    assert.deepEqual(errs, [], `export does not conform:\n${errs.join("\n")}`);
    const step = buildSchema().$defs.ExportStep;
    assert.ok(step.properties.resumeResult && step.properties.neverStarted);
    assert.ok(!(step.required || []).includes("resumeResult") && !(step.required || []).includes("neverStarted"));
});
