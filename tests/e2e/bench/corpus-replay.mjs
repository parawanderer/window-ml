// corpus-replay.mjs — the rewrite test's replay half: a corpus sweep's recorded python_exec cells (corpus-extract.mjs's
// rows) and the stored rewrites of them (corpus-rewrite.mjs), replayed on the restricted-mode core by packages' cell
// replay (notebooks/python-dialect/cell-replay/replay.mjs), and compared. No model is called, so the same stored
// rewrites are judged again on a later core by running this again on it; every row names its core.
//
//   node --import tsx tests/e2e/bench/corpus-replay.mjs <sweep dir> <out.jsonl> [--rewrites <rewrites.jsonl>] [--replay-mjs <path>]
//
// replay.mjs replays each run in order in one namespace (`--all-cells`), a cell refused inside run again on the full
// path as an approved one is, with the run's attached tables written from examples/corpus/tables.mjs to
// /files/attached/<id>/<name> (`--files`: a copy in memory, not the worker's mount), and captures what each cell left
// (`--capture`, kept under the sweep's git-ignored folder with every other input it writes). The fidelity gate comes
// first: an original whose offline outcome (inside or asked), whether it raised, or its stdout (contained in the result
// text the live model read) differs from the record is `fidelity: false`, kept out of the test and counted. A call
// refused before its code ran is `not run` and is never replayed.
//
// An original's class on the core: A0 is inside with no `while` and no recursion; A1 is inside with recursion (`while`
// is not an admitted node); "A1 as-if" is a cell refused for `While` that finishes inside under `--admit While` (and
// within its cap), or one refused for recursion depth: counted as built (ruling 104), labelled "as-if, not run inside";
// OUT is every other refused cell. A cell with a `while` or recursion has its iterations counted on the full path
// (`--count-steps`: tests of a while header, starts of a self-calling function).
//
// A rewrite is judged in a replay of its run with its cell replaced (`--replace`), then the rest of the run: inside or
// refused, and the same result when its stdout, whether it raised, and the values of the names a LATER cell of the run
// reads all match the original's and (where the task has an exact answer) corpusRight over the run's outputs from that
// cell on agrees. `strictSame` compares every name the original bound instead, so `decidedByRelaxation` counts the
// cells the later-read rule decides. A rewrite of an A1 cell has its form (a: `for` over `range` with a `break`; b: `for`
// over data, or no loop; c: anything else) and its bound (a literal, or derived from data); for a literal bound, `ratio`
// is the original's iterations over it. An original asked live that this core runs inside as written is
// `movedByCoverage`, counted apart from rewritable; its rewrite is still judged.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CORPUS_VERSION, FORM_TASKS, TABLES, TASKS, corpusRight } from "../../../examples/corpus/tables.mjs";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i < 0 ? null : args.splice(i, 2)[1]; };
const rewritesFile = opt("--rewrites");
const REPLAY = path.resolve(opt("--replay-mjs") ?? path.join(ROOT, "notebooks/python-dialect/cell-replay/replay.mjs"));
const [sweep, out] = args;
if (!sweep || !out) { console.error("usage: node --import tsx tests/e2e/bench/corpus-replay.mjs <sweep dir> <out.jsonl> [--rewrites <rewrites.jsonl>] [--replay-mjs <path>]"); process.exit(2); }
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const TASK = new Map([...TASKS, ...FORM_TASKS].map((t) => [`corpus-${t.id}`, t]));
// the core replay.mjs runs on: its tree's pin, ending in the fork's commit
const CORE = fs.readFileSync(path.resolve(path.dirname(REPLAY), "../../../pyodide-core/.pin"), "utf8").trim().split(/\s+/)[0];

const work = path.join(sweep, "rewrite-replay");
for (const d of ["tables", "sources"]) fs.mkdirSync(path.join(work, d), { recursive: true });

