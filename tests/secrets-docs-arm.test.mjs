// secrets-docs-arm.test.mjs — the bench-only "Secrets" section of agent_api_docs and its count-line pointer
// (src/tools/secrets-docs-arm.ts, the arms of specs/secrets-arms.bench.ts): the text is the accepted file byte for
// byte, what ships is unchanged (`none`), and a `search` or `pointer` build adds exactly the section and the pointer.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const arm = await import("../src/tools/secrets-docs-arm.ts");
const { apiDocsTool } = await import("../src/tools/api-docs-tool.ts");
const MD = fs.readFileSync(path.join(ROOT, "tests/e2e/bench/secrets-arm-texts.md"), "utf8");

const WITH_DOCS = [{ name: "exec" }, { name: "agent_api_docs" }], WITHOUT_DOCS = [{ name: "exec" }, { name: "fetch_url" }];
const docs = () => apiDocsTool((d) => d, { invocation: async () => null, config: async () => null });

// --- the text is the accepted file's ---

test("the section, its gloss and the pointer are the accepted file's text, byte for byte", () => {
    const body = MD.match(/between the fences:\n\n```\n([\s\S]*?)\n```\n/)[1];
    assert.equal(arm.secretsSection(), body);
    assert.equal(arm.SECRETS_GLOSS, MD.match(/\ngloss \(65 chars[^\n]*\n\n {4}([^\n]+)\n/)[1]);
    const today = MD.match(/ Today:\n\n {4}([^\n]+)\n/)[1], pointed = MD.match(/\nPointer arm:\n\n {4}([^\n]+)\n/)[1];
    assert.equal(arm.withSecretsPointer(`\n${today}`, WITH_DOCS, "pointer"), `\n${pointed}`);
    assert.equal(arm.SECRETS_GLOSS.length, 65);
    assert.equal(body.length, 2277, "the length the file states");
});

test("the two edits the coordinator asked for are in, and the text is model-facing: no run of two spaces", () => {
    const body = arm.secretsSection();
    assert.match(body, /- `\[REDACTED:NAME\]`: the value registered as NAME\. A tool result/);
    assert.match(body, /A run of `\*` is part of a hidden value too\./);
    assert.doesNotMatch(body, /JSON-escaped|percent-encoded|too cut up/);
    for (const t of [body, arm.SECRETS_GLOSS, arm.SECRETS_POINTER]) assert.doesNotMatch(t, / {2}/);
});

// --- what ships ---

test("the shipped build is `none`: agent_api_docs has no Secrets section, by name, gloss or search", async () => {
    assert.equal(arm.SECRETS_DOCS_ARM, "none");
    assert.equal(arm.secretsSectionInBuild(), "");
    const view = await docs().run({});
    assert.doesNotMatch(view, /"Secrets"/);
    assert.ok(!view.includes(arm.SECRETS_GLOSS));
    assert.doesNotMatch(await docs().run({ search: "Secrets" }), /^## Secrets$/m);
    assert.ok(!(await docs().run({ search: "RDCT" })).includes("a fake of the same length"), "nor any line of it");
});

test("the count line is unchanged outside the `pointer` arm, without agent_api_docs, and when nothing was cut", () => {
    const note = "\n[1 secret redacted (PLUG_PASSWORD)]";
    assert.equal(arm.withSecretsPointer(note, WITH_DOCS), note, "what ships");
    assert.equal(arm.withSecretsPointer(note, WITH_DOCS, "search"), note);
    assert.equal(arm.withSecretsPointer(note, WITHOUT_DOCS, "pointer"), note, "no agent_api_docs in the toolset");
    assert.equal(arm.withSecretsPointer(note, [], "pointer"), note, "an empty toolset");
    assert.equal(arm.withSecretsPointer("", WITH_DOCS, "pointer"), "");
    assert.equal(arm.withSecretsPointer(note, WITH_DOCS, "pointer"), '\n[1 secret redacted (PLUG_PASSWORD); what this means: agent_api_docs({search: "Secrets"})]');
});

test("the worker passes the run's own toolset, so a `pointer` run without agent_api_docs gets no pointer", () => {
    // sw-run-host.ts builds the count line of every tool result bound for the model; the toolset it passes decides
    // what the `pointer` arm measures. `modelTools` is the list the model is offered (the same one sent as its tools).
    const host = fs.readFileSync(path.join(ROOT, "src/sw/sw-run-host.ts"), "utf8");
    assert.equal(host.split("withSecretsPointer(").length - 1, 1, "one call");
    assert.deepEqual([...host.matchAll(/withSecretsPointer\(redactedNote\(r\.counts\), (\w+)\)/g)].map((m) => m[1]), ["modelTools"]);
    assert.match(host, /const toolDefs = modelTools\.map\(/, "modelTools is what the model is offered");
});

test("the build refuses an arm it does not know, before building anything", () => {
    const r = spawnSync(process.execPath, ["build.mjs", "--outdir", "dist-never", "--define", '__SECRETS_DOCS__="pointers"'], { cwd: ROOT, encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /__SECRETS_DOCS__ must be "none", "search" or "pointer", got "pointers"/);
    assert.ok(!fs.existsSync(path.join(ROOT, "dist-never")) && !fs.existsSync(path.join(ROOT, "dist-never.stage")));
});

// --- a `search` build ---

test("a `search` or `pointer` build names the section by its gloss in the default view, a search returns it, and only a `pointer` build with agent_api_docs points at it", () => {
    const script = `
        globalThis.__SECRETS_DOCS__ = process.env.ARM;
        const { apiDocsTool } = await import(${JSON.stringify(path.join(ROOT, "src/tools/api-docs-tool.ts"))});
        const { secretsSection, SECRETS_DOCS_ARM } = await import(${JSON.stringify(path.join(ROOT, "src/tools/secrets-docs-arm.ts"))});
        const t = apiDocsTool((d) => d, { invocation: async () => null, config: async () => null });
        const { withSecretsPointer } = await import(${JSON.stringify(path.join(ROOT, "src/tools/secrets-docs-arm.ts"))});
        const note = "\\n[1 secret redacted (PLUG_PASSWORD)]";
        const pointed = { withDocs: withSecretsPointer(note, [{ name: "exec" }, { name: "agent_api_docs" }]), withoutDocs: withSecretsPointer(note, [{ name: "exec" }]) };
        const out = { arm: SECRETS_DOCS_ARM, view: await t.run({}), search: await t.run({ search: "Secrets" }), body: secretsSection(), pointed };
        console.log(JSON.stringify(out));`;
    for (const which of ["search", "pointer"]) {
        const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: ROOT, encoding: "utf8", env: { ...process.env, ARM: which } });
        assert.equal(r.status, 0, r.stderr);
        const out = JSON.parse(r.stdout.trim().split("\n").at(-1));
        assert.equal(out.arm, which);
        assert.ok(out.view.includes(`"Secrets" (${arm.SECRETS_GLOSS})`), "the default view names it by its gloss");
        assert.ok(out.search.includes(out.body), "the search returns the whole section");
        assert.equal(out.pointed.withoutDocs, "\n[1 secret redacted (PLUG_PASSWORD)]", `${which} build: no agent_api_docs, no pointer`);
        assert.equal(out.pointed.withDocs.includes(arm.SECRETS_POINTER), which === "pointer", `${which} build: the pointer with agent_api_docs`);
    }
});
