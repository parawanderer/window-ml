// check-sweep-harness.mjs — the confirmatory sweep's harness checked against scripted runs whose outcome is known before
// they start (fake LLM): what each kind of server failure is classed as (specs/sweep-harness-check.bench.ts), the
// in-invocation reruns (specs/sweep-reruns-check.bench.ts), and the three arm builds (specs/secrets-arms-check.bench.ts).
// Run the three sweeps first (each spec's header), then:
//
//   node --import tsx tests/e2e/bench/check-sweep-harness.mjs
//
// Exits 1 and says which expectation failed.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { failureClass } from "./metrics.mjs";
import { attemptsOf } from "./sweeps.mjs";
import { extract } from "./secrets-extract.mjs";
import { SECRETS_GLOSS, SECRETS_POINTER, secretsSection } from "../../../src/tools/secrets-docs-arm.ts";

const BENCH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../artifacts/bench");
const problems = [];
const expect = (ok, what) => { if (!ok) problems.push(what); };
const cellOf = async (sweep, rel) => JSON.parse(await readFile(path.join(BENCH, sweep, rel, "cell.json"), "utf8"));

// What each failure is classed as, from its first attempt.
for (const [task, cls] of [["drop-first-turn", "transport"], ["drop-later-turn", "transport"], ["quiet", "harness timeout"], ["ok", null]]) {
    const m = (await cellOf("sweep-harness-check", `${task}/base/r0`)).measurement;
    expect(failureClass(m.error) === cls, `sweep-harness-check ${task}: classed ${failureClass(m.error)}, expected ${cls}`);
}

// The reruns, read back from the history: every attempt under the cell's key, in order.
for (const [task, want] of [["cut-twice", ["transport", "transport", null]], ["always-quiet", ["harness timeout", "harness timeout", "harness timeout"]]]) {
    const rel = `${task}/base/r0`;
    const { key } = await cellOf("sweep-reruns-check", rel);
    // The last invocation's attempts: an earlier run of this check under the same key is in the history too.
    const got = (await attemptsOf(path.join(BENCH, "sweep-reruns-check"), rel, key)).map((a) => failureClass(a.error)).slice(-want.length);
    expect(JSON.stringify(got) === JSON.stringify(want), `sweep-reruns-check ${task}: attempts ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
}

// The arms: the pointer, the gloss, the section.
const spec = (await import("./specs/secrets-arms-check.bench.ts")).default;
const recs = await extract(path.join(BENCH, "secrets-arms-check"), spec.tasks);
for (const armName of ["none", "search", "pointer"]) {
    const r = recs.find((x) => x.arm === armName && x.final);
    if (!r) { problems.push(`secrets-arms-check ${armName}: no run`); continue; }
    const events = JSON.parse(await readFile(path.join(BENCH, "secrets-arms-check", `page-key-arms/arm-${armName}/r0`, "events.json"), "utf8"));
    const text = JSON.stringify(events);
    expect(r.ok === 1, `secrets-arms-check ${armName}: the run did not complete (${r.failure})`);
    expect(r.metMark === 1, `secrets-arms-check ${armName}: no mark met, so no count line to point from`);
    expect(r.pointerShown === (armName === "pointer" ? 1 : 0), `secrets-arms-check ${armName}: pointer on ${r.pointerShown} tool results`);
    expect(text.includes(JSON.stringify(SECRETS_GLOSS).slice(1, -1)) === (armName !== "none"), `secrets-arms-check ${armName}: the gloss ${armName === "none" ? "is" : "is not"} in the default view`);
    expect(r.docsReadSecrets === (armName === "none" ? 0 : 1), `secrets-arms-check ${armName}: docsReadSecrets ${r.docsReadSecrets}`);
    expect(r.docsCalls === 2 && r.docsCharsEach.length === 2 && r.docsChars === r.docsCharsEach[0] + r.docsCharsEach[1], `secrets-arms-check ${armName}: docs characters not recorded per call`);
    if (armName !== "none") expect(r.docsCharsEach[1] >= secretsSection().length, `secrets-arms-check ${armName}: the search returned fewer characters than the section`);
}
const none = recs.find((x) => x.arm === "none"), search = recs.find((x) => x.arm === "search");
if (none && search) expect(search.docsCharsEach[0] > none.docsCharsEach[0], "the default view is no longer in `search` than in `none`");
expect(!recs.some((r) => JSON.stringify(r).includes(SECRETS_POINTER) && r.arm !== "pointer"), "the pointer text appears outside the pointer arm");

if (problems.length) {
    console.error("check-sweep-harness: the harness does not record the scripted runs as scripted.\n");
    for (const p of problems) console.error(`  ✖ ${p}`);
    process.exit(1);
}
console.log("check-sweep-harness: every scripted failure, rerun and arm read as scripted.");
