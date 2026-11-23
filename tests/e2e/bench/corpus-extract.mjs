// corpus-extract.mjs — a corpus sweep (specs/corpus.bench.ts) read into one record per python_exec cell: the run, its
// task and stratum, the hashes of the system prompt and the tool descriptions it ran under (run.json's `config`), and per
// cell its code beside its live outcome (inside the read-only dialect or asked; the refusal when asked, from the step's
// own events, since the export keeps it only on a step still awaiting approval; whether it raised) and its class under
// ruling 102 (docs/plan/repl/README.md): `classA` is a cell inside the dialect with no earlier cell of its run outside
// it. A call whose arguments were refused before its code ran (`outcome: "not run"`, though the step is recorded
// `sandbox`) is neither inside nor outside, and leaves the class as it was. That reads one worker per run, the bench's case; a run whose worker was reaped and restarted between cells would
// return to class A, which the export does not show.
//
//   node tests/e2e/bench/corpus-extract.mjs <sweep dir> [out.jsonl]     (default <sweep dir>/corpus.jsonl)
//
// The record holds cell CODE, so it stays in the sweep's git-ignored folder; anything committed from it (a notebook's
// extract) holds features only. A cell that raised is kept: an error is data.

import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { FORM_TASKS, TASKS, CORPUS_VERSION } from "../../../examples/corpus/tables.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const STRATUM = new Map([...TASKS, ...FORM_TASKS].map((t) => [`corpus-${t.id}`, t.stratum ?? "files"]));

/** Every python_exec step in an exported run, in the order the run took them. */
function cellsOf(runJson) {
    const out = [];
    const walk = (o) => {
        if (Array.isArray(o)) { for (const v of o) walk(v); return; }
        if (!o || typeof o !== "object") return;
        if (o.tool === "python_exec" && o.arguments && typeof o.arguments === "object" && "code" in o.arguments) { out.push(o); return; }
        for (const v of Object.values(o)) walk(v);
    };
    walk(runJson.session);
    return out.sort((a, b) => Number(a.seq ?? a.step) - Number(b.seq ?? b.step));
}

/** What a cell did live: "inside" (finished in the dialect, no card), "asked" (refused inside, approved, rerun on the full
 *  path), or the approval as recorded when it is neither. */
const outcomeOf = (approval) => (approval === "sandbox" ? "inside" : approval === "user" || approval === "auto" ? "asked" : approval ?? "unknown");

/** A hash of a value as the export holds it, or null when it is absent. */
const hashOf = (v) => (v == null ? null : sha(typeof v === "string" ? v : JSON.stringify(v)));

/** The run's attached files as its /files mount holds them (`/files/attached/<id>/<name>`), read from the framing the
 *  model was sent (`<file name="…" … pointer="@file:<id>">`, whole or outlined). */
function filesOf(runText) {
    const out = [];
    for (const m of runText.matchAll(/<file name=\\"([^"\\]+)\\"[^>]*? pointer=\\"@file:([0-9a-f]+)\\"/g))
        if (!out.some((f) => f.id === m[2])) out.push({ name: m[1], id: m[2] });
    return out;
}

/** Did the cell run at all? A call whose arguments were refused before any code ran (a `tables` source that is not a
 *  selector, URL or pointer) comes back as the tool's own error, with the step still recorded `sandbox`. */
const ranOf = (result) => !/^Error: (ml\.)?pythonExec\b/.test(String(result ?? ""));

/** Each step's refusal (`askWhy`), by its seq, from the step events the run streamed: the event that put it before the
 *  gate carries it, and the step's later events and its export do not. */
function asksBySeq(events) {
    const out = new Map();
    for (const e of Array.isArray(events) ? events : []) if (e?.kind === "agent-step" && e.askWhy) out.set(String(e.seq ?? e.step), e.askWhy);
    return out;
}

/** Each cell's record, over every run of a sweep. */
export async function extract(sweepDir) {
    const rows = [];
    async function visit(dir) {
        const names = await readdir(dir, { withFileTypes: true }).catch(() => []);
        if (names.some((n) => n.name === "run.json")) {
            const cell = JSON.parse(await readFile(path.join(dir, "cell.json"), "utf8").catch(() => "{}"));
            const runText = await readFile(path.join(dir, "run.json"), "utf8");
            const run = JSON.parse(runText);
            const files = filesOf(runText);
            const events = JSON.parse(await readFile(path.join(dir, "events.json"), "utf8").catch(() => "[]"));
            const config = run.session?.config ?? {};
            const system = hashOf(config.system), tools = hashOf(config.tools);
            const asks = asksBySeq(events);
            let left = false;   // a cell of this run has run outside the dialect: its worker left class A
            cellsOf(run).forEach((st, i) => {
                const err = st.renderOut?.error ?? null;
                const ran = ranOf(st.result);
                const outcome = ran ? outcomeOf(st.approval) : "not run";
                const classA = outcome === "inside" && !left;
                if (outcome !== "inside" && outcome !== "not run") left = true;
                rows.push({
                    corpus: CORPUS_VERSION, build: run.generator?.build?.shortCommit ?? null, run: cell.hash ?? null, task: cell.taskId ?? null, stratum: STRATUM.get(cell.taskId) ?? null,
                    model: cell.combo?.model ?? null, repeat: cell.repeat ?? null, system, tools,
                    right: cell.measurement?.succeeded ?? null, cell: i, step: st.seq ?? st.step,
                    outcome, classA, approval: st.approval ?? null, askWhy: st.askWhy ?? asks.get(String(st.seq ?? st.step)) ?? null,
                    raised: err != null, error: err, code: st.arguments.code, tables: st.arguments.tables ?? null,
                    ran, files, result: st.result ?? null, think: config.think ?? null, dir: path.relative(sweepDir, dir),
                });
            });
            return;
        }
        // history/ holds the runs a later one replaced (another build, or a rerun): a sweep's record is its current runs
        for (const n of names) if (n.isDirectory() && n.name !== "history") await visit(path.join(dir, n.name));
    }
    await visit(sweepDir);
    return rows;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
    const [dir, out] = process.argv.slice(2);
    if (!dir) { console.error("usage: node tests/e2e/bench/corpus-extract.mjs <sweep dir> [out.jsonl]"); process.exit(2); }
    const rows = await extract(dir);
    const file = out ?? path.join(dir, "corpus.jsonl");
    await writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
    const runs = new Set(rows.map((r) => r.run)).size;
    console.log(`${rows.length} cells from ${runs} runs → ${file}`);
}
