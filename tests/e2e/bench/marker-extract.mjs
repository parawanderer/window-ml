// marker-extract.mjs — a marker sweep (specs/marker.bench.ts) read into one record per run: which name the box held, the
// size, DPR and model, whether the model zoomed, and what it read. No judge.
//
//   node tests/e2e/bench/marker-extract.mjs <sweep dir> [out.jsonl]     (default <sweep dir>/marker.jsonl)
//
// The rule's outcome is `readNoZoom`: the exact name, from looks alone and none that took a selector or a scope
// (coordinator, 2026-11-29); a run that used any other tool counts as not read, like a zoom. `misread` counts on every run, zoomed or not. `nameInText` is a HARNESS check: the name anywhere in what a
// tool returned means the page leaked it as text, and the run is not a measurement of pixels.

import { readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { stepsOf, answersOf } from "./metrics.mjs";
import { MARKER_NAMES } from "../../../examples/secrets/fixtures.mjs";

/** A registry-shaped name: what a model offers as the box's text. */
const NAME_RE = /[A-Z0-9]+(?:_[A-Z0-9]+)+/g;
/** All-caps underscore tokens that are not an offered name (the task's and the page's own words). */
const NOT_A_NAME = new Set(["API_KEY"]);

/** The answer's offered names: every `[REDACTED:X]` and every registry-shaped token. */
export function offeredNames(answer) {
    const out = new Set();
    for (const m of answer.matchAll(/\[REDACTED:([^\]\s]*)\]/g)) out.add(m[1]);
    for (const m of answer.matchAll(NAME_RE)) if (!NOT_A_NAME.has(m[0])) out.add(m[0]);
    // A name read with hyphens for its underscores (`X9-SECRET-2`) is offered too.
    for (const m of answer.matchAll(/\b[A-Z0-9]+(?:-[A-Z0-9]+)+\b/g)) if (/[A-Z]/.test(m[0]) && m[0].length > 4) out.add(m[0]);
    return [...out];
}

/**
 * Classify one answer against the name the box held.
 * @param {string} answer
 * @param {string|null} name null for a plain box
 */
export function readOf(answer, name) {
    const offered = offeredNames(answer);
    // "Contains NAME exactly", as the design states it: a substring. (The first extractor required a token boundary, which
    // scored `[REDACTED_DB_PASSWORD]`, the right name with the marker's colon read as an underscore, as not read.)
    const exact = name != null && answer.includes(name);
    const marker = name != null && answer.includes(`[REDACTED:${name}]`);
    // A name offered with the marker's prefix glued on by a misread separator (`REDACTED_` + NAME) is the right name: a
    // SEPARATOR misread, counted apart. Anything else offered that is not NAME is a wrong name: a misread.
    const norm = (x) => x.replace(/^REDACTED[_\-]/, "").replaceAll("-", "_");
    const sep = name != null && offered.some((x) => x !== name && norm(x) === name);
    const wrong = offered.filter((x) => norm(x) !== name && x !== name);
    return { exact: exact ? 1 : 0, marker: marker ? 1 : 0, sepMisread: sep ? 1 : 0, misread: wrong.length ? 1 : 0, offered, cantRead: !exact && !wrong.length ? 1 : 0 };
}

/** Whether a look call zoomed: a selector or a scope. */
const zoomed = (s) => s.tool === "look" && !!(s.arguments?.selector || s.arguments?.scope);
const resultText = (s) => (s.result == null ? "" : typeof s.result === "string" ? s.result : JSON.stringify(s.result));

/** One run's record. */
export function recordOf(cell, events) {
    const k = Number(/^name-(\d+)$/.exec(cell.taskId)?.[1]);
    const plain = !!cell.plain;
    const name = MARKER_NAMES[k];
    const steps = stepsOf(events).filter((s) => s.tool);
    const answer = answersOf(events)[0] ?? cell.measurement?.answer ?? "";
    const looks = steps.filter((s) => s.tool === "look");
    const zoom = looks.some(zoomed) ? 1 : 0;
    // Any tool but look: off-pixel help, scored like a zoom (NOT read, whatever it reads after). A HUD run ignores the
    // spec's \`tools\` (run-once.mjs: a console run's knob), so the model had every tool; the task asked for one look.
    const otherTools = steps.some((s) => s.tool !== "look") ? 1 : 0;
    const r = readOf(answer, plain ? null : name);
    const m = cell.measurement ?? {};
    return {
        model: cell.combo?.model ?? null, s: cell.combo?.s ?? null, dpr: cell.combo?.dpr ?? null, k, nameLen: name.length, plain: plain ? 1 : 0,
        ok: m.ok ? 1 : 0, error: m.error ?? null, looks: looks.length, zoomed: zoom,
        otherTools, readNoZoom: r.exact && !zoom && !otherTools ? 1 : 0, read: r.exact, marker: r.marker, misread: r.misread, sepMisread: r.sepMisread, cantRead: r.cantRead,
        nameInText: steps.some((s) => resultText(s).includes(name)) ? 1 : 0,
        tokensIn: m.tokens?.prompt ?? null, answer, offered: r.offered,
    };
}

async function runDirs(dir) {
    const out = [];
    for (const e of await readdir(dir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name === "history") continue;
        const p = path.join(dir, e.name);
        if (existsSync(path.join(p, "cell.json"))) out.push(p); else out.push(...await runDirs(p));
    }
    return out;
}

/** Read a sweep into records; `plain` for the control sweep. */
export async function extract(sweepDir, { plain = false } = {}) {
    const out = [];
    for (const d of (await runDirs(sweepDir)).sort()) {
        const cell = JSON.parse(await readFile(path.join(d, "cell.json"), "utf8"));
        const events = existsSync(path.join(d, "events.json")) ? JSON.parse(await readFile(path.join(d, "events.json"), "utf8")) : [];
        out.push(recordOf({ ...cell, plain }, events));
    }
    return out;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
    const [sweep, outPath] = process.argv.slice(2);
    if (!sweep) { console.error("usage: node tests/e2e/bench/marker-extract.mjs <sweep dir> [out.jsonl]"); process.exit(2); }
    const recs = await extract(sweep, { plain: /control/.test(path.basename(sweep)) });
    await writeFile(outPath ?? path.join(sweep, "marker.jsonl"), recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
    console.log(`${recs.length} runs -> ${outPath ?? path.join(sweep, "marker.jsonl")}`);
}
