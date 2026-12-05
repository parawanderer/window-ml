// Export a session in two shapes, from ONE traversal:
//   • Markdown  — run.md + real PNG sidecars, zipped (a coding assistant can open
//     a .png but can't "see" a base64 blob, so screenshots ship as files).
//   • PDF       — a self-contained printable HTML document rendered into a hidden
//     iframe, then window.print() → the user picks "Save as PDF". Images are
//     inlined (a print doc has nowhere to put sidecars).
// The two differ only in how each piece of the log is written down, so the walk
// over the Session lives in writeAgent/writeChat and emits through a `Sink`
// (markdown ⇄ HTML). Adding a third format means adding a sink, not a walker.
// Includes a tiny dependency-free store-method ZIP writer (PNGs are already
// deflated). Extracted from app.tsx.
import { pythonResumeText } from "../../python/ns-reset";
import atomOneLight from "highlight.js/styles/atom-one-light.css";
import { ladderLines } from "./fetch-ladder";
import { CALL_TITLE } from "../../tools/tool-params";
import katexCss from "katex/dist/katex.min.css";
import { sessionMap, turnsRun, config } from "../store";
import { renderMermaid } from "../../mermaid/mermaid-client";
import { exportedAsks, serializeSessionJson } from "./export-json";
import type { Session, AgentStep } from "../store";
import { pretty, fullStamp, beautifyJs, escapeHtml, highlight, markdown, truncate } from "../format";
import { promptLine, type PromptDisplay } from "../../contract/contract-run";
import { sentAsIsNames } from "../transcript/turn-scan";
import { fileSummary } from "../../attached-files";
import { splitAnswer, hasTokens, resolveTokenStep } from "../../pointers/answer-tokens";
import { runStats, fmtTokPerSec } from "../../contract/contract-chat";
import { fmtDur, timedText } from "../timestamps";
import { BUILD_INFO } from "../../build-info.gen";

// A rough token estimate for a string — the ubiquitous ~4-chars/token heuristic (good enough to gauge how much
// of the context window the system prompt / tool schemas eat; it's labelled ~approx, not exact). Paired with the
// char count so a reader can judge the real cost of both export variants.
const estTokens = (s: string): number => Math.ceil(s.length / 4);
const sizeTag = (s: string): string => `(${s.length.toLocaleString()} chars, ~${estTokens(s).toLocaleString()} tokens)`;
// The build the run's extension was on. `-dirty` when it was built with uncommitted changes (so a bare short
// commit in a log is trustworthy only when it's absent) — the same provenance the agent reads via agent_api_docs.
const buildLabel = (): string => `${BUILD_INFO.shortCommit}${(BUILD_INFO as { dirty?: boolean }).dirty ? "-dirty (uncommitted changes)" : ""} · built ${fullStamp(Date.parse(BUILD_INFO.buildTime))}`;
import { annotatedConfig, resolveModel, shownModel } from "../model";
import { askOutcomeLines, unaskedCalls, unaskedLines } from "../../shell/sh-call";
import { cellFactsLine } from "../../agent/cell-facts";
import { putSubject } from "../../shell/sh-put";
import { shownText } from "../../python/pkg-card";
import { settingValueLines } from "../../setting-text";

type Sidecar = { name: string; bytes: Uint8Array };

// --- the sink: the vocabulary the log is written in ------------------------
// Deliberately small and *semantic* (a note, a labelled block, a bit of prose) —
// never "bold this". Each sink then renders those meanings the way its medium
// wants: markdown emits `> _…_`, HTML emits `<p class="note">`.
interface Sink {
    title(text: string): void;                       // the document's one h1
    meta(pairs: [string, string][]): void;           // the header key/value list
    head(text: string): void;                        // section (step / turn / options)
    sub(text: string): void;                         // sub-heading (a locate substep)
    prose(text: string, muted?: boolean): void;      // free text — model/user markdown
    note(text: string, plain?: boolean): void;       // an aside (italic unless `plain`)
    code(text: string, lang?: string): void;         // a code block
    block(label: string, text: string, lang?: string): void;   // "In:" + a code block
    speech(who: string, paren: string | null, text: string, muted?: boolean): void;
    inline(label: string, value: string, opts?: { code?: boolean; muted?: boolean }): void;
    image(src: string, base: string, alt: string): void;       // `base` names the sidecar
    details(summary: string, body: () => void): void;          // collapsed disclosure
    table(columns: string[], rows: (string | number | boolean | null)[][]): void;   // a real data table (df preview)
    divider(text: string): void;                     // a labelled section break (a page-transition marker)
}

// Write an answer, resolving any `@tool:<id>` citation to the ACTUAL output of the step it references —
// inlined via the sink's own verbs (a real table/image/code), like the live card does with RenderPanel. A
// hallucinated / unresolvable id → a visible note (never dropped). Then, per the raw-view rule, a collapsed
// disclosure keeps the model's LITERAL answer (links unresolved) recoverable. No tokens → just the prose.
function writeAnswer(text: string, s: Session, d: Sink, muted = false, rawLabel = "Answer"): void {
    const isAlias = (name: string): boolean => (s.steps || []).some((st: AgentStep) => st.tool === name && !!st.token);
    if (!text || !hasTokens(text, isAlias)) { d.prose(text || "(no answer)", muted); return; }
    // Accumulate prose + INLINE (short-scalar / latex) citations into a running paragraph; FLUSH it before a
    // BLOCK citation (a table/image/code) so blocks stand alone while inline values flow in the sentence.
    let buf = "";
    const flush = () => { if (buf.trim()) d.prose(buf); buf = ""; };
    for (const seg of splitAnswer(text, isAlias)) {
        if (seg.kind === "prose") { buf += seg.text; continue; }
        const step = resolveTokenStep(seg.id, s.steps || []) as AgentStep | null;
        if (!step) { buf += ` ⟨unresolved @tool:${seg.id}⟩ `; continue; }
        // LINK form `[label](@tool:…)` — a jump-to-output in the live UI; a static export can't jump, so it
        // renders the label as plain text (the output itself is in the step trace, recoverable). Only the EMBED
        // form `![…]` expands the output here.
        if (!seg.embed) { buf += seg.label && seg.label.trim() ? seg.label.trim() : `@tool:${seg.id}`; continue; }
        const desc = seg.slot === "in" ? step.renderIn : step.renderOut;
        // Clean value of the slot — a python-out scalar's descriptor value, NOT `step.result` (which carries the
        // model-facing prelude). Mirrors the sidebar; keeps the prelude out of an inline value / `| latex` block.
        const raw = seg.slot === "in" ? (step.arguments ? pretty(step.arguments) : "")
            : (desc?.type === "python-out" ? (desc.value ?? desc.stdout ?? step.result ?? "")
                : desc?.type === "exec-out" ? (desc.value ?? desc.stdout ?? step.result ?? "")
                : (step.result ?? ""));
        // Typeset an explicit `| latex` OR an auto-latex python-out (sympy return, no pipe) — wrap in `$…$` so
        // the HTML/PDF sink's KaTeX renders it (the `.md` sink keeps the `$…$` literal, which is what a coding
        // assistant wants). Mirrors the sidebar's autoLatex.
        const isLatex = raw && (seg.fmt === "latex" || (!seg.fmt && desc?.type === "python-out" && !!desc.latex));
        if (isLatex) { buf += ` $${raw}$ `; continue; }
        if (desc && ["image", "look", "table", "code", "python-in", "python-out", "exec-out"].includes(desc.type)) {
            flush(); emitTokenBlock(step, seg.slot, d);
            if (seg.label && seg.label.trim()) d.note(seg.label.trim());   // the model's caption, like a figure caption
            continue;
        }
        if (raw && (raw.length > 80 || /\n/.test(raw))) { flush(); d.code(raw); continue; }   // long → its own block
        buf += "`" + raw + "`";   // short scalar → inline code, flows in the sentence
    }
    flush();
    d.details(`${rawLabel} · raw (as the model wrote it)`, () => d.prose(text));
}