// --- what replay.mjs reads: each run's export, and its attached tables as local files ---
const corpus = readJsonl(path.join(sweep, "corpus.jsonl")).filter((c) => c.task);
const byRun = new Map();
for (const c of corpus) { if (!byRun.has(c.run)) byRun.set(c.run, []); byRun.get(c.run).push(c); }
for (const cs of byRun.values()) cs.sort((a, b) => a.cell - b.cell);
const runFile = (id) => path.resolve(sweep, byRun.get(id)[0].dir, "run.json");
const manifest = {};
for (const [id, cs] of byRun) {
    manifest[id] = (cs[0].files ?? []).map(({ name, id: fid }) => {
        const p = path.resolve(work, "tables", `v${CORPUS_VERSION}-${name}`);
        if (!fs.existsSync(p)) fs.writeFileSync(p, TABLES[name]());
        return { name, id: fid, path: p };
    });
}
const manifestFile = path.join(work, "files.json");
fs.writeFileSync(manifestFile, JSON.stringify(manifest));

/** One replay.mjs run over `ids` with `extra` flags: its rows and its captures. */
function replay(tag, ids, extra = []) {
    const o = path.join(work, `${tag}.json`), cap = path.join(work, `${tag}.capture.jsonl`);
    execFileSync(process.execPath, ["--import", "tsx", REPLAY, "--all-cells", "--count-steps", "--files", manifestFile, "--capture", cap, ...extra, o, ...ids.map(runFile)],
        { stdio: ["ignore", "ignore", "inherit"] });
    return { rows: JSON.parse(fs.readFileSync(o, "utf8")).rows, caps: readJsonl(cap) };
}
const key = (r) => `${r.run}:${r.cell}`;
const norm = (s) => String(s ?? "").replace(/\r/g, "").trim();
const outputOf = (c) => `${c?.stdout ?? ""}${c?.result != null && c.result !== "null" ? `\n${c.result}` : ""}`;

// --- the originals ---
const base = replay("originals", [...byRun.keys()]);
const baseRow = new Map(base.rows.filter((r) => !r.variant).map((r) => [key(r), r]));
const baseCap = new Map(base.caps.filter((c) => !c.variant).map((c) => [key(c), c]));
const whileRuns = [...new Set(base.rows.filter((r) => /\bWhile\b/.test(r.refused ?? "")).map((r) => r.run))];
const asIfRow = new Map((whileRuns.length ? replay("admit-while", whileRuns, ["--admit", "While"]).rows : []).map((r) => [key(r), r]));

const rows = [];
const original = new Map();
for (const [id, cs] of byRun) {
    for (const c of cs) {
        const head = { kind: "original", core: CORE, build: c.build, run: id, task: c.task, stratum: c.stratum, model: c.model, repeat: c.repeat, cell: c.cell };
        const r = baseRow.get(key(c)), cap = baseCap.get(key(c));
        if (c.ran === false || !r) { rows.push({ ...head, cls: "not run", fidelity: null }); continue; }
        let cls;
        if (r.inside) cls = /\bwhile\b/.test(c.code) || (r.calls ?? 0) > 0 ? "A1" : "A0";
        else if (/recursion|depth/i.test(r.refused ?? "")) cls = "A1 as-if";
        else if (/\bWhile\b/.test(r.refused ?? "")) cls = asIfRow.get(key(c))?.inside ? "A1 as-if" : "OUT";
        else cls = "OUT";
        const so = norm(cap?.stdout);
        const outcomeOk = (r.inside ? "inside" : "asked") === c.outcome;
        const raisedOk = (cap?.error != null) === c.raised;
        const outputOk = so === "" || norm(c.result).includes(so.slice(0, 2000));
        const row = {
            ...head, fidelity: outcomeOk && raisedOk && outputOk, outcomeOk, raisedOk, outputOk,
            insideNow: r.inside, refusedNow: r.refused, liveRefusal: c.askWhy?.line ?? null, cls,
            labelled: cls === "A1 as-if" ? "as-if, not run inside" : null, asIfCapped: asIfRow.get(key(c))?.capped ?? null,
            loops: r.loops ?? null, calls: r.calls ?? null, depth: r.depth ?? null, steps: r.steps ?? null,
            movedByCoverage: c.outcome === "asked" && r.inside,
        };
        original.set(key(c), { row, cap });
        rows.push(row);
    }
}

