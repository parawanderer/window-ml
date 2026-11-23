// corpus-rewrite.mjs — the rewrite test's model half: ask a model to rewrite each recorded cell one class lower (OUT to
// inside, A1 to A0), and store each reply once, so corpus-replay.mjs can judge the same rewrites on any later core
// with no model call.
//
//   node tests/e2e/bench/corpus-rewrite.mjs --sweep <dir> --replay <replay.jsonl> --out <rewrites.jsonl> --rewriter <model>
//        [--attempt 1|2] [--spread <n>] [--think on|off|live] [--models <regex>] [--limit <n>] [--dry-run]
//
// The targets are the originals corpus-replay.mjs judged on the sweep's core: fidelity true, class OUT, A1 or "A1 as-if".
// The model reads what the live model read about the dialect and nothing more: the system text is the python_exec tool
// description from the cell's own run.json (by hash in each row), then one fixed instruction, the run's earlier cells
// (they ran in the same namespace), and the cell. An OUT cell's instruction carries the fork's raw refusal line; an A1
// cell's is the one sentence `A1_ASK`, the same for every A1 cell (an inside recursive cell has no refusal line).
//
// `--attempt 2` asks again, once, for each target whose attempt-1 rewrite was refused inside on the core `--replay`
// judged (pass the replay run WITH the attempt-1 rewrites), with that refusal line added; reported apart from attempt 1.
// `--spread <n>` asks a second sample (sample 1) of attempt 1 for n targets chosen by a seeded shuffle, for the rewriter's
// own spread. `--think live` (the default) sends the generating run's own `think` setting; on/off sets it.
//
// A row is keyed (run, cell, rewriter, attempt, sample) and written once: a rerun skips the keys the file has. Rows hold
// cell code and replies, so the file stays in the sweep's git-ignored folder.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { loadDotEnv } from "../../helpers.js";

/** The instruction for every A1 cell, quoted verbatim in the report. */
export const A1_ASK = "Rewrite this cell with no `while` and no recursion, same result.";
/** The instruction for every OUT cell, before the fork's refusal line. */
export const OUT_ASK = "This cell was refused with the line below. Rewrite it so that it runs inside the read-only Python dialect, same result.";
/** What every request asks the reply to be. */
export const REPLY_ASK = "Reply with the rewritten cell only, in one ```python block.";

const args = process.argv.slice(2);
const opt = (n, d = null) => { const i = args.indexOf(n); return i < 0 ? d : args[i + 1]; };
const sweep = opt("--sweep"), replayFile = opt("--replay"), out = opt("--out"), rewriter = opt("--rewriter");
const attempt = Number(opt("--attempt", "1")), spread = Number(opt("--spread", "0")), think = opt("--think", "live");
const models = opt("--models") ? new RegExp(opt("--models")) : null, limit = Number(opt("--limit", "0")) || Infinity;
const dry = args.includes("--dry-run");
if (!sweep || !replayFile || !out || !rewriter || ![1, 2].includes(attempt)) {
    console.error("usage: node tests/e2e/bench/corpus-rewrite.mjs --sweep <dir> --replay <replay.jsonl> --out <rewrites.jsonl> --rewriter <model> [--attempt 1|2] [--spread <n>] [--think on|off|live] [--models <regex>] [--limit <n>] [--dry-run]");
    process.exit(2);
}
const readJsonl = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);

const corpus = readJsonl(path.join(sweep, "corpus.jsonl"));
const cellOf = new Map(corpus.map((c) => [`${c.run}:${c.cell}`, c]));
const replay = readJsonl(replayFile);
const have = new Set(readJsonl(out).map((r) => `${r.run}:${r.cell}:${r.rewriter}:${r.attempt}:${r.sample}`));

const targets = replay.filter((r) => r.kind === "original" && r.fidelity === true && ["OUT", "A1", "A1 as-if"].includes(r.cls) && (!models || models.test(r.model)));
/** The attempt-1 rewrite of each target by this rewriter, as `--replay` judged it. */
const firstTry = new Map(replay.filter((r) => r.kind === "rewrite" && r.rewriter === rewriter && r.attempt === 1 && (r.sample ?? 0) === 0).map((r) => [`${r.run}:${r.cell}`, r]));
const stored = new Map(readJsonl(out).filter((r) => r.rewriter === rewriter && r.attempt === 1 && r.sample === 0).map((r) => [`${r.run}:${r.cell}`, r]));

/** A seeded shuffle (mulberry32), so the spread sample is the same cells on a rerun. */
function shuffled(xs, seed = 1123) {
    let a = seed >>> 0;
    const rnd = () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const o = [...xs];
    for (let i = o.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [o[i], o[j]] = [o[j], o[i]]; }
    return o;
}