// The bottom-of-answer RESULT block (the run's designated tool outputs) — mirrors the sidebar/HUD
// ResultBlock so the export carries the same deliverable. Only when the finalized answer set has a @tool output.
function writeResult(s: Session, d: Sink): void {
    const isAlias = (name: string): boolean => (s.steps || []).some((st: AgentStep) => st.tool === name && !!st.token);
    if (!s.answer || !hasTokens(s.answer, isAlias)) return;
    d.head("Result");
    writeAnswer(s.answer, s, d, false, "Result");
}

/** A streamed step's captured output with its produced-at gutter, or null when the step carried no marks
 *  (a non-streaming run, or a tool that never called ctx.stream). Reads whichever slot actually holds the
 *  captured output — python_exec's stdout and exec's console are the shipped producers. */
function timedOut(st: AgentStep): string | null {
    const d = st.renderOut;
    const text = d && (d.type === "python-out" || d.type === "exec-out") ? d.stdout : undefined;
    if (typeof text !== "string" || !text) return null;
    return timedText(text, st.streamMarks);
}

/** A table that may be the first part of its source: the rows held, then, when `rowCount` (the SOURCE's count) is larger,
 *  a note saying they are the first part, so neither sink passes a prefix off as the whole table (render-panel.tsx's
 *  `PyDfTable` says the same in the sidebar). */
function prefixTable(d: Sink, columns: string[], rows: (string | number | boolean | null)[][], rowCount?: number): void {
    d.table(columns, rows);
    if (typeof rowCount === "number" && rowCount > rows.length) d.note(`the first ${fmtRows(rows.length)} of ${fmtRows(rowCount)} rows`);
}
const fmtRows = (n: number): string => n.toLocaleString("en-US");

// A BLOCK citation: the cited step's In/Out as a real table / image / code.
function emitTokenBlock(step: AgentStep, slot: "in" | "out", d: Sink): void {
    const desc = slot === "in" ? step.renderIn : step.renderOut;
    const base = `tok-${step.step}`;
    if (desc?.type === "image") { d.image(desc.src, base, desc.label || `step ${step.step}`); return; }
    if (desc?.type === "look") { d.image(desc.image, base, desc.label || "look"); return; }
    if (desc?.type === "table") { prefixTable(d, desc.columns, desc.rows, desc.rowCount); return; }
    if (desc?.type === "code") { d.code(desc.format ? beautifyJs(desc.text) : desc.text, desc.lang || "javascript"); return; }
    if (desc?.type === "python-in") { d.code(desc.code, "python"); return; }   // just the code, not the input table
    if (desc?.type === "python-out" && desc.df) { prefixTable(d, desc.df.columns, desc.df.rows, desc.df.rowCount); return; }
    if (desc?.type === "python-out" && desc.image) { d.image(desc.image, base, "returned image"); return; }
    // A python-out SCALAR: render the CLEAN structured field (value/stdout), NOT `step.result` — the model-facing
    // result string carries a prelude ("[loaded, reference directly] a … DataFrame → `df`.") meant for the model,
    // which the descriptor's own `value`/`stdout` never contains. Mirrors the sidebar's tokenRender; using the
    // structured field (not a regex on the string) stays correct as more model-facing hints are added over time.
    if (desc?.type === "python-out" && (desc.value != null || desc.stdout != null)) { d.code(desc.value ?? desc.stdout ?? ""); return; }
    // (a cited stdout keeps its produced-at gutter via the step's own timed block below — the citation shows
    //  the value, which is what was cited)
    // `exec`'s structured Out (the JS twin): console then value, mirroring the sidebar's sections. The RAW
    // model-facing result string is still emitted alongside by the caller, per the raw-view rule.
    if (desc?.type === "exec-out" && (desc.stdout != null || desc.value != null || desc.error != null)) {
        if (desc.stdout) d.code(desc.stdout);
        if (desc.error) d.note(`error: ${desc.error}`, true);
        else if (desc.value != null) d.code(desc.value);
        return;
    }
    const raw = slot === "in" ? (step.arguments ? pretty(step.arguments) : "") : (step.result ?? "");
    if (raw) d.code(raw);
}