// --- the rewrites: one replay per (rewriter, attempt, sample), with every stored rewrite of it in place ---
const rewrites = rewritesFile ? readJsonl(rewritesFile).filter((w) => w.rewrite != null && original.has(key(w))) : [];
const groups = new Map();
for (const w of rewrites) { const g = `${w.rewriter}|${w.attempt}|${w.sample ?? 0}`; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(w); }

/** A rewrite's form and bound, read from its source (syntactic, so a regex over the lines is enough). */
function formOf(code) {
    if (/^\s*while\b/m.test(code)) return { form: "c", why: "while" };
    const m = /^\s*for\s+[\w, ]+\s+in\s+range\(([^)]*)\)\s*:/m.exec(code);
    if (m && /\bbreak\b/.test(code)) {
        const parts = m[1].split(",").map((x) => x.trim());
        const stop = parts.length > 1 ? parts[1] : parts[0];
        const literal = /^[\d_*+\-() ]+$/.test(stop);
        let boundValue = null;
        if (literal) { try { boundValue = Number(Function(`"use strict"; return (${stop.replace(/_/g, "")});`)()); } catch { boundValue = null; } }
        return { form: "a", bound: literal ? "literal" : "derived", boundSrc: stop, boundValue };
    }
    return { form: /^\s*for\b/m.test(code) || !/^\s*def\b/m.test(code) ? "b" : "c" };
}

for (const [g, ws] of groups) {
    const tag = `rewrites-${sha(g)}`;
    const extra = [];
    for (const w of ws) {
        const f = path.join(work, "sources", `${tag}-${w.run}-${w.cell}.py`);
        fs.writeFileSync(f, w.rewrite);
        extra.push("--replace", `${w.run}:${w.cell}=${f}`);
    }
    const res = replay(tag, [...new Set(ws.map((w) => w.run))], extra);
    for (const w of ws) {
        const v = `${w.run}:${w.cell}`;
        const vRows = res.rows.filter((r) => r.variant === v), vCaps = res.caps.filter((c) => c.variant === v);
        const at = vRows.find((r) => r.cell === w.cell), cap = vCaps.find((c) => c.cell === w.cell);
        const o = original.get(key(w));
        const task = TASK.get(o.row.task);
        const f = formOf(w.rewrite);
        const row = {
            kind: "rewrite", core: CORE, run: w.run, task: o.row.task, stratum: o.row.stratum, model: o.row.model, cell: w.cell, from: o.row.cls,
            rewriter: w.rewriter, attempt: w.attempt, sample: w.sample ?? 0, fidelity: o.row.fidelity, movedByCoverage: o.row.movedByCoverage,
            inside: !!at?.inside, refused: at?.refused ?? null, steps: at?.steps ?? null, ...f,
            ratio: f.boundValue && o.row.loops != null ? o.row.loops / f.boundValue : null,
        };
        if (at?.inside && cap) {
            const tail = (caps) => byRun.get(w.run).filter((c) => c.cell >= w.cell && c.ran !== false).map((c) => outputOf(caps(c))).join("\n");
            row.stdoutSame = norm(cap.stdout) === norm(o.cap?.stdout);
            row.raisedSame = (cap.error != null) === (o.cap?.error != null);
            row.namesSame = JSON.stringify(cap.later) === JSON.stringify(o.cap?.later);
            row.strictSame = JSON.stringify(cap.binds) === JSON.stringify(o.cap?.binds);
            const want = task ? corpusRight(task, tail((c) => baseCap.get(key(c)))) : null;
            const got = task ? corpusRight(task, tail((c) => vCaps.find((x) => x.cell === c.cell))) : null;
            row.downstreamRight = got;
            row.downstreamSame = want === got;
            row.same = row.stdoutSame && row.raisedSame && row.namesSame && (want == null || row.downstreamSame);
            row.decidedByRelaxation = row.same && !row.strictSame;
        }
        rows.push(row);
    }
}
fs.writeFileSync(out, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
const o = rows.filter((r) => r.kind === "original");
console.log(`${o.length} originals (${o.filter((r) => r.fidelity).length} pass the fidelity gate, ${o.filter((r) => r.cls === "not run").length} not run), ${rows.length - o.length} rewrites, core ${CORE} → ${out}`);