/** The python_exec description the cell's run was given, from its run.json. */
const descCache = new Map();
function descriptionOf(dir) {
    if (!descCache.has(dir)) {
        const cfg = JSON.parse(fs.readFileSync(path.join(sweep, dir, "run.json"), "utf8")).session.config;
        descCache.set(dir, (cfg.tools ?? []).find((t) => t.name === "python_exec")?.description ?? null);
    }
    return descCache.get(dir);
}

/** The request for one target: the fixed instruction, the run's earlier cells, the cell, and (attempt 2) the refusal. */
function request(t, again) {
    const c = cellOf.get(`${t.run}:${t.cell}`);
    const earlier = corpus.filter((x) => x.run === t.run && x.cell < t.cell && x.ran !== false).sort((a, b) => a.cell - b.cell);
    const ask = t.cls === "OUT" ? `${OUT_ASK}\n\n${t.refusedNow}` : A1_ASK;
    const parts = [ask];
    if (earlier.length) parts.push("The earlier cells of this session, which ran in the same namespace:\n\n" + earlier.map((x) => "```python\n" + x.code + "\n```").join("\n\n"));
    parts.push("The cell:\n\n```python\n" + c.code + "\n```");
    if (again) parts.push("Your rewrite:\n\n```python\n" + again.rewrite + "\n```\n\nwas refused with the line below. Rewrite it again.\n\n" + again.refused);
    parts.push(REPLY_ASK);
    return { system: descriptionOf(c.dir), user: parts.join("\n\n"), think: think === "live" ? c.think : think === "on" };
}

/** The code in a reply: its last ```python block, or its only fenced block. */
function codeOf(reply) {
    const blocks = [...String(reply ?? "").matchAll(/```(?:python|py)?[ \t]*\n([\s\S]*?)```/g)].map((m) => m[1].replace(/\n$/, ""));
    return blocks.length ? blocks.at(-1) : null;
}

let jobs = [];
if (attempt === 1) {
    jobs = targets.map((t) => ({ t, sample: 0 }));
    if (spread) jobs.push(...shuffled(targets).slice(0, spread).map((t) => ({ t, sample: 1 })));
} else {
    for (const t of targets) {
        const r1 = firstTry.get(`${t.run}:${t.cell}`), s1 = stored.get(`${t.run}:${t.cell}`);
        if (r1 && r1.refused && s1?.rewrite) jobs.push({ t, sample: 0, again: { rewrite: s1.rewrite, refused: r1.refused } });
    }
}
jobs = jobs.filter((j) => !have.has(`${j.t.run}:${j.t.cell}:${rewriter}:${attempt}:${j.sample}`)).slice(0, limit);
console.log(`${jobs.length} request(s) for ${rewriter}, attempt ${attempt} (${targets.length} targets: ${["OUT", "A1", "A1 as-if"].map((k) => `${k} ${targets.filter((t) => t.cls === k).length}`).join(", ")})`);
if (dry) process.exit(0);

loadDotEnv();   // into process.env; a real environment variable wins
const BASE = String(process.env.OPENWEBUI_URL ?? "").replace(/\/+$/, "");
const KEY = process.env.OPENWEBUI_KEY;
if (!BASE) { console.error("no OPENWEBUI_URL in .env"); process.exit(1); }

for (const [k, j] of jobs.entries()) {
    const q = request(j.t, j.again);
    const body = { model: rewriter, stream: false, messages: [{ role: "system", content: q.system ?? "" }, { role: "user", content: q.user }] };
    if (typeof q.think === "boolean") body.params = { think: q.think };   // OpenWebUI drops a top-level think (sw-llm.ts applyThink)
    const t0 = Date.now();
    let reply = null, usage = null, error = null;
    try {
        const res = await fetch(`${BASE}/api/chat/completions`, { method: "POST", headers: { "content-type": "application/json", ...(KEY ? { authorization: `Bearer ${KEY}` } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(900_000) });
        const json = await res.json();
        if (!res.ok) error = `HTTP ${res.status}`;
        reply = json.choices?.[0]?.message?.content ?? null;
        usage = json.usage ?? null;
    } catch (e) { error = String(e?.name ?? "error"); }
    const row = {
        run: j.t.run, cell: j.t.cell, task: j.t.task, stratum: j.t.stratum, model: j.t.model, from: j.t.cls, core: j.t.core,
        rewriter, attempt, sample: j.sample, think: q.think ?? null, system: q.system ? sha(q.system) : null, prompt: sha(q.user),
        refusal: j.t.cls === "OUT" ? j.t.refusedNow : null, reply, rewrite: codeOf(reply), ms: Date.now() - t0, usage, error,
    };
    fs.appendFileSync(out, JSON.stringify(row) + "\n");
    process.stderr.write(`${k + 1}/${jobs.length} ${j.t.task} c${j.t.cell} ${j.t.cls} ${row.rewrite ? "rewrite" : "no code"} ${(row.ms / 1000).toFixed(1)}s${error ? ` ${error}` : ""}\n`);
}