// A fenced block whose fence is longer than any backtick run inside it.
function fence(text: string, lang = ""): string {
    let n = 3;
    for (const run of text.match(/`+/g) || []) n = Math.max(n, run.length + 1);
    const f = "`".repeat(n);
    return `${f}${lang}\n${text}\n${f}`;
}

// data:<mime>;base64,<data> → raw bytes + a file extension.
function dataUrlToBytes(url: string): { bytes: Uint8Array; ext: string } | null {
    const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(url);
    if (!m) return null;
    const mime = m[1] || "";
    const ext = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : mime === "image/gif" ? "gif" : "png";
    try {
        const bin = m[2] ? atob(m[3]) : decodeURIComponent(m[3]);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return { bytes, ext };
    } catch { return null; }
}

// --- markdown sink ---------------------------------------------------------
// Screenshots become `images/…` sidecars; a data-URL that won't decode degrades
// to an italic placeholder, so a broken image never breaks the export.
function mdSink() {
    const o: string[] = [];
    const images: Sidecar[] = [];
    const em = (t: string, on?: boolean) => (on ? `_${t}_` : t);
    const sink: Sink = {
        title: (t) => o.push(`# ${t}`, ""),
        meta: (pairs) => { for (const [k, v] of pairs) o.push(`- **${k}:** ${v}`); o.push(""); },
        head: (t) => o.push(`## ${t}`, ""),
        sub: (t) => o.push(`**${t}**`, ""),
        prose: (t, muted) => o.push(em(t, muted), ""),
        note: (t, plain) => o.push(`> ${em(t, !plain)}`, ""),
        code: (t, lang) => o.push(fence(t, lang), ""),
        block: (label, t, lang) => o.push(`**${label}:**`, "", fence(t, lang), ""),
        // `**User:**` (colon inside the bold) vs `**Assistant** (model):` — the
        // model attribution isn't part of the speaker's name.
        speech: (who, paren, t, muted) => o.push(paren ? `**${who}** (${paren}):` : `**${who}:**`, "", em(t, muted), ""),
        inline: (label, v, opts) => o.push(`**${label}:** ${opts?.code ? `\`${v}\`` : em(v, opts?.muted)}`, ""),
        image: (src, base, alt) => {
            const dec = dataUrlToBytes(src);
            if (!dec) { o.push(`_🖼️ ${alt} (image unavailable)_`, ""); return; }
            const name = `images/${base}.${dec.ext}`;
            images.push({ name, bytes: dec.bytes });
            o.push(`![${alt}](${name})`, "");
        },
        details: (summary, body) => { o.push(`<details><summary>${summary}</summary>`, ""); body(); o.push("</details>", ""); },
        table: (columns, rows) => {
            const cols = columns.length ? columns : (rows[0] || []).map((_, i) => String(i));
            const esc = (s: unknown) => (s == null ? "" : String(s)).replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
            const line = (cells: unknown[]) => `| ${cells.map(esc).join(" | ")} |`;
            o.push(line(cols), `| ${cols.map(() => "---").join(" | ")} |`, ...rows.map(r => line(cols.map((_, j) => r[j]))), "");
        },
        divider: (t) => o.push("---", "", `**→ ${t}**`, ""),
    };
    return { sink, done: () => ({ md: o.join("\n"), images }) };
}

// --- HTML sink -------------------------------------------------------------
// Every dynamic string goes through escapeHtml / markdown() / highlight() — all
// three escape — so a hostile thought or tool result can't inject markup into a
// document that renders at the extension's origin. Disclosures are `open`, since
// a collapsed <details> prints as just its summary.
function htmlSink() {
    const o: string[] = [];
    const em = (t: string, on?: boolean) => (on ? `<em class="muted">${escapeHtml(t)}</em>` : escapeHtml(t));
    const pre = (t: string, lang?: string) => `<pre class="code"><code class="hljs">${highlight(t, lang)}</code></pre>`;
    const sink: Sink = {
        title: (t) => o.push(`<h1>${escapeHtml(t)}</h1>`),
        meta: (pairs) => o.push(`<dl class="meta">${pairs.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join("")}</dl>`),
        head: (t) => o.push(`<h2>${escapeHtml(t)}</h2>`),
        sub: (t) => o.push(`<h3>${escapeHtml(t)}</h3>`),
        prose: (t, muted) => o.push(muted ? `<p>${em(t, true)}</p>` : `<div class="md">${markdown(t, { math: true, diagrams: "light" })}</div>`),
        note: (t, plain) => o.push(`<p class="note">${plain ? escapeHtml(t) : `<em>${escapeHtml(t)}</em>`}</p>`),
        code: (t, lang) => o.push(pre(t, lang)),
        block: (label, t, lang) => o.push(`<p class="lbl">${escapeHtml(label)}:</p>`, pre(t, lang)),
        speech: (who, paren, t, muted) => {
            o.push(`<p class="lbl">${escapeHtml(who)}${paren ? ` <span class="dim">(${escapeHtml(paren)})</span>` : ""}:</p>`);
            sink.prose(t, muted);
        },
        inline: (label, v, opts) => o.push(`<p class="lbl">${escapeHtml(label)}: ${opts?.code ? `<code>${escapeHtml(v)}</code>` : `<span class="val">${em(v, opts?.muted)}</span>`}</p>`),
        image: (src, _base, alt) => o.push(`<img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}">`),
        details: (summary, body) => { o.push(`<details open><summary>${escapeHtml(summary)}</summary>`); body(); o.push("</details>"); },
        table: (columns, rows) => {
            const cols = columns.length ? columns : (rows[0] || []).map((_, i) => String(i));
            const th = `<tr><th class="idx"></th>${cols.map(c => `<th>${escapeHtml(c)}</th>`).join("")}</tr>`;
            const tds = (r: (string | number | boolean | null)[]) => cols.map((_, j) => { const c = r[j]; return `<td class="${typeof c === "number" ? "num" : (c == null ? "nan" : "")}">${c == null ? "NaN" : escapeHtml(String(c))}</td>`; }).join("");
            o.push(`<table class="dftable"><thead>${th}</thead><tbody>${rows.map((r, i) => `<tr><td class="idx">${i}</td>${tds(r)}</tr>`).join("")}</tbody></table>`);
        },
        divider: (t) => o.push(`<div class="nav-divider"><span>→ ${escapeHtml(t)}</span></div>`),
    };
    return { sink, done: () => o.join("\n") };
}

/** The meta rows naming what a person ATTACHED to a message as context: a right-clicked element's role, selector and
 *  first line, which is how they would recognise it; a text file's name and size. */
function attachedRows(display?: PromptDisplay): [string, string][] {
    const rows = (display?.context || []).map((c): [string, string] => {
        if (c.kind === "file") return ["File", `${fileSummary(c.file)}, ${c.file.bytes} bytes`];
        const first = (c.element.text || "").split("\n").find((l) => l.trim())?.trim() || "";
        return ["Element", `${c.element.role || "element"} \`${c.element.selector}\`${first ? ` · "${truncate(first, 80)}"` : ""}`];
    });
    // The registered values the person sent as they were (SECRET_HANDLES.md): names only, never a token.
    const asIs = sentAsIsNames(display?.asIs);
    if (asIs.length) rows.push(["Sent as is", asIs.join(", ")]);
    return rows;
}

/** What the sidebar says under a call whose result the resume wrote, word for word (the transcript and both exports). */
const RESUME_RESULT_NOTE = "No result: the run stopped while this call ran, and the resume told the model so. It may or may not have taken effect.";
/** The calls of a cut reply that never started, as a labelled block: tool names come from outside, so they are text in a block and never read as markdown. */
function neverStartedBlock(st: { neverStarted?: string[] }, d: Sink): void {
    if (st.neverStarted?.length) d.block("Never started — not sent to the model after the resume", st.neverStarted.join("\n"));
}

// --- the walk (one per session kind), written through a Sink ---------------
function writeAgent(s: Session, d: Sink): void {
    d.title(`Agent run · ${s.model || "default"} · ${s.hash}`);
    const meta: [string, string][] = [
        ["Task", s.taskDisplay ? promptLine(s.task || "", s.taskDisplay) : s.task || ""],
        ...attachedRows(s.taskDisplay),
        ["Started", fullStamp(s.createdTs)],
        ["Finished", fullStamp(s.lastTs)],
        ["Steps", `${turnsRun(s.steps)}${s.maxSteps ? ` / ${s.maxSteps}` : ""}`],
        ["Outcome", s.hitCap ? "stopped (step cap)" : s.status === "err" ? "error" : s.summary != null ? "answered" : "running"],
        // The build this run's extension was on — the SAME commit the agent reads via agent_api_docs, so an
        // exported log is pinnable to a build when reproducing behaviour.
        ["Build", buildLabel()],
    ];
    // Run token stats (cumulative SPEND + generation rate) — always in the export (a static artifact), the same
    // figures the DevTools bar + chat_metadata report. Only when usage was reported (a local model always does).
    const rs = runStats([...(s.steps || []).map(st => st.usage), ...(s.turns || []).map(t => t.usage)]);
    if (rs.calls) {
        meta.push(["Tokens", `${rs.inTokens.toLocaleString()} in · ${rs.outTokens.toLocaleString()} out · ${rs.totalTokens.toLocaleString()} total (${rs.calls} call${rs.calls === 1 ? "" : "s"})`]);
        const tps = fmtTokPerSec(rs);
        if (tps) meta.push(["Rate", `${tps} · ${rs.genBasis === "eval" ? "Ollama generation time (excl. network)" : rs.genBasis === "wall" ? "wall-clock per call (incl. network)" : "mixed timing"}`]);
    }
    d.meta(meta);
    // A task with context folded in: the meta row shows what was typed, so the text the model got goes here, whole.
    if (s.taskDisplay) d.details("Task · raw (as the model got it)", () => d.code(s.task || ""));
    // Composer attachments the user pasted with the initial task → PNG sidecars (as the sidebar shows them).
    (s.taskImages || []).forEach((img, j) => d.image(img, `task-img-${j + 1}`, `task image ${j + 1}`));
    const c = s.agentConfig;
    if (c) {
        const lines = [`model: ${s.model || "default"}`, `maxSteps: ${c.maxSteps}`];
        if (c.think != null) lines.push(`think: ${c.think}`);
        if (!c.env) lines.push("env: false");
        if (c.vision != null && c.vision !== true) lines.push(`vision: ${JSON.stringify(c.vision)}`);
        if (c.systemAppend) lines.push(`systemAppend: ${c.systemAppend}`);
        lines.push(`tools (${c.tools.length}): ${c.tools.map(t => t.name + (t.requiresApproval ? " ⚠" : "")).join(", ")}`);
        d.head("Agent options");
        d.code(lines.join("\n"));
        // Annotate the system prompt with what it costs the context window every turn (chars + ~tokens).
        d.details(`System prompt${c.customSystem ? " (custom)" : ""} ${sizeTag(c.system)}`, () => d.code(c.system));
        // The FULL tool definitions (pretty JSON — name/summary/description/parameters, NOT the implementation),
        // gated on the "Include tool definitions in run exports" setting (off by default — ~thousands of tokens).
        // Annotated with the same char/token cost, since the schemas re-send on every turn alongside the prompt.
        if (config.value.exportToolDefs && c.tools.length) {
            const defs = c.tools.map(t => ({
                name: t.name,
                ...(t.summary ? { summary: t.summary } : {}),
                ...(t.requiresApproval ? { requiresApproval: true } : {}),
                ...(t.description ? { description: t.description } : {}),
                ...(t.parameters ? { parameters: t.parameters } : {}),
            }));
            const json = pretty(defs);
            d.details(`Tool definitions (${defs.length}) ${sizeTag(json)}`, () => d.code(json, "json"));
        }
    }
    // Follow-up user prompts (says) + each turn's answer, INTERLEAVED into the step walk by position —
    // otherwise a multi-turn session exports as one flat run with a single final answer, losing the "you
    // asked" / "answered" back-and-forth the sidebar shows. Ordered by step then timestamp (an answer lands
    // before the next turn's prompt at the same step). The LAST answer is the final one (Answer/Stopped).
    const answers = s.answers || [];
    const inter = [
        ...(s.says || []).map((x, j) => ({ pos: x.atStep || 0, ts: x.ts, say: x.text, sayImages: x.images, sayDisplay: x.display, sayIdx: j, sayTask: x.task })),
        ...answers.map((a, i) => ({ pos: a.atStep || 0, ts: a.ts, answer: a, last: i === answers.length - 1 })),
        // The session picked up again on ANOTHER page, drawn as the same seam the sidebar draws. Positioned at the
        // newest step that had already happened when it did, so the timestamp tie-break puts it after that turn's
        // answer — which is where it happened.
        ...(s.resumes || []).map((r) => ({
            pos: (s.steps || []).filter((st) => (st.ts || 0) <= r.ts).reduce((m, st) => Math.max(m, st.step || 0), 0),
            ts: r.ts,
            resume: r,
        })),
    ].sort((a, b) => (a.pos - b.pos)
        // At the SAME step (a turn that ran no tool steps keeps the prior step count), TIME is authoritative —
        // ordering answer-before-say by fiat mis-sorted a chat-style reply whose say arrived before it. Fall
        // back to answer-before-say only if the timestamps are identical.
        || (a.ts - b.ts) || ((("say" in a) ? 1 : 0) - (("say" in b) ? 1 : 0)));
    let ii = 0;
    const emitInter = (x: typeof inter[number]) => {
        // "User Asked" (not "you") — the export is shared with the DevTools panel; "you" is HUD-only.
        if ("say" in x) {
            // A detached call's result: what the model read, under the task's name, never as the person's words.
            if (x.sayTask) { d.head(`Task ${x.sayTask} Result`); d.code(x.say || ""); return; }
            d.head("User Asked");
            (x.sayImages || []).forEach((img, k) => d.image(img, `say-${x.sayIdx}-img-${k + 1}`, `follow-up image ${k + 1}`));
            if (!x.sayDisplay) { d.prose(x.say || ""); return; }
            // Context folded in: what was typed, what was attached, and the text the model got, whole.
            if (x.sayDisplay.typed) d.prose(x.sayDisplay.typed);
            for (const [k, v] of attachedRows(x.sayDisplay)) d.note(`${k}: ${v}`);
            d.details("raw (as the model got it)", () => d.code(x.say || ""));
            return;
        }
        // A resume names what it LOST as well as where it went: the divider is a seam a reader will stop at, and
        // "earlier references no longer hold" is the whole reason it is drawn. A static export cannot hover, so
        // what the panel puts in a tooltip is written out here.
        if ("resume" in x) {
            const r = x.resume;
            d.divider(`${r.url ? `resumed on ${r.url}` : "resumed with no tab"}${r.fromUrl ? ` (was ${r.fromUrl})` : ""} · after ${fmtDur(r.afterMs)}`);
            d.note(`did not survive the resume: ${r.dropped.join("; ")}`);
            if (r.kept?.length) d.note(`kept across the resume: ${r.kept.join("; ")}`);
            if (r.python) d.note(pythonResumeText(r.python));
            return;
        }
        const a = x.answer;
        d.head(x.last ? (a.hitCap ? "Stopped (step cap)" : a.cancelled ? "Cancelled" : a.error ? "Error" : "Answer") : "Answered");
        if (a.error) d.prose(a.error);
        else writeAnswer(a.text || "(no answer)", s, d, !a.text);
        if (x.last && !a.error) writeResult(s, d);   // the bottom-of-answer tool outputs, after the latest answer
    };
    const flush = (before: number) => { while (ii < inter.length && inter[ii].pos < before) emitInter(inter[ii++]); };

    for (const st of s.steps || []) {
        flush(st.step || 0);   // any prior-turn answer / follow-up prompt that landed before this step
        // Skip a truly empty step — a usage-only emit (no prose/reasoning/tool, just a token
        // sample). Matches the sidebar's filter; otherwise it serialises a bare "Step N · ?" header.
        if (st.tool == null && !st.thought && !st.reasoning && !st.neverStarted?.length) continue;
        // A no-tool step is a pure prose/reasoning turn: the assistant's `content` (thought) shown
        // as prose, its `reasoning_content` as a collapsible "Thinking" section (like the chat export).
        if (st.tool == null) {
            // The calls of a cut reply that never started, on a step of their own: just that line (names are the model's, so a block, never prose).
            if (!st.thought && !st.reasoning) { neverStartedBlock(st, d); continue; }
            d.head(`Step ${st.step} · thought`);
            if (st.reasoning) d.details("Thinking", () => d.prose(st.reasoning!));
            if (st.thought) d.prose(st.thought);
            neverStartedBlock(st, d);
            continue;
        }
        // THE MODEL'S OWN ACCOUNT of this call, where it wrote one, in the heading a reader scans. This file is
        // the canonical human narrative of a run, which is the surface the parameter exists for; the arguments
        // below carry it verbatim either way, so nothing here is the only copy. Quoted, because it is a claim.
        const said = typeof st.arguments?.[CALL_TITLE] === "string" ? String(st.arguments[CALL_TITLE]).trim() : "";
        d.head(`Step ${st.step} · ${st.tool || "?"}${said ? ` — “${said}”` : ""}`);
        if (st.approval) d.note(approvalNote(st.approval));
        // Each nested ask: what was asked while the step ran, how it was answered, and the facts it was judged on.
        for (const a of exportedAsks(st.asks ?? [])) {
            d.note(askNote(a));
            // Once an allowed call ran, what it reported: the same lines as the card under the step.
            for (const l of askOutcomeLines(a)) d.note(`${l.label}: ${l.value}`);
            d.details(`Asked · ${a.kind} · the facts`, () => d.code(JSON.stringify(a.facts, null, 2), "json"));
        }
        // Each ml.sh call that ran without asking: the argv the host got, as it is, and the card's words for it.
        for (const u of unaskedCalls(st.shCalls)) {
            d.note(`ran without asking (sh): ${JSON.stringify(u.argv)}`);
            for (const l of unaskedLines(u)) d.note(`${l.label}: ${l.value}`);
        }
        // What the cell did, as the worker recorded it; a step without the object prints nothing (absent is unknown).
        if (st.cell) d.note(`cell: ${cellFactsLine(st.cell)}`);
        if (st.reasoning) d.details("Thinking", () => d.prose(st.reasoning!));
        if (st.thought) d.prose(st.thought);
        // In: a rendered view (when the tool supplies one) AND — always — the RAW args
        // the model emitted. The sidebar has a rendered⇄raw toggle; a static export can't
        // toggle, so it keeps both (the raw args are the ground truth the LLM produced).
        let renderedIn = false;
        if (st.renderIn && st.renderIn.type === "python-in") {
            // python_exec's notebook-cell In: mode + the input screenshot/table + the source.
            const pin = st.renderIn;
            d.note(`Mode: ${pin.mode}`);
            if (pin.image) d.image(pin.image, `step-${st.step}-in`, `step ${st.step} — input image`);
            for (const t of pin.tables || []) {
                const cols = t.columns?.length || t.rows?.[0]?.length || 0;
                const srcLabel = t.source.kind === "sheet-external" ? `external Google Sheet (${t.source.label}), fetched with your approval`
                    : t.source.kind === "sheet-current" ? `current Google Sheet — ${t.source.label}`
                    : t.source.kind === "fetch" ? `fetched URL — ${t.source.label}`
                    : `page table — ${t.source.label}`;
                if (t.rows) {
                    // Collapse the (potentially huge) df into a disclosure so it doesn't flood the
                    // .md — the summary carries the shape + source. `details` is collapsed in markdown
                    // but `<details open>` in the print HTML, so the PDF still shows the table.
                    d.details(`input table → ${t.name} (${fmtRows(Math.max(t.rowCount ?? 0, t.rows.length))} × ${cols}) · ${srcLabel}`, () => prefixTable(d, t.columns || [], t.rows!, t.rowCount));
                } else {
                    d.note(`input table → ${t.name} · ${srcLabel} (loaded via pd.read_html)`, true);
                }
            }
            d.block("In", pin.code, "python");
            renderedIn = true;
        } else if (st.renderIn && st.renderIn.type === "code") {
            d.block("In", st.renderIn.format ? beautifyJs(st.renderIn.text) : st.renderIn.text, st.renderIn.lang || "javascript");
            renderedIn = true;
        } else if (st.renderIn && st.renderIn.type === "packages") {
            // python_install's card as the person saw it: every file with its full sha256, index text escaped as on the
            // card (a hidden character shows as U+FFFD, and the export lists it), or the refusal and where it stopped.
            const ri = st.renderIn, v = ri.verdict;
            const esc = (t: string): string => { const s = shownText(t); return s.hidden.length ? `${s.text} [${s.hidden.join(" ")}]` : s.text; };
            const asked = esc(ri.request.version ? `${ri.request.name}==${ri.request.version}` : ri.request.name);
            if (v.ok) {
                d.inline("Install", asked, { code: true });
                d.table(["name", "version", "file", "size", "source", "sha256"], v.files.map((r) => [esc(r.name), esc(r.version), esc(r.filename), r.size === null ? "in the core" : r.size, r.source, r.sha256]));
                d.note(`${v.totalBytes.toLocaleString("en-US")} bytes to download${v.loaded.length ? `; already loaded: ${v.loaded.map(esc).join(", ")}` : ""}`, true);
            } else d.inline("Install refused", `${asked}: ${v.reason} at ${esc(v.at)}`, { code: true });
            renderedIn = true;
        } else if (st.renderIn && st.renderIn.type === "setting") {
            // change_setting's card as the person saw it: both values in full, hidden characters escaped as on the card.
            const ri = st.renderIn;
            const esc = (t: string): string => { const s = shownText(t); return s.hidden.length ? `${s.text} [${s.hidden.join(" ")}]` : s.text; };
            d.inline("Change setting", `${ri.name} (${ri.key})`, { code: true });
            d.block("Now", settingValueLines(ri.from).map(esc).join("\n"));
            d.block("New", settingValueLines(ri.to).map(esc).join("\n"));
            const notes = [ri.reason ? `Always asks: ${ri.reason}.` : "", ri.why ? `The agent says: "${esc(ri.why)}"` : "", ri.synced ? "Applies to every browser signed in to this profile." : ""].filter(Boolean);
            if (notes.length) d.note(notes.join(" "), true);
            renderedIn = true;
        } else if (st.renderIn && st.renderIn.type === "files-rule") {
            // propose_files_rule's card as the person saw it: the rule, the reason, and a show's paths, escaped as on the card.
            const ri = st.renderIn;
            const esc = (t: string): string => { const s = shownText(t); return s.hidden.length ? `${s.text} [${s.hidden.join(" ")}]` : s.text; };
            d.inline(ri.title, esc(ri.rule), { code: true });
            const lines = [esc(ri.reason), ...ri.before, ...(ri.paths ?? []).map(esc), ...ri.after];
            d.note(lines.join("\n"), true);
            renderedIn = true;
        } else if (st.renderIn && st.renderIn.type === "action" && st.renderIn.ask) {
            // fetch `ask` mode: a clean In — the URL, the FULL question, and who answered it + the tokens spent
            // (a static export can't hover the raw toggle, so it shows the distilled meta inline; render-in-both).
            const ri = st.renderIn;
            const lines = [`${ri.verb}${ri.target ? " " + ri.target : ""}${ri.note ? " · " + ri.note : ""}`, `Model asked: “${ri.ask}”`];
            if (ri.answeredBy) lines.push(`Answered by ${ri.answeredBy}${ri.tokens ? ` · ${ri.tokens.toLocaleString()} tokens` : ""}`);
            d.block("In", lines.join("\n"));
            // The in-the-middle step: the RAW content the reader saw. Collapsed (it can be large) — a disclosure,
            // like the python input table, so the .md stays readable but the PDF (<details open>) still shows it.
            if (ri.askBody) d.details(`content read by the model${ri.askBodyTruncated ? " (truncated)" : ""} · ${ri.askBody.length.toLocaleString()} chars`, () => d.code(ri.askBody!, ri.askBodyLang || "text"));
            if (ri.pipe) d.block("Piped through", ri.pipe, "bash");
            const lad = ladderLines(ri.attempts, ri.resolvedBy);
            if (lad.length) d.block("Markdown negotiation", lad.join("\n"));
            renderedIn = true;
        } else if (st.renderIn && st.renderIn.type === "action" && st.renderIn.pipe) {
            // fetch_url `pipe` (no ask): show the URL + the shell pipeline as a `bash` block, matching the sidebar.
            const ri = st.renderIn;
            d.block("In", `${ri.verb}${ri.target ? " " + ri.target : ""}${ri.note ? " · " + ri.note : ""}`);
            d.block("Piped through", ri.pipe!, "bash");
            const lad = ladderLines(ri.attempts, ri.resolvedBy);
            if (lad.length) d.block("Markdown negotiation", lad.join("\n"));
            renderedIn = true;
        } else if (st.renderIn && st.renderIn.type === "action" && st.renderIn.attempts?.length) {
            // A plain fetch_url (no ask, no pipe) had NO In branch, so its ladder would have been dropped —
            // and the ladder is the one view that shows which URL the bytes came from (render-in-both).
            const ri = st.renderIn;
            d.block("In", `${ri.verb}${ri.target ? " " + ri.target : ""}${ri.note ? " · " + ri.note : ""}`);
            d.block("Markdown negotiation", ladderLines(ri.attempts, ri.resolvedBy).join("\n"));
            renderedIn = true;
        } else if (!st.renderIn && st.tool === "exec" && typeof st.arguments?.js === "string") {
            d.block("In", beautifyJs(st.arguments.js), "javascript");
            renderedIn = true;
        }
        if (st.arguments && Object.keys(st.arguments).length) {
            if (renderedIn) d.details("In · raw args (as sent by the model)", () => d.code(pretty(st.arguments), "json"));
            else d.block("In", pretty(st.arguments), "json");
        }
        if (st.argIssues && st.argIssues.length) d.note(`⚠ arg issues: ${st.argIssues.join("; ")}`, true);
        if (st.renderOut && st.renderOut.type === "image") {
            const label = st.renderOut.label ? ` — ${st.renderOut.label}` : "";
            d.image(st.renderOut.src, `step-${st.step}`, `step ${st.step}${label}`);
        } else if (st.renderOut && st.renderOut.type === "locate") {
            // The full locate debug view as substeps, mirroring the sidebar's render.
            const r = st.renderOut;
            // Flag a sub-call that ran on the SAME model as the driver — it was still
            // standalone (image + reply not in the driver's context).
            const delegated = r.model && r.model === s.model ? " · standalone sub-call (not in the agent's context)" : "";
            d.note(`${r.mode === "grounding" ? "Grounding" : r.mode === "grid-grounding" ? "Grid → Grounding" : r.mode === "grid" ? "Grid" : "Set-of-Marks"} · ${r.model}${delegated}`);
            r.substeps.forEach((sub, i) => {
                if (sub.note) d.note(sub.note);
                d.sub(`${i + 1} · ${sub.label}`);
                if (sub.prompt) d.details("In (prompt)", () => d.code(sub.prompt!));
                if (sub.image) d.image(sub.image, `step-${st.step}-sub${i + 1}`, `step ${st.step} sub-step ${i + 1}`);
                // The exact image sent to the model (raw), when it differs from the overlay.
                if (sub.rawImage && sub.rawImage !== sub.image)
                    d.details("raw (image sent to the model)", () => d.image(sub.rawImage!, `step-${st.step}-sub${i + 1}-raw`, `step ${st.step} sub-step ${i + 1} raw`));
                // Out: inline for a short, backtick-free one-liner; otherwise a block
                // (multi-line / long / contains backticks). The markdown sink sizes its
                // fence longer than any backtick run inside, so raw model output is
                // preserved verbatim — never stripped — which is the whole point of
                // showing Out in a debug view.
                if (sub.output != null && sub.output !== "") {
                    if (/[\n`]/.test(sub.output) || sub.output.length > 80) d.block("Out", sub.output);
                    else d.inline("Out", sub.output, { code: true });
                }
            });
            d.inline(r.pickedBy === "model" ? "Model picked" : "Snapped to", r.picked || "(none)", { muted: !r.picked });
        } else if (st.renderOut && st.renderOut.type === "python-out" && st.renderOut.image) {
            // A to_base64 image return — the stdout/value live in the result block below.
            d.image(st.renderOut.image, `step-${st.step}`, `step ${st.step} — returned image`);
        } else if (st.renderOut && st.renderOut.type === "python-out" && st.renderOut.df) {
            // A returned DataFrame → a real table (GFM / <table>), like the input-table render.
            const df = st.renderOut.df;   // local: TS drops the narrowing inside the closure otherwise
            d.details("value (DataFrame)", () => prefixTable(d, df.columns, df.rows, df.rowCount));
        } else if (st.renderOut && st.renderOut.type === "look") {
            // A delegated look: the image the reader saw + which model + its output.
            const lk = st.renderOut;   // local: TS widens st.renderOut back to the union inside the closure
            d.image(lk.image, `step-${st.step}`, `step ${st.step} — ${lk.label || "look"} · viewed by ${lk.model || "default"}`);
            if (lk.prompt) d.details("prompt sent", () => d.prose(lk.prompt as string));
            if (lk.output) d.prose(lk.output);
        }
        if (st.result != null && st.result !== "") d.block("Out", st.result);
        else if (st.elements != null) d.inline("Out", `${st.elements} element(s)`);
        // The AGENTS raw-view rule: when the model was fed MORE than the clean Out (an appended `@tool:<id>`
        // token line), the exact text it saw must stay recoverable — a collapsed disclosure beside the clean Out.
        if (st.modelResult && st.modelResult !== st.result) d.details("Out · raw (as the model saw it)", () => d.block("", st.modelResult!));
        // The result above is the line the RESUME gave the model, not the tool's: said beside it, with the calls that never started.
        if (st.resumeResult) d.note(RESUME_RESULT_NOTE);
        neverStartedBlock(st, d);
        // The sidebar's per-line PRODUCED-AT gutter, mirrored here (the render-in-both-surfaces rule). It is a
        // SEPARATE collapsed block rather than a prefix on the Out above, because the sidebar's gutter is
        // unselectable — a copy there yields clean output — and a markdown/HTML export has no equivalent, so
        // folding times into the output itself would make the exported log un-pasteable. Times are the
        // EXECUTOR's (python stamps in the worker, a remote tool on its own host), never guessed here.
        const timed = timedOut(st);
        if (timed) d.details("Out · timed (when each line was produced)", () => d.code(timed, "text"));
        // What the tool fed straight INTO the model's context (locate's snap-inject) — a marked crop the
        // model SAW, or a delegated description it received. A static export can't toggle, so show both the
        // reason and the payload.
        if (st.feedback) {
            d.note(`Sent to the model (${st.feedback.reason})`);
            if (st.feedback.image) d.image(st.feedback.image, `step-${st.step}-feedback`, `step ${st.step} — sent to the model`);
            if (st.feedback.via === "text" && st.feedback.prompt) d.details("prompt sent", () => d.prose(st.feedback!.prompt as string));
            if (st.feedback.via === "text" && st.feedback.text) d.block("Description sent to the model", st.feedback.text);
        }
        // A page-transition marker after a SUCCESSFUL navigate step — the same run-log divider the sidebar
        // draws, so a run spanning pages reads the same in the export (skip a denied/errored nav — no change).
        if (st.tool === "navigate" && st.approval !== "denied" && st.result && !st.result.startsWith("Error")) {
            const url = (st.renderIn && st.renderIn.type === "action" && st.renderIn.target) || (typeof st.arguments?.url === "string" ? st.arguments.url : "");
            if (url) d.divider(`navigated to ${url} · session resumed`);
        }
    }
    flush(Infinity);   // trailing answer(s) + any follow-up prompt that landed after the last step
    // No per-turn answers recorded (a run still in flight, or an older session) → the single-answer tail.
    if (answers.length === 0) {
        d.head(s.hitCap ? "Stopped (step cap)" : "Answer");
        writeAnswer(s.summary || "(no answer — run did not complete)", s, d, !s.summary);
        writeResult(s, d);
    }
}

function writeChat(s: Session, d: Sink): void {
    d.title(`Chat · ${shownModel(s)} · ${s.hash}`);
    const meta: [string, string][] = [];
    if (s.title) meta.push(["Title", s.title]);
    meta.push(["Started", fullStamp(s.createdTs)], ["Last activity", fullStamp(s.lastTs)], ["Type", s.tag]);
    meta.push(["Build", buildLabel()]);
    d.meta(meta);
    d.head("Options");
    d.code(annotatedConfig(s.config), "javascript");
    s.turns.forEach((t, i) => {
        d.head(`Turn ${i + 1} · ${fullStamp(t.ts)}`);
        if (!t.display) d.speech("User", null, t.user || "");
        else {
            // Files folded in: the words, the files named, and the text the model got, whole (a `<file>` tag written
            // bare would vanish from a rendered Markdown page).
            d.speech("User", null, promptLine(t.user || "", t.display));
            for (const [k, v] of attachedRows(t.display)) d.note(`${k}: ${v}`);
            d.details("User · raw (as the model got it)", () => d.code(t.user || ""));
        }
        (t.images || []).forEach((img, j) => d.image(img, `turn-${i + 1}-img-${j + 1}`, `turn ${i + 1} image ${j + 1}`));
        // The turn's tool calls (`read_pages`), raw: the arguments as the model wrote them, the result as it read it.
        for (const st of (s.steps || []).filter((x) => x.turn === t.id)) {
            if (st.reasoning) d.details("Thinking", () => d.prose(st.reasoning!));
            if (st.thought) d.prose(st.thought);
            d.block(`${st.tool || "?"} · in`, pretty(st.arguments ?? {}), "json");
            d.block(`${st.tool || "?"} · out (as the model read it)`, st.pending ? "(still running)" : st.result ?? "");
        }
        if (t.reasoning) d.details("Thinking", () => d.prose(t.reasoning!));
        if (t.status === "err") d.inline("Error", t.error || "(unknown)");
        else d.speech("Assistant", t.model || resolveModel(t.reqModel, t.extend), t.assistant || "(no reply)", !t.assistant);
        if (t.sources && t.sources.length) d.block(`Sources (${t.sources.length})`, pretty(t.sources), "json");
    });
}

const writeSession = (s: Session, d: Sink): void => (s.kind === "agent" ? writeAgent(s, d) : writeChat(s, d));

// Serialise a session to `{ md, images }` — the markdown references each image as
// `images/…`, and the bytes ride alongside as sidecars for the zip.

/** How each approval decision reads in the export. Keyed by EVERY value, so a new one fails the type check instead of
 *  falling through to a wrong word (it once did: every same-origin fetch read "denied by user"). */
export const APPROVAL_NOTE: Record<NonNullable<AgentStep["approval"]>, string> = {
    readonly: "auto-approved (read-only)",
    sandbox: "auto-approved (sandboxed python)",
    "same-origin": "auto-approved (same site)",
    consented: "auto-approved (already approved this session)",
    "self-source": "auto-approved (the agent's own source)",
    user: "approved by user",
    denied: "denied by user",
    skipped: "skipped (target didn't resolve — would only fail)",
    cancelled: "cancelled while awaiting approval (never ran)",
};

/**
 * The export's note for an approval decision; a value this build does not know is named as it is, never guessed.
 * @param approval the step's decision
 */
export function approvalNote(approval: string): string {
    return (APPROVAL_NOTE as Record<string, string>)[approval] ?? `decided: ${approval}`;
}

/** How each nested ask's outcome reads in the export, keyed by every state, as {@link APPROVAL_NOTE} is. */
export const ASK_NOTE: Record<import("../../contract").AskState, string> = {
    pending: "waiting for the person",
    allowed: "allowed by user",
    denied: "denied by user",
    cancelled: "cancelled while waiting (never ran)",
    timeout: "nobody answered in time (never ran)",
    unattended: "refused: nobody to ask in this run (never ran)",
    ended: "the turn ended while waiting (never ran)",
    limit: "refused: the step had asked too often (never ran)",
};

/**
 * The export's line for one nested ask: what kind of call, what it would run when the facts say, and how it ended.
 * @param a the ask
 */
export function askNote(a: import("../../contract").StepAsk): string {
    const argv = a.kind === "put" ? putSubject(a.facts) : Array.isArray(a.facts?.argv) ? (a.facts.argv as unknown[]).map(String).join(" ") : "";
    const waited = a.answeredAt != null ? ` after ${Math.max(0, Math.round((a.answeredAt - a.raisedAt) / 1000))} s` : "";
    const outcome = (ASK_NOTE as Record<string, string>)[a.state] ?? `ended: ${a.state}`;
    return `asked (${a.kind}${argv ? `: ${argv}` : ""}): ${outcome}${waited}${a.note ? ` — “${a.note}”` : ""}`;
}

export function serializeSession(s: Session): { md: string; images: Sidecar[] } {
    const { sink, done } = mdSink();
    writeSession(s, sink);
    const { md, images } = done();
    return { md: md + "\n", images };
}

// --- printable document ----------------------------------------------------
// Standalone, self-contained (inline CSS, inline images) and light-themed — it's
// headed for paper/PDF, not the sidebar's dark panel. `@page` + the break rules
// are the whole reason this isn't just the sidebar's stylesheet: a screenshot or
// a code block split across a page boundary is unreadable.
const PRINT_CSS = `
@page { margin: 14mm; }
* { box-sizing: border-box; }
body { margin: 0; color: #18181b; background: #fff;
  font: 11pt/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; }
.doc { max-width: 190mm; margin: 0 auto; padding: 8mm 0; }
h1 { font-size: 1.5em; margin: 0 0 .5em; }
h2 { font-size: 1.15em; margin: 1.5em 0 .4em; padding-top: .35em; border-top: 1px solid #d4d4d8; }
.nav-divider { display: flex; align-items: center; gap: 10px; margin: 14px 0; color: #71717a; font-size: .85em; break-inside: avoid; }
.nav-divider::before, .nav-divider::after { content: ""; flex: 1; height: 1px; background: #d4d4d8; }
.nav-divider span { flex: 0 0 auto; }
h3 { font-size: 1em; margin: 1.1em 0 .3em; color: #3f3f46; }
h1, h2, h3, .lbl, summary { break-after: avoid; }
p { margin: 0 0 .5em; }
dl.meta { margin: 0 0 1em; display: grid; grid-template-columns: max-content 1fr; gap: 2px 10px; }
dl.meta dt { color: #52525b; font-weight: 600; }
dl.meta dd { margin: 0; }
.lbl { margin: .8em 0 .25em; font-weight: 600; color: #3f3f46; }
.lbl .dim { font-weight: 400; color: #71717a; }
.note { margin: .4em 0; padding: .3em .6em; border-left: 3px solid #a1a1aa;
  background: #f4f4f5; color: #3f3f46; break-inside: avoid; }
.muted { color: #71717a; }
img { max-width: 100%; height: auto; margin: .4em 0; border: 1px solid #d4d4d8;
  border-radius: 3px; break-inside: avoid; }
code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
pre.code { margin: .3em 0 .7em; padding: .6em .7em; background: #f4f4f5; border: 1px solid #e4e4e7;
  border-radius: 4px; font-size: .85em; line-height: 1.45;
  white-space: pre-wrap; word-break: break-word; break-inside: avoid; }
:not(pre) > code { background: #f4f4f5; border-radius: 3px; padding: 0 3px; font-size: .9em; }
details { margin: .3em 0 .6em; }
summary { color: #52525b; cursor: default; }
.md > :first-child { margin-top: 0; }
.md ul { margin: .3em 0; padding-left: 1.2em; list-style: disc; }
.md ol { margin: .3em 0; padding-left: 1.4em; list-style: decimal; }
.md ul ul, .md ol ol, .md ul ol, .md ol ul { margin: 0; }
.md hr { border: none; border-top: 1px solid #ddd; margin: .8em 0; }
/* python_exec df preview — a real table (all rows), zebra + numeric alignment; rows may span pages. */
table.dftable { border-collapse: collapse; margin: .3em 0 .8em; font-size: .82em; }
table.dftable th, table.dftable td { border: 1px solid #d4d4d8; padding: 2px 8px; text-align: left; white-space: nowrap; }
table.dftable thead th { background: #f4f4f5; color: #3f3f46; font-weight: 600; }
table.dftable tbody tr:nth-child(even) { background: #fafafa; }
table.dftable td.num { text-align: right; font-variant-numeric: tabular-nums; font-family: ui-monospace, monospace; }
table.dftable td.nan { color: #a1a1aa; font-style: italic; }
table.dftable .idx { color: #a1a1aa; text-align: right; font-family: ui-monospace, monospace; background: #fafafa; }
table.dftable thead tr { break-inside: avoid; }
.md a { color: #4338ca; }
table { border-collapse: collapse; }
/* Long unbroken tokens (selectors, data URLs) must wrap, not overflow the page. */
.doc { overflow-wrap: break-word; }
`;

// A full standalone HTML document for the session. The <title> matters: Chrome
// seeds the "Save as PDF" filename from it.
// KaTeX ships its CSS with RELATIVE font URLs (`url(fonts/KaTeX_*.woff2)`). The print doc is a self-contained
// srcdoc iframe whose base URL isn't `dist/`, so those relatives wouldn't resolve — rewrite them to ABSOLUTE
// extension URLs (`fonts/*` is web-accessible, already used by the overlay). Falls back to the literal path in a
// non-extension context (tests), where fonts don't matter.
function katexStyle(): string {
    const base = services().assetUrl("fonts/");
    return katexCss.replace(/url\((['"]?)fonts\//g, (_m, q: string) => `url(${q}${base}`);
}

/** A session as a self-contained light-themed HTML document — the PDF's source. Images inline (a print
 *  doc has nowhere to put sidecars) and every dynamic string escaped, since it renders at the
 *  extension's origin. */
export function sessionToHtml(s: Session, docTitle: string): string {
    const { sink, done } = htmlSink();
    writeSession(s, sink);
    return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(docTitle)}</title>
<style>${atomOneLight}</style>
<style>${katexStyle()}</style>
<style>${PRINT_CSS}</style>
</head><body><div class="doc">
${done()}
</div></body></html>`;
}

// --- minimal ZIP writer (store / no compression — PNGs are already deflated,
// so re-compressing is pointless; store keeps this dependency-free) -----------
const CRC_TABLE = /* @__PURE__ */ (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c >>> 0;
    }
    return t;
})();
function crc32(bytes: Uint8Array): number {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
}
function zipStore(files: Sidecar[]): Blob {
    const enc = new TextEncoder();
    const u16 = (n: number) => [n & 0xFF, (n >>> 8) & 0xFF];
    const u32 = (n: number) => [n & 0xFF, (n >>> 8) & 0xFF, (n >>> 16) & 0xFF, (n >>> 24) & 0xFF];
    const parts: Uint8Array[] = [];
    const central: number[] = [];
    let offset = 0;
    for (const f of files) {
        const name = enc.encode(f.name);
        const crc = crc32(f.bytes), size = f.bytes.length;
        const header = [
            ...u32(0x04034b50), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
            ...u32(crc), ...u32(size), ...u32(size), ...u16(name.length), ...u16(0), ...name,
        ];
        parts.push(new Uint8Array(header), f.bytes);
        central.push(
            ...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
            ...u32(crc), ...u32(size), ...u32(size), ...u16(name.length), ...u16(0), ...u16(0),
            ...u16(0), ...u16(0), ...u32(0), ...u32(offset), ...name,
        );
        offset += header.length + size;
    }
    const end = [
        ...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(files.length), ...u16(files.length),
        ...u32(central.length), ...u32(offset), ...u16(0),
    ];
    parts.push(new Uint8Array(central), new Uint8Array(end));
    return new Blob(parts as BlobPart[], { type: "application/zip" });
}

// Trigger a client-side download (the iframe can't touch the filesystem). It lives in its own module now —
// see download.ts for why a four-line helper could not stay next to the highlighter stylesheet.
import { downloadBlob } from "./download";
import { services } from "../services";
export { downloadBlob };

const baseName = (s: Session): string => `ml-${s.kind === "agent" ? "agent" : "chat"}-${s.hash}`;

/** Download a session as Markdown — a bare `.md`, or a `.zip` with real PNG sidecars when it has
 *  screenshots, because base64 in a text file is unreadable to a coding assistant and a `.png` is not. */
export function exportSession(hash: string): void {
    const s = sessionMap.get(hash);
    if (!s) return;
    const base = baseName(s);
    const { md, images } = serializeSession(s);
    if (!images.length) { services().saveFile(`${base}.md`, new Blob([md], { type: "text/markdown" })); return; }
    services().saveFile(`${base}.zip`, zipStore([{ name: "run.md", bytes: new TextEncoder().encode(md) }, ...images]));
}

/**
 * Export the session as JSON, for programs rather than people. Always one file: images
 * ride inline as data URLs, because something ingesting exports should not have to
 * unarchive. See `docs/spec/PROGRAMMATIC_EXPORT.md`.
 *
 * @param {string} hash The session to export.
 */
export function exportSessionJson(hash: string): void {
    const s = sessionMap.get(hash);
    if (!s) return;
    // BUILD_INFO identifies the COMMIT, which is what says whether two exports are comparable; the host's own
    // version only moves on releases, and a page served from a build has no such number at all. The uncommitted
    // diff is left out of a file the user is about to download and share — see ExportProvenance.includeDirtyDiff.
    const version = services().appVersion ?? undefined;
    services().saveFile(`${baseName(s)}.json`, new Blob([serializeSessionJson(s, { version, build: BUILD_INFO })], { type: "application/json" }));
}

/** Whether a PDF can be produced HERE. It is really "print this document and choose Save as PDF", so it needs a
 *  print dialog: a browser has one, a phone app's WebView has none and no tab to open one in. The export picker
 *  asks before offering the format, rather than offering a button that would do nothing. */
export const canPrintSession = (): boolean => services().printDoc !== null;

/** Print a session to PDF, where {@link canPrintSession}. How the document reaches a print dialog is the host's
 *  business — an extension frame hands it to a real tab, a plain page prints it in an offscreen iframe. */
export async function printSession(hash: string): Promise<void> {
    const s = sessionMap.get(hash);
    if (!s) return;
    await drawDiagrams(s);
    services().printDoc?.(sessionToHtml(s, baseName(s)));
}

/** Draw every ```mermaid fence in `s` in the light theme the PDF is printed in, so `sessionToHtml` finds each in the
 *  cache: one never shown on screen, or shown only in the dark theme, would otherwise print as its code. The Markdown
 *  export keeps the source, which is what a reader of a `.md` file wants. */
async function drawDiagrams(s: Session): Promise<void> {
    if (typeof document === "undefined") return;
    const srcs = new Set([...serializeSession(s).md.matchAll(/```mermaid\n([\s\S]*?)```/g)].map((m) => m[1].replace(/\n$/, "")));
    if (!srcs.size) return;
    await Promise.all([...srcs].map((src) => renderMermaid(src, document, false)));
}
