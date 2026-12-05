// RenderDescriptor renderers — a serializable RenderDescriptor → a debug panel. The
// registry (RenderPanel) is keyed by `type`; a tool supplies one (page-side) or we
// auto-derive image/elements, else the default In:/Out: renders the raw result.
// Extracted from app.tsx; leans on the shared primitives in ./ui-kit.
import type { ComponentChildren } from "preact";
import { GLYPH, RESOLVED_LABEL, rungLabel, rungMeta } from "../export/fetch-ladder";
import { IconCheck, IconClose, IconCopy, IconExpand, IconEye, IconEyeOff, IconRows, IconSummary } from "../icons";
import { scrollToStepSeq, revisionStepSeq } from "./step-scroll";
import { useState, useRef, useEffect, useLayoutEffect, useMemo } from "preact/hooks";
import { signal } from "@preact/signals";
import type { RenderDescriptor, LocateSubstep, CodeRevision } from "../../contract/contract-render";
import type { TableSource } from "../../contract/contract-fetch";
import { codeDiff, diffStat } from "../../diff";
import { downloadBlob } from "../export/download";   // a table too large for the clipboard is saved as a file
import { elementReference } from "../../dom/dom";
import { pyFormat, lineChanged } from "../../python/py-format";
import { lineMapBetween } from "../../line-map";
import { services, type StoredTableRead } from "../services";
import { splitCuts, strippedInsideOf, type MarkPart } from "./turn-scan";
import { RedactedMark } from "./user-text";
import { summarizeColumns, summarizeRows, type ColumnSummary } from "../../table/table-summary";
import { rev, view, sessionMap, outMaxH, showOutTimes, focusMode, lsSet, BENCH_CODE_KEY, surface, codeLineNumbers, openBench, benchTimes } from "../store";
import { poolColor } from "../palette";
import { timeForOffset, alignedMarks, elideHour, hhmmss, hhmmssms, fmtDelta, fmtDur, hourNow, armHourTick, dayBreaks } from "../timestamps";
import { markdown, truncate, pretty, highlight } from "../format";
import { codeNotes, notesState, notesHidden, fetchLineNotes, toggleLineNotes, LocalAddressLine } from "./summaries";
import { localHostOf } from "../../local-address";
import { Prose } from "./prose";
import { JsonNode, JT_CUT, JT_SEEN } from "./json-tree";
import { parseLooseJson } from "../../json-repair";
import { notesByLine } from "../code/annotate";
import { followDrag } from "../drag";
import {
    openCtxMenu, ClickableImg, Code, panelCodeLinks, CopyBtn, SheetChip, inlineText, stepKey, cursorTipOn, cursorTipPlain, PointerChip, TipText,
    highlightToken, highlightEl, clearHighlight, tokenHover, pickedHover,
} from "../ui-kit";
import { displaySource } from "../code-block";
import { outputLinks, hasOutputLink, outputLinkTip } from "../output-links";
import { DiffLines, SplitLines } from "../code-diff";
import { Dialog } from "../dialog";
import { copyText } from "../copy-hash";
import { PkgCardRender } from "../card/pkg-card-view";
import { SettingCardRender } from "../card/setting-card-view";
import { FilesRuleCardRender } from "../card/files-rule-card-view";
import { useRawView } from "../raw-view";

/** A tool's returned DOM ELEMENTS, as a hoverable list. Each row carries the same stateless
 *  `clickSelector` the model was handed, so hovering outlines the node on the page and "copy reference"
 *  yields something that actually resolves. */
export function RenderElements({ items }: { items: { path: string; text?: string; index?: number }[] }) {
    const single = items.length === 1;   // one element → the #0 badge is noise; just show the element
    return (
        <div class="r-elements">
            {items.map((it, i) => {
                // Hover → outline it on the page (DevTools-style). A path that's an @pt/@box highlights
                // the point/region (via injected); a CSS selector highlights the element. Right-click a
                // selector row → a menu to copy a JS reference (nothing sensible for an @pt/@box).
                const isTok = /^@(?:pt|box):[0-9a-f]+$/.test(it.path);
                const menu = (e: MouseEvent) => openCtxMenu(e, [
                    { label: "Copy document.querySelector(…)", run: () => copyText(elementReference(it.path, it.index)) },
                    { label: "Copy selector", run: () => copyText(it.path) },
                ]);
                // This row has TWO pointer affordances — the cursor tip and the page highlight — and both end on
                // leave. `cursorTipOn` hands back its own `onPointerLeave`, and a JSX prop written after a spread
                // REPLACES the spread's silently, so writing `onPointerLeave={clearHighlight}` here left the tip up
                // over nothing until something else happened to unmount the row. Compose them, never restate one.
                const tip = isTok ? null : cursorTipOn("Right-click to copy a document.querySelector(…) for this element.");
                return (
                    <div class="r-el" key={it.index ?? i}
                        {...(tip ?? {})}
                        onPointerEnter={() => (isTok ? highlightToken(it.path) : highlightEl(it.path))}
                        onPointerLeave={() => { tip?.onPointerLeave?.(); clearHighlight(); }}
                        onContextMenu={isTok ? undefined : menu}>
                        {single ? null : <span class="r-el-idx">#{it.index ?? i}</span>}
                        {it.text ? <span class="r-el-text">«{it.text}»</span> : null}
                        <code class="r-el-path">{it.path}</code>
                    </div>
                );
            })}
        </div>
    );
}
// The `locate` debug view: model + mode header, then (grounding) the VLM prompt, the
// square the model saw with its box, and the element-location pass; (marks) just the
// badged shot. Picked element at the bottom.
// One substep of a locate run: a vision sub-call (its own In-prompt / image / Out-reply,
// with a raw⇄visualise image toggle) or a DOM snap (just a labelled image). The [N] badge
// numbers it; hovering explains what kind of step it is.
function LocateSubstepView({ s, n }: { s: LocateSubstep; n: number }) {
    const [raw, setRaw] = useRawView();   // "visualise" (the human overlay) by default
    const kind = s.prompt ? "a vision sub-call — its own prompt + reply, run standalone" : "a DOM hit-test — no model call";
    return (
        <div class="r-loc-sub">
            {s.note ? <div class="r-loc-note">{s.note}</div> : null}
            <div class="r-loc-subhead">
                <span class="tt r-loc-numtt"><span class="r-loc-num">{n}</span><span class="tt-pop left" role="tooltip">Sub-step {n}: {kind}.</span></span> {s.label}
            </div>
            {s.prompt ? <details class="io r-loc-io"><summary class="io-label">In (prompt): <span class="io-preview">{inlineText(s.prompt)}</span></summary><div class="io-body"><Code text={s.prompt} lang="text" /></div></details> : null}
            {s.image ? <div class="r-loc-stage">
                <ClickableImg src={raw && s.rawImage ? s.rawImage : s.image} alt={s.label} />
                {s.rawImage ? <div class="rr-toggle r-loc-viz">
                    <button class={raw ? "" : "on"} onClick={() => setRaw(false)}>visualise</button>
                    <button class={raw ? "on" : ""} onClick={() => setRaw(true)}>raw</button>
                </div> : null}
            </div> : null}
            {s.output != null && s.output !== "" ? <details class="io r-loc-io"><summary class="io-label">Out: <span class="io-preview">{inlineText(s.output)}</span></summary><div class="io-body"><Code text={s.output} lang="text" /></div></details> : null}
        </div>
    );
}

/** fetch_url's `ask`: the question the RUNNING model wrote, which another model answered over the fetched page. Marked
 *  as model-written (Shane, 2026-10-09: "Asked:" read like the user's question), with a tip naming both models, since
 *  the running one never saw the page, only the answer. */
function FetchAsk({ ask, answeredBy }: { ask: string; answeredBy?: string }) {
    rev.value;   // reactive: re-read when sessions change
    const driver = view.value.name === "detail" ? sessionMap.get(view.value.hash)?.model : undefined;
    const reader = answeredBy || "a reader model";
    const tip = driver && driver === answeredBy
        ? `${driver} wrote this question and sent the fetched page to a SEPARATE call of itself with it. That call read the page; this conversation got back only its answer.`
        : `${driver || "The model running this session"} wrote this question and sent the fetched page to ${reader} with it. It never read the page itself, only the answer below.`;
    return <div class="r-action-ask"><span class="r-action-ask-lbl" {...cursorTipPlain(tip)}>Model asked:</span>{" "}<q class="r-action-ask-q">{ask}</q></div>;
}

function LocateRender({ d }: { d: Extract<RenderDescriptor, { type: "locate" }> }) {
    // Is this vision sub-call's model the SAME as the agent driver's? If so, flag that
    // it still ran standalone (its image + reply never entered the driver's context) —
    // otherwise the matching name reads as if the driver itself saw and answered.
    rev.value;   // reactive: re-read when sessions change
    const driverModel = view.value.name === "detail" ? sessionMap.get(view.value.hash)?.model : undefined;
    const sameAsDriver = !!driverModel && d.model === driverModel;
    return (
        <div class="r-locate">
            <div class="r-loc-head">
                {d.mode === "grounding" ? "Grounding" : d.mode === "grid-grounding" ? "Grid → Grounding" : d.mode === "grid" ? "Grid" : "Set-of-Marks"} · <b>{d.model}</b>
                {sameAsDriver ? <span class="tt r-loc-delegated"> (standalone sub-call · not in the agent's context)<span class="tt-pop left" role="tooltip">This vision sub-call ran on its own — its image and reply were NOT added to the agent driver's conversation, even though it's the same model.</span></span> : null}
            </div>
            {d.substeps.map((s, i) => <LocateSubstepView key={i} s={s} n={i + 1} />)}
            <div class="r-loc-picked">
                <span class="tt">{d.pickedBy === "model" ? "Model picked" : "Snapped to"}<span class="tt-pop left" role="tooltip">{d.pickedBy === "model" ? "The model chose this by badge number (Set-of-Marks)." : d.pickedBy === "snap" ? "The model localized a region; the DOM hit-test chose this actual element." : "No element was selected."}</span></span>: {d.picked ? <code class="r-hoverable" {...pickedHover(d.picked)}>{d.picked}</code> : <span class="dim">(none)</span>}
            </div>
        </div>
    );
}

// `python_exec`'s In slot: a notebook-cell header — the run mode (hover explains what
// `script`/`cast:pt`/`cast:box` mean), the input screenshot the script saw, and the source.
const PY_MODE = {
    script: { label: "script", tip: "General scripting — the return comes back as text." },
    pt: { label: "cast: pt", tip: "The return is validated as a point ([x,y]/{x,y}) and minted as a clickable @pt." },
    box: { label: "cast: box", tip: "The return is validated as a box and minted as an @box region." },
} as const;
// A Jupyter/DataFrame-style preview of the injected `df`: a numbered index gutter, sticky
// header, zebra rows + vertical rules, right-aligned monospace numbers — plus click-to-sort
// (cycles asc→desc→none, preserving the pandas index), drag-to-resize columns, collapse, and
// copy-CSV. Zero-dep (no grid library — it's a capped debug preview). Human-only, so it shows
// up to PY_DF_ROWS rows, not the model's cap.
const PY_DF_ROWS = 200;
/** One DataFrame cell as text. A pandas column can legitimately hold a dict or a list — `dict(per_q)` in a
 *  cell is an ordinary thing to write — and `String()` renders those as `[object Object]`, which is a wrong
 *  answer printed in the place the reader is looking for the right one. Serialised as JSON instead, which is
 *  what the value IS by the time it reaches here (the sandbox returns through `json.dumps`).
 *
 *  Exported and pure so it is testable: this shipped for as long as it did because nothing asserted on the
 *  text of a non-scalar cell. */
/** The producer's marker for a cell it could not represent — set in python-runtime.ts, where the real type
 *  is still known. Without it an arbitrary object arrives from pandas as `{}`, which is a PLAUSIBLE value
 *  and so reads as the truth. */
const UNRENDERABLE = "__ml_unrenderable__";
const markedType = (v: unknown): string | null => {
    const rec = v as Record<string, unknown> | null;
    return rec && typeof rec === "object" && typeof rec[UNRENDERABLE] === "string" ? (rec[UNRENDERABLE] as string) : null;
};

/** ONE DATAFRAME CELL as text — or NULL when it has no honest representation, which the table draws as a
 *  marker naming the type. `[object Object]` and a bare `{}` are both a wrong fact printed exactly where
 *  the reader is looking for the right one. The CSV copy goes through this too, so what you paste cannot
 *  disagree with what you saw. */
export const dfCell = (v: unknown): string | null => {
    if (v == null) return "NaN";
    if (typeof v === "object") {
        if (markedType(v)) return null;                              // named by the producer, not guessed
        // `null` means "no text for this" — NOT the string "null", which would be a value that isn't there.
        // The caller renders a marker; the CSV writes an empty field, since a CSV has no way to say this.
        let j: string | undefined;
        try { j = JSON.stringify(v); } catch { return null; }        // circular
        if (j === undefined) return null;                             // a function, a symbol
        // AN EMPTY OBJECT FOR SOMETHING THAT IS NOT ONE. `Map`, `Set` and `Error` all stringify to `{}` —
        // and unlike a function they survive a structured clone, so they genuinely arrive here. Printing
        // `{}` for a Map of five entries is the same wrong-fact-in-the-right-place as `[object Object]`,
        // just quieter. A plain `{}` or `[]` is left alone: there it is the truth.
        const empty = j === "{}" || j === "[]";
        // REALM-SAFE. `v.constructor === Object` is false for a plain object that came from another realm —
        // an iframe, a jsdom window — which is precisely where this runs, so it would mark every ordinary
        // `{}` as unrenderable. The brand check has no such problem.
        const brand = Object.prototype.toString.call(v);
        const plain = brand === "[object Object]" || brand === "[object Array]";
        if (empty && !plain) return null;
        return j;
    }
    return String(v);
};

/** What went wrong with a cell we could not render, and what it WAS — a type is most of the answer when the
 *  question is "why is my column empty". Kept next to `dfCell` so the two cannot disagree about which values
 *  are unrenderable. */
export const dfCellType = (v: unknown): string => {
    const marked = markedType(v);
    if (marked) return marked;      // the Python type name, carried across from the sandbox
    if (Array.isArray(v)) return "list";
    if (v instanceof Date) return "datetime";
    const ctor = (v as { constructor?: { name?: string } })?.constructor?.name;
    return ctor && ctor !== "Object" ? ctor : typeof v;
};
const csvField = (v: unknown): string => {
    // The same coercion as the table, or the copied CSV disagrees with what is on screen.
    const s = v == null ? "" : (dfCell(v) ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
// A delimiter read out loud. "semicolon-separated" is legible where "`;`-separated" is a character to
// squint at, and this line exists precisely because the separator was a GUESS worth checking.
const DELIM_NAME: Record<string, string> = { ",": "comma", "\t": "tab", ";": "semicolon", "|": "pipe" };

/** What a column IS, shown before the affordance — a header tip that only offered "click to sort" said the
 *  least interesting thing about the column. The dtype comes from the frame (so it is what pandas will infer,
 *  not a guess made here); the counts are computed over the rows the PANEL holds, which is why a prefix says
 *  so rather than presenting them as the column's.
 *
 *  Authored JSX, never a string: a column name comes from a fetched file's header, which is outside content
 *  in exactly the way a tool result is, and the string overload of `cursorTipOn` renders markdown. */
function ColumnTip({ name, dtype, rows, col, total }: { name: string; dtype?: string; rows: (string | number | boolean | null)[][]; col: number; total: number }) {
    const vals = rows.map(r => r[col]);
    const nulls = vals.filter(v => v == null || v === "").length;
    const distinct = new Set(vals.filter(v => v != null && v !== "").map(v => String(v))).size;
    const nums = vals.filter((v): v is number => typeof v === "number");
    const fmt = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
    const partial = total > rows.length;
    return (
        <>
            <div><b>{name}</b>{dtype ? <span class="dim"> · {dtype}</span> : null}</div>
            <div class="dim">{fmt(rows.length - nulls)} values · {fmt(nulls)} null · {fmt(distinct)} distinct</div>
            {nums.length ? <div class="dim">min {fmt(Math.min(...nums))} · max {fmt(Math.max(...nums))} · mean {fmt(nums.reduce((a, n) => a + n, 0) / nums.length)}</div> : null}
            {partial ? <div class="dim">over the first {fmt(rows.length)} of {fmt(total)} rows</div> : null}
            <div class="tip-rule" />
            <div>Click to sort by this column.</div>
        </>
    );
}

/** A stored table read whole, as column arrays. */
type WholeTable = { rowCount: number; columns: Record<string, (string | number | boolean | null)[]> };
// Whole tables read this session, by value key, so reopening a step or flipping its view does not decode the table
// again. A few only: each can be hundreds of thousands of rows.
const wholeTables = new Map<string, Promise<WholeTable>>();
const WHOLE_TABLES_KEPT = 4;
/** Read a stored table whole through the host (services().storedTable), sharing one read per key; null where the host
 *  cannot reach a value store. A failed read is not kept, so the next attempt tries again. */
function readWholeTable(key: string, opts: StoredTableRead): Promise<WholeTable> | null {
    const read = services().storedTable;
    if (!read) return null;
    let p = wholeTables.get(key);
    if (!p) {
        p = read(key, opts);
        wholeTables.set(key, p);
        p.catch(() => wholeTables.delete(key));
        while (wholeTables.size > WHOLE_TABLES_KEPT) wholeTables.delete(wholeTables.keys().next().value as string);
    }
    return p;
}

/** The table view's SUMMARY mode (docs/spec/TABLE_VIEW.md): one row per column with its dtype, counts, and a glance at
 *  its values (a histogram and range for numbers, the top values for anything else, the split for booleans). `basis`
 *  says what the summary was computed over, because a summary of a preview must never pass for the table's. */
function TableSummary({ summary, basis, style }: { summary: ColumnSummary[]; basis: string; style?: Record<string, string> }) {
    const fmt = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });
    return (
        <div class="r-df-scroll" style={style}>
            <div class="dim r-df-basis">{basis}</div>
            <table class="r-df-table r-df-sum">
                <thead><tr><th>column</th><th>dtype</th><th class="r-td-num">non-null</th><th class="r-td-num">null</th><th class="r-td-num">distinct</th><th>values</th></tr></thead>
                <tbody>{summary.map((c) => {
                    const peak = c.numeric ? Math.max(...c.numeric.hist, 1) : 1;
                    const total = c.count || 1;
                    return (
                        <tr key={c.name}>
                            <td>{c.name}</td>
                            <td class="dim">{c.dtype}</td>
                            <td class="r-td-num">{fmt(c.count)}</td>
                            <td class={`r-td-num${c.nulls ? "" : " dim"}`}>{fmt(c.nulls)}</td>
                            <td class="r-td-num">{fmt(c.distinct)}</td>
                            <td>{c.numeric ? (
                                <span class="r-df-sumval">
                                    <span class="r-df-spark" aria-hidden="true">{c.numeric.hist.map((h, i) => <i key={i} style={{ height: `${h ? Math.max(8, (h / peak) * 100) : 0}%` }} />)}</span>
                                    {fmt(c.numeric.min)} … {fmt(c.numeric.max)} · mean {fmt(c.numeric.mean)}
                                </span>
                            ) : c.bool ? (
                                <span class="r-df-sumval">
                                    <span class="r-df-split" aria-hidden="true"><i style={{ width: `${(c.bool.true / total) * 100}%` }} /></span>
                                    true {fmt(c.bool.true)} · false {fmt(c.bool.false)}
                                </span>
                            ) : c.top?.length ? (
                                <span class="r-df-sumval">
                                    <span class="r-df-split" aria-hidden="true"><i style={{ width: `${(c.topShare ?? 0) * 100}%` }} /></span>
                                    {c.top.map((t) => `${t.value} ${fmt(t.count)}`).join(" · ")}
                                    <span class="dim"> ({Math.round((c.topShare ?? 0) * 100)}%)</span>
                                </span>
                            ) : <span class="dim">no values</span>}</td>
                        </tr>
                    );
                })}</tbody>
            </table>
        </div>
    );
}

/** A pandas DataFrame, drawn as JUPYTER draws one: numbered index gutter, sticky header, zebra rows,
 *  right-aligned monospace numbers, NaN styling — plus click-to-sort, drag-to-resize, collapse and
 *  copy-CSV. Zero-dep, no grid library. A cell with no JSON form renders as a marker naming its type
 *  rather than as `[object Object]`.
 *
 *  `noCollapse` drops the hide/show control. Collapsing is for a LOG, where a wide table sits in a scrolling
 *  transcript you are reading past; in the bench the tab strip already decides what is on screen, so a
 *  second control for "don't show me this" is one that undoes the choice you just made with the first.
 *
 *  `rowCount` is the SOURCE's row count when `rows` is only a prefix of it, and it changes what the view is
 *  allowed to claim: the footer counts off the real total, and "copy CSV" says how much of the table it is
 *  actually handing you. `dtypes`/`delimiter`/`headerless` are what the MODEL is told about a fetched table,
 *  shown here so the reader is not the only one guessing.
 *
 *  Two modes (docs/spec/TABLE_VIEW.md): ROWS, and a per-column SUMMARY that is the default once the table is larger than
 *  the rows the grid draws, since past that the rows on screen are a prefix nobody chose. `value` is the value-store key
 *  of the whole table when `rows` is its preview: the summary is then computed over every row, and the copy control
 *  copies (or saves) all of them. Without it, both work over the preview and say so. */
export function PyDfTable({ columns, rows, noCollapse, rowCount, dtypes, delimiter, headerless, value }: { columns: string[]; rows: (string | number | boolean | null)[][]; noCollapse?: boolean; rowCount?: number; dtypes?: Record<string, string>; delimiter?: string; headerless?: boolean; value?: string }) {
    const cols = columns.length ? columns : (rows[0] || []).map((_, i) => String(i));
    const [collapsed, setCollapsed] = useState(false);
    const [sort, setSort] = useState<{ c: number; dir: 1 | -1 } | null>(null);
    const [widths, setWidths] = useState<Record<number, number>>({});
    const [copied, setCopied] = useState(false);
    const [mode, setMode] = useState<"rows" | "summary">((rowCount ?? rows.length) > PY_DF_ROWS ? "summary" : "rows");
    const [whole, setWhole] = useState<{ data?: WholeTable; error?: string; loading?: boolean }>({});
    // FIND and HEIGHT, as the output cell has them: Ctrl/Cmd+F in the focused table searches the grid on screen (the rows,
    // or in summary mode the column names and their values), and a grip under it drags the 320px cap taller.
    const body = useRef<HTMLDivElement>(null);
    const [dragH, setDragH] = useState<number | null>(null);
    const [overflows, setOverflows] = useState(false);
    const scroller = (): HTMLElement | null => body.current?.querySelector<HTMLElement>(":scope > .r-df-scroll") ?? null;
    useEffect(() => {
        const el = scroller();
        const over = !!el && el.scrollHeight - el.clientHeight > 2;
        if (over !== overflows) setOverflows(over);
    });
    const find = useFind(body, (_el, r) => {
        const sc = scroller();
        if (!sc) return;
        const box0 = sc.getBoundingClientRect(), hit = r.getBoundingClientRect();
        // Only when the match is out of view, with headroom for the find bar that sits over the grid's top edge.
        if (hit.top < box0.top + 40 || hit.bottom > box0.bottom - 8) sc.scrollTop += (hit.top - box0.top) - sc.clientHeight / 3;
        revealSideways(sc, r, hit);
    }, ":scope > .r-df-scroll");
    const onGrab = (e: any): void => {
        const startY = e.clientY, start = scroller()?.getBoundingClientRect().height ?? 320;
        followDrag(e, (ev) => setDragH(Math.max(60, Math.round(start + (ev.clientY - startY)))));
    };
    const scrollStyle = dragH != null ? { maxHeight: `${dragH}px` } : undefined;

    // Sort a [originalIndex, row] view so the gutter keeps the pandas index (like sort_values);
    // numbers compare numerically, strings by locale, nulls (NaN) always sink to the bottom.
    let view = rows.map((r, i) => [i, r] as [number, (string | number | null)[]]);
    if (sort) view = [...view].sort(([, a], [, b]) => {
        const x = a[sort.c], y = b[sort.c];
        if (x == null) return y == null ? 0 : 1;
        if (y == null) return -1;
        return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) * sort.dir;
    });
    const shown = view.slice(0, PY_DF_ROWS);

    const cycleSort = (c: number) => setSort(s => !s || s.c !== c ? { c, dir: 1 } : s.dir === 1 ? { c, dir: -1 } : null);
    // What the panel actually HOLDS. A fetched table ships at most RENDER_TABLE_ROWS rows here, so `rows` is
    // frequently a prefix of a much larger table — and a control that says "copy CSV" while producing a
    // prefix hands the user a file that claims to be the table. It leaves the panel and gets used elsewhere,
    // which makes it the worst place to be quietly approximate.
    const total = rowCount ?? rows.length;
    const partial = total > rows.length;
    // Past a few thousand rows the clipboard is the wrong sink — it is slow, it is silently size-limited in
    // some browsers, and what you want with a table that size is a file. Hand over a file instead.
    const CLIPBOARD_MAX_ROWS = 5000;
    // The WHOLE table, when the value store holds it and this host can reach the store. Read on demand (a summary shown,
    // a copy asked for), shared across views of the same value.
    const reachable = partial && !!value && !!services().storedTable && !whole.error;
    const loadWhole = (): Promise<WholeTable | null> => {
        const p = reachable ? readWholeTable(value!, { columns: cols, ...(delimiter ? { delimiter } : {}), ...(headerless ? { headerless: true } : {}) }) : null;
        if (!p) return Promise.resolve(whole.data ?? null);
        if (!whole.data) setWhole({ loading: true });
        return p.then((data) => { setWhole({ data }); return data; }, (e) => { setWhole({ error: String((e as Error)?.message ?? e) }); return null; });
    };
    useEffect(() => {
        if (mode === "summary" && !collapsed && reachable && !whole.data && !whole.loading) void loadWhole();
    }, [mode, collapsed, value]);
    const summary = useMemo(() => mode !== "summary" ? null
        : whole.data ? summarizeColumns(cols, cols.map((c) => whole.data!.columns[c] ?? []), dtypes)
        : summarizeRows(cols, rows, dtypes), [mode, whole.data, rows, cols.join("\u0000")]);
    const fmtN = (n: number) => n.toLocaleString("en-US");
    const basis = whole.data ? `Summary of all ${fmtN(whole.data.rowCount)} rows.`
        : !partial ? `Summary of all ${fmtN(total)} rows.`
        : whole.loading ? `Summary of the first ${fmtN(rows.length)} of ${fmtN(total)} rows, while the whole table loads…`
        : whole.error ? `Summary of the first ${fmtN(rows.length)} of ${fmtN(total)} rows only. The whole table could not be read: ${whole.error}`
        : `Summary of the first ${fmtN(rows.length)} of ${fmtN(total)} rows only: the whole table is not stored.`;
    const asFile = (reachable ? total : rows.length) > CLIPBOARD_MAX_ROWS;
    const csvOf = (n: number, cell: (r: number, j: number) => unknown) =>
        [cols.map(csvField).join(","), ...Array.from({ length: n }, (_, r) => cols.map((_, j) => csvField(cell(r, j))).join(","))].join("\n");
    const deliver = (text: string, n: number) => {
        if (asFile) { downloadBlob(`table-${n}-rows.csv`, new Blob([text], { type: "text/csv" })); return; }
        navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); }, () => {});
    };
    const copyCsv = async () => {
        if (reachable) {
            const d = await loadWhole();
            if (d) { deliver(csvOf(d.rowCount, (r, j) => d.columns[cols[j]]?.[r]), d.rowCount); return; }
            return;   // the error is now on the control's tip, and its label falls back to the prefix
        }
        deliver(csvOf(rows.length, (r, j) => rows[r][j]), rows.length);
    };
    const copyLabel = copied ? "Copied ✓" : reachable ? `${asFile ? "save" : "copy"} all ${fmtN(total)} rows`
        : partial ? `${asFile ? "save" : "copy"} ${fmtN(rows.length)} rows` : asFile ? "save CSV" : "copy CSV";
    const copyTip = reachable
        ? `Reads the whole table (${fmtN(total)} rows) from the value store and ${asFile ? "saves it as a .csv file" : "copies it as CSV"}.`
        : partial
        ? `The panel holds the first ${fmtN(rows.length)} of ${fmtN(total)} rows, so this is a PREFIX — not the table.${whole.error ? ` The whole table could not be read: ${whole.error}` : ""} For all of it, pass the source to python_exec.`
        : asFile ? "Saves the whole table as a .csv file (too large for the clipboard)." : "Copies the whole table as CSV.";
    const modeTip = mode === "summary" ? "Show the rows." : `Summarise each column: dtype, nulls, distinct values, and a glance at the values${partial ? (value ? ", over the whole table" : ", over the rows the panel holds") : ""}.`;
    const startResize = (c: number, e: any) => {
        e.stopPropagation();
        const th = (e.currentTarget as HTMLElement).parentElement as HTMLElement;
        const startX = e.clientX, startW = widths[c] ?? th.offsetWidth;
        followDrag(e, (ev) => setWidths(w => ({ ...w, [c]: Math.max(40, startW + ev.clientX - startX) })));
    };

    return (
        <div class={`r-df${noCollapse ? " r-df-bare" : ""}`}
            {...(noCollapse ? { onContextMenu: (e: MouseEvent) => openCtxMenu(e, [{ label: copied ? "Copied ✓" : "Copy as CSV", run: () => { void copyCsv(); } }, { label: mode === "summary" ? "Show rows" : "Summarise columns", run: () => setMode((m) => (m === "summary" ? "rows" : "summary")) }]) } : {})}>
            {/* NO BAR IN THE BENCH. `hide table` is meaningless where the tab strip already decides what is
                on screen, and `copy CSV` alone then owned a whole row directly above the grid — the least
                important thing in the pane in its most prominent place. Below the grid was worse: it either
                floats at the pane's bottom, detached from the table it belongs to, or sits under it and gets
                scrolled out of reach exactly when the table is big enough to want it. So the action moves to
                where an action on a read surface belongs, the RIGHT-CLICK, through the panel's own menu
                (`openCtxMenu`) — an iframe cannot put items in the browser's one. */}
            {/* ICONS, with what the word said moved into the tip. Three labelled buttons is a sentence of chrome
                over every table — and the copy's label is the longest of them precisely because it carries the
                useful part ("copy all 300 rows"), which a tooltip holds just as well and a row above the grid does
                not. The accessible NAME keeps every word: that is what a screen reader and a keyboard user get,
                and what the tests assert against. */}
            {noCollapse ? null : (
                <div class="r-df-bar">
                    <button class="tt r-df-btn" aria-label={collapsed ? "Show the table" : "Hide the table"} onClick={() => setCollapsed(v => !v)}>
                        {collapsed ? <IconEyeOff /> : <IconEye />}<span class="tt-pop left" role="tooltip">{collapsed ? "Show the table" : "Hide the table"}</span>
                    </button>
                    {!collapsed ? <button class="tt r-df-btn" aria-label={copyLabel} onClick={() => { void copyCsv(); }} {...cursorTipPlain(`${copyLabel} — ${copyTip}`)}>{copied ? <IconCheck /> : <IconCopy />}</button> : null}
                    {!collapsed ? <button class="tt r-df-btn" aria-label={mode === "summary" ? "rows" : "summary"} onClick={() => setMode((m) => (m === "summary" ? "rows" : "summary"))} {...cursorTipPlain(modeTip)}>{mode === "summary" ? <IconRows /> : <IconSummary />}</button> : null}
                    {/* HOW IT WAS READ, which the model is told and the reader was not: the shape, the
                        delimiter we GUESSED (a wrong guess shows as mangled columns, so it should be legible
                        rather than inferred), and whether the column names were decided rather than read. */}
                    {!collapsed && (delimiter || headerless || rowCount) ? (
                        <span class="r-df-meta">
                            {rowCount ? `${total.toLocaleString("en-US")} rows × ${cols.length} columns` : null}
                            {delimiter ? ` · ${DELIM_NAME[delimiter] || `"${delimiter}"`}-separated` : null}
                            {headerless ? <span {...cursorTipOn("This file had no header row, so the columns are numbered by position — the same as read_csv(header=None). Nothing was lost.")}> · no header row</span> : null}
                        </span>
                    ) : null}
                </div>
            )}
            {collapsed && !noCollapse ? null : <><div class="r-df-body" ref={body} tabIndex={0} onKeyDown={find.onKey}>
                {find.bar}
                {mode === "summary" && summary ? <TableSummary summary={summary} basis={basis} style={scrollStyle} /> : <>
                <div class="r-df-scroll" style={scrollStyle}>
                    <table class="r-df-table">
                        <thead><tr>
                            <th class="r-df-idx"></th>
                            {cols.map((c, j) => (
                                <th key={j} style={widths[j] ? { width: `${widths[j]}px` } : undefined} onClick={() => cycleSort(j)} {...cursorTipOn(<ColumnTip name={c} dtype={dtypes?.[c]} rows={rows} col={j} total={total} />)}>
                                    {c}{sort && sort.c === j ? <span class="r-df-sort">{sort.dir === 1 ? " ▲" : " ▼"}</span> : null}
                                    <span class="r-df-resize" aria-label="Drag to resize this column" {...cursorTipOn("Drag to resize this column.")} onPointerDown={(e: any) => startResize(j, e)} onClick={(e: any) => e.stopPropagation()} />
                                </th>
                            ))}
                        </tr></thead>
                        <tbody>{shown.map(([origIdx, row], i) => (
                            <tr key={i}>
                                <td class="r-df-idx">{origIdx}</td>
                                {cols.map((_, j) => {
                                    const c = row[j];
                                    const text = dfCell(c);
                                    // A value with NO text is not an empty cell and must not look like one:
                                    // `[object Object]` was the old answer and it is a wrong fact printed
                                    // exactly where the reader is looking for the right one. The same marker
                                    // an unresolvable pointer uses, because it is the same situation — we
                                    // know something is there and cannot show it — and it says what it was.
                                    return <td key={j} class={typeof c === "number" ? "r-td-num" : (c == null ? "r-td-nan" : undefined)}>
                                        {/* Two different situations, and the tooltip says which: a value the
                                            SANDBOX marked (it has no JSON form at all, and pandas would have
                                            flattened it to an empty object) versus one that arrived here and
                                            could not be serialised (circular, a Map, a Set). Naming the wrong
                                            cause sends the reader looking in the wrong half of the system. */}
                                        {text ?? <span class="tok-unresolved r-td-unrend"
                                            {...cursorTipPlain(markedType(c)
                                                ? `This cell holds a ${dfCellType(c)}, which has no JSON form — without this marker it would show as an empty object, which is a value it is not. The run itself is unaffected; only this preview cannot show it.`
                                                : `This cell holds a ${dfCellType(c)} that could not be serialised for display (circular, or not JSON-representable). The model received the value itself; only this preview cannot show it.`)}>unrenderable {dfCellType(c)}</span>}
                                    </td>;
                                })}
                            </tr>
                        ))}</tbody>
                    </table>
                </div>
                {(rowCount ?? rows.length) > shown.length ? <div class="dim r-py-more">… {((rowCount ?? rows.length) - shown.length).toLocaleString("en-US")} more rows</div> : null}
                </>}
            </div>
            {!noCollapse && (overflows || dragH != null) ? <div class="r-outgrip" role="separator" aria-label="Drag to resize this table" {...cursorTipOn("Drag to resize this table")} onPointerDown={onGrab} /> : null}
            </>}
        </div>
    );
}
// A loaded DataFrame's provenance → a short source label + a hover tooltip clarifying where the
// data came from (so a multi-table run reads clearly, and the human knows what was fetched).
function tableSourceDesc(s: TableSource): { short: string; tip: string } {
    switch (s.kind) {
        case "sheet-external": return { short: `sheet ${s.label}`, tip: "This data was fetched from an EXTERNAL Google Sheet with your approval." };
        case "sheet-current": return { short: s.label, tip: "This data was fetched from the Google Sheet you're currently on." };
        case "fetch": return { short: s.label, tip: `This table was parsed from ${s.label}, which the agent had already fetched — it was read from the fetch cache, not requested again.` };
        case "pointer": return { short: s.label, tip: `This table is the one ${s.label} points at, handed over whole: nothing was fetched or parsed again.` };
        default: return { short: s.label, tip: `This data was extracted from a table on the current page (${s.label}).` };
    }
}
/** One input dataframe, as a section that focus mode can fold once the step has settled. Its own component
 *  because the fold has to seed a `details`' state (see `useFocusFold`) and hooks cannot live inside a map. */
function PyInTable({ fold, label, children }: { fold: boolean; label: ComponentChildren; children: ComponentChildren }) {
    const [open, setOpen, touched] = useFocusFold(fold);
    return (
        <details class={`r-py-table r-py-sec${fold ? " focus-fold" : ""}${touched ? " touched" : ""}`} open={open}
            onToggle={(e: any) => setOpen(!!e.currentTarget.open)}>
            <summary class="r-py-lbl">{label}</summary>
            {children}
        </details>
    );
}

/** Which step a code block belongs to, and what it produced — everything the block needs to ask the
 *  utility model about ITSELF. Threaded down from the step because a RenderDescriptor is serializable
 *  data and knows nothing about the run it came from. Absent (the export, a preview) → no tools. */
export interface CodeCtx { hash: string; seq: number; result?: string; }

/** The affordances on a rendered code block: annotate it, show/hide those annotations, and get the source
 *  somewhere you can run it. Deliberately quiet — half-opacity until the block is hovered, because a
 *  toolbar competing with the code for attention is the opposite of what a code block is for. */
function CodeTools({ ctx, lang, src }: { ctx: CodeCtx; lang: string; src: string }) {
    const rv = rev.value;   // subscribe: notes land on a rev bump (the step is signal-memoized → won't)
    const [flash, setFlash] = useState("");
    const key = stepKey(ctx.hash, ctx.seq);
    const notes = codeNotes.get(key);
    const state = notesState.get(key);
    const hasUtility = services().sideCalls(ctx.hash);
    const say = (msg: string) => { setFlash(msg); setTimeout(() => setFlash(""), 1600); };
    // The HUD card is a READING surface — an answer and the steps behind it, over the page. The bench is a
    // debug tool on the panel's own navigation, which the card does not have: sending someone there from a
    // corner card would either do nothing or replace what they were reading. Explain stays, because
    // understanding the code IS what that card is for.
    const python = lang === "python" && surface.value !== "card" && services().bench;
    return (
        <div class="code-tools" data-rev={rv}>
            {flash ? <span class="code-tools-flash">{flash}</span> : null}
            {/* One button, two roles. Before there are notes it ASKS; once they exist there is nothing
                left to ask, so it becomes the show/hide the notes need. */}
            {notes
                ? <button class={`tt code-tool${notesHidden.has(key) ? "" : " on"}`} onClick={() => toggleLineNotes(key)}>
                    <span>💡 notes</span>
                    <span class="tt-pop wrap left" role="tooltip">{notesHidden.has(key) ? "Show" : "Hide"} the line notes. They are model-generated, so treat them as a gloss rather than an authority.</span>
                </button>
                : <button class="tt code-tool" disabled={!hasUtility || state === "loading"}
                    onClick={() => fetchLineNotes(key, lang, src, ctx.result)}>
                    <span>💡 {state === "loading" ? "reading…" : state === "error" ? "retry" : "explain"}</span>
                    <span class="tt-pop wrap left" role="tooltip">{!hasUtility
                        ? "Annotating code needs a utility model: set one in Settings (on the session's own runtime, for a remote one)."
                        : state === "error"
                            ? "The utility model returned nothing usable. Ask again?"
                            : "Annotate the interesting lines with the utility model, given this code and what it printed. Model-generated and approximate — a good-enough gloss, not a precise explanation."}</span>
                </button>}
            {python
                /* The REFLOWED source, deliberately: it is the code that ran (py-format never changes a
                   token) and it is what you are looking at, so what lands in the bench is what you pressed
                   the button next to. `openBench` is shared with the toolbar button and honours the dock —
                   this used to go straight to the full page, which is exactly the trip the drawer exists to
                   stop, since you press this FROM a step in order to compare against that step. */
                ? <button class="tt code-tool" onClick={() => openBench(src)}>
                    <span>▶ bench</span>
                    <span class="tt-pop wrap left" role="tooltip">Open this script in the Python bench, where you can edit it and run it against the same sandbox. Replaces whatever is in the bench now.</span>
                </button>
                /* The ICON rather than the word: it sits beside `explain`, which is a verb you have to read, and
                   two words in a row over a code block read as a menu. The tooltip says the same sentence it
                   always did, and it is the same glyph the raw view's copy uses — one copy affordance, one
                   shape, wherever it turns up. */
                : <button class="tt code-tool" aria-label="Copy this code" onClick={() => { void copyText(src); say("copied"); }}>
                    <IconCopy />
                    <span class="tt-pop wrap left" role="tooltip">Copy the source exactly as shown here — reflowed for reading, with the same tokens that ran.</span>
                </button>}
        </div>
    );
}

/** The notes to draw on a block, or undefined when there are none / they are hidden. Reads `rev` so a
 *  landed annotation repaints. */
function notesForBlock(ctx: CodeCtx | undefined, rv: number): Map<number, string> | undefined {
    void rv;
    if (!ctx) return undefined;
    const key = stepKey(ctx.hash, ctx.seq);
    const notes = codeNotes.get(key);
    return notes && !notesHidden.has(key) ? notesByLine(notes) : undefined;
}

/** The three views of a revising call's block: its code, the diff against the call it revises, and that diff in two columns. */
export type RevisionView = "code" | "diff" | "split";
/** Narrower than this (px of the block's own width) two code columns do not fit, and `split` draws as `diff`. */
export const SPLIT_MIN_PX = 520;

/** Is this element narrower than `min` px? Measured on the element itself (a panel can be dragged to any width, and so
 *  can a docked bench), re-read on every resize. Unmeasurable (no layout, no ResizeObserver) reads as wide enough. */
function useNarrow(el: { current: HTMLElement | null }, min: number): boolean {
    const [narrow, setNarrow] = useState(false);
    useLayoutEffect(() => {
        const node = el.current;
        if (!node) return;
        const read = (w: number): void => setNarrow(w > 0 && w < min);
        read(node.getBoundingClientRect().width);
        if (typeof ResizeObserver === "undefined") return;
        const ro = new ResizeObserver((es) => read(es[0]?.contentRect.width ?? node.getBoundingClientRect().width));
        ro.observe(node);
        return () => ro.disconnect();
    }, [min]);
    return narrow;
}

/** The code | diff | split switch of a revising call's block, in the block's header and again in its maximised view, so the
 *  two are one control over one state. `narrow` marks `split` as drawing the diff.
 */
function RevisionSwitch({ views, picked, narrow, onPick }: { views: [RevisionView, string][]; picked: RevisionView; narrow: boolean; onPick: (v: RevisionView) => void }) {
    return (
        <span class="r-diff-seg" role="group" aria-label="View">
            {views.map(([v, tip]) => <button key={v} type="button" class={`r-diff-segbtn${picked === v ? " on" : ""}`}
                aria-pressed={picked === v} data-fallback={v === "split" && narrow ? "" : undefined}
                onClick={() => onPick(v)} {...cursorTipPlain(tip)}>{v}</button>)}
        </span>
    );
}

/** WHAT CHANGED SINCE THE CALL THIS REVISES. The commonest loop in a run is: a code tool fails, the model
 *  retries with a tweak, and the reader diffs two twenty-line blocks by eye to find the one line that moved.
 *
 *  Both sides are REFLOWED before comparing (the same `displaySource`/`pyFormat` the block itself draws
 *  through), or pure spacing differences drown the real change — a model writes dense on purpose, and two
 *  calls it wrote a minute apart are not spaced the same way.
 *
 *  The header says WHAT it is diffing against and takes you there, because a diff whose other side you
 *  cannot see is half an answer. At its right a switch (code | diff | split) REPLACES the body in place: one
 *  body at a time, so the diff never stacks on top of the code and doubles the block's height. The model's own
 *  account of the change sits BESIDE the diff views, marked as its claim: it answers from what it MEANT to
 *  change, and the two disagree exactly when this is worth reading.
 *
 *  `children` is the code view (the block's own, with its tools); without them the view is a plain `Code`.
 *  `view` is the one it opens on, which a caller only sets to show a particular one (the gallery).
 *  @group transcript, code
 *  @gallery code view {"revision":{"ref":"9d3822f","tool":"exec","seq":1,"label":"the timeline survey","before":"const a = [1, 2, 3];\nconst n = a.length;\nreturn n;","claim":"Counts both lists."},"after":"const a = [1, 2, 3];\nconst b = [4, 5];\nconst n = a.length + b.length;\nreturn n;","lang":"javascript","view":"code"}
 *  @gallery diff view with links {"revision":{"ref":"9d3822f","tool":"exec","seq":1,"before":"// docs: https://example.com/old\nconst n = 1;\nreturn n;"},"after":"// docs: https://example.com/new\nconst n = 2;\nreturn n; // javascript:alert(1)","lang":"javascript","view":"diff"}
 *  @gallery diff view {"revision":{"ref":"9d3822f","tool":"exec","seq":1,"label":"the timeline survey","before":"const a = [1, 2, 3];\nconst n = a.length;\nreturn n;","claim":"Counts both lists."},"after":"const a = [1, 2, 3];\nconst b = [4, 5];\nconst n = a.length + b.length;\nreturn n;","lang":"javascript","view":"diff"}
 *  @gallery split view {"revision":{"ref":"9d3822f","tool":"exec","seq":1,"label":"the timeline survey","before":"const a = [1, 2, 3];\nconst n = a.length;\nreturn n;","claim":"Counts both lists."},"after":"const a = [1, 2, 3];\nconst b = [4, 5];\nconst n = a.length + b.length;\nreturn n;","lang":"javascript","view":"split"}
 *  @gallery narrow, split falls back to diff {"revision":{"ref":"9d3822f","tool":"exec","seq":1,"label":"the timeline survey","before":"const a = [1, 2, 3];\nconst n = a.length;\nreturn n;","claim":"Counts both lists."},"after":"const a = [1, 2, 3];\nconst b = [4, 5];\nconst n = a.length + b.length;\nreturn n;","lang":"javascript","view":"split","splitMinPx":100000}
 *  @gallery-flow maximised tests/gallery-flows/CodeDiff.mjs {"revision":{"ref":"9d3822f","tool":"exec","seq":1,"label":"the timeline survey","before":"const a = [1, 2, 3];\nconst n = a.length;\nreturn n;","claim":"Counts both lists."},"after":"const a = [1, 2, 3];\nconst b = [4, 5];\nconst n = a.length + b.length;\nreturn n;","lang":"javascript","view":"split"}
 *  @gallery failed step opens on the diff {"revision":{"ref":"9d3822f","tool":"exec","seq":1,"before":"const n = 1;\nreturn n;"},"after":"const n = 2;\nreturn nn;","lang":"javascript","failed":true}
 */
export function CodeDiff({ revision, after, lang, hash, failed, view: initial, splitMinPx = SPLIT_MIN_PX, children }: { revision: CodeRevision; after: string; lang: string; hash?: string; failed?: boolean; view?: RevisionView; splitMinPx?: number; children?: ComponentChildren }) {
    // THE DIFF IS WHERE IT OPENS ONLY WHEN THE STEP FAILED. That is when "what did I change" is the question you
    // are actually asking — a retry that WORKED is a step whose output you want, and a diff in front of the
    // code answers a question nobody asked. The code is one click away, and the header still says what it
    // revises and by how much, so nothing is hidden.
    //
    // Focus mode opens on the code either way: it reads the run as a conversation, and this is a debugger's
    // question even on a failure. Seeded like every other focus fold (see useFocusFold) rather than bound to the
    // signal, so a view you picked stays through the next poll.
    // THE NUMBERS ONLY WHEN THEY LINE UP WITH SOMETHING. They earn their width because the new-side column
    // is the same numbering the code block draws — so a diff row, a margin note and the failure mark
    // all name the same line and you can read straight down between them. With the block's own gutter off
    // they line up with nothing, and are just width taken in a narrow panel. A failure turns that gutter on by
    // itself (see `Code`), so the two can never disagree.
    const nums = codeLineNumbers.value || !!failed;
    const focus = focusMode.value;
    const dflt: RevisionView = failed && !focus ? "diff" : "code";
    const [picked, setPicked] = useState<RevisionView>(initial ?? dflt);
    const seeded = useRef(focus);
    if (seeded.current !== focus) { seeded.current = focus; setPicked(dflt); }
    const [maxed, setMaxed] = useState(false);
    const root = useRef<HTMLDivElement>(null);
    const narrow = useNarrow(root, splitMinPx);
    const before = lang === "python" ? pyFormat(revision.before).text : displaySource(revision.before, lang, true);
    const rows = useMemo(() => codeDiff(before, after), [before, after]);
    // Nothing to show is not the same as nothing to say: a retry whose source is IDENTICAL is a fact worth
    // stating, since the model believes it changed something. There is no diff to switch to then.
    const stat = rows ? diffStat(rows) : { added: 0, removed: 0 };
    const shown: RevisionView = !rows ? "code" : picked === "split" && narrow ? "diff" : picked;
    const bodyOf = (v: RevisionView, plain: boolean): ComponentChildren => v === "code"
        ? (plain || !children ? <Code text={after} lang={lang} hash={hash} /> : children)
        : v === "split" ? <SplitLines rows={rows!} lang={lang} numbers={nums} class="r-diff-body" links={panelCodeLinks(hash)} />
        : <DiffLines rows={rows!} lang={lang} numbers={nums} class="r-diff-body" links={panelCodeLinks(hash)} />;
    const claimFor = (v: RevisionView): ComponentChildren => v !== "code" && revision.claim
        ? <div class="r-diff-claim"{...cursorTipOn("The model's own account of what it changed. The diff below is computed from the two sources; this is not.")}>
            <span class="r-diff-claim-tag">the model says:</span> <Prose md={revision.claim} steps={sessionMap.get(hash || "")?.steps} hash={hash} /></div>
        : null;
    const claim = claimFor(shown);
    // The maximised view is as wide as the panel gives it, so `split` is not folded to the diff there on the strength of
    // the inline block's width; it follows the same picked view, and a switch inside it is the inline one.
    const mshown: RevisionView = rows ? picked : "code";
    const viewsFor = (narrow: boolean): [RevisionView, string][] => [["code", "The code of this call."], ["diff", "What changed since the call this revises, one column."],
        ["split", narrow ? `Old and new side by side. Too narrow for two columns here (under ${splitMinPx}px), so this shows the diff.` : "Old and new side by side."]];
    const VIEWS = viewsFor(narrow);
    return (
        <div class="r-diff" ref={root} data-view={shown}>
            <div class="r-diff-head">
                <span class="r-diff-lbl">revises</span>
                {/* The pill IS the pointer, and it navigates — the same gesture a citation makes. The SHELL
                    is the shared PointerChip, so a reference reads the same here as it does under a step:
                    it was a CSS copy of that chip for a while, which is exactly how two surfaces start
                    drawing the same thing differently.
                    The LABEL is the model's own name for the output when it gave one, prefixed by the tool
                    so `the q1+q2 totals` is not mistaken for a step title — and the raw pointer when it did
                    not, because an id you can copy beats a name we invented. */}
                <PointerChip cls="r-diff-ref"
                    label={revision.label ? `${revision.tool}: ${revision.label}` : revision.ref}
                    onClick={() => scrollToStepSeq(revisionStepSeq(revision.ref, sessionMap.get(hash || "")?.steps), hash, "in")}
                    tip={<>Go to the {revision.tool} call this revises{revision.label ? <> — the model called it "{revision.label}"</> : null}.</>} />
                {rows
                    ? <span class="r-diff-stat"><b class="r-diff-add">+{stat.added}</b> <b class="r-diff-del">−{stat.removed}</b></span>
                    : <span class="r-diff-same">no change — the source is identical</span>}
                <span class="r-diff-tools">
                    {rows
                        ? <RevisionSwitch views={VIEWS} picked={picked} narrow={narrow} onPick={setPicked} />
                        : null}
                    <button type="button" class="icon-btn r-diff-max" aria-label="Maximise this view" onClick={() => setMaxed(true)} {...cursorTipOn("Open this view full size.")}><IconExpand /></button>
                </span>
            </div>
            {/* The model's CLAIM, always marked as one. It stays with the diff views, and is never a substitute for the rows. */}
            {claim}
            {/* EXACTLY ONE body: the switch replaces it, so a diff never stacks over the code. */}
            {shown === "code"
                ? bodyOf("code", false)
                : <div class="r-diff-view">{bodyOf(shown, false)}</div>}
            {maxed
                ? <Dialog onClose={() => setMaxed(false)} labelledBy={`rev-max-${revision.ref}`}>
                    <div class="r-max">
                        <div class="r-max-head">
                            <h2 class="r-max-title" id={`rev-max-${revision.ref}`}>Revises {revision.label ? `${revision.tool}: ${revision.label}` : revision.ref} · {mshown}</h2>
                            <span class="r-diff-tools">
                                {rows ? <RevisionSwitch views={viewsFor(false)} picked={picked} narrow={false} onPick={setPicked} /> : null}
                                <button type="button" class="icon-btn" aria-label="Close" onClick={() => setMaxed(false)} {...cursorTipOn("Close (Esc).")}><IconClose /></button>
                            </span>
                        </div>
                        {claimFor(mshown)}
                        <div class="r-max-body">{bodyOf(mshown, true)}</div>
                    </div>
                </Dialog>
                : null}
        </div>
    );
}

function PythonInRender({ d, live, failLine, ctx, failed }: { d: Extract<RenderDescriptor, { type: "python-in" }>; live?: boolean; failLine?: number | null; ctx?: CodeCtx; failed?: boolean }) {
    const rv = rev.value;   // subscribe: a landed annotation repaints the block (retained via data-rev below)
    const fmt = useMemo(() => pyFormat(d.code), [d.code]);
    // WHERE IT BROKE, marked on the code rather than only in the traceback — the traceback tells you a
    // number, and the number is only useful once you have found the line it names. Mapped through the
    // formatter, so it survives the reflow.
    const failAt = failLine != null ? (fmt.map[failLine] ?? failLine) : null;
    const failNote = failLine != null && lineChanged(d.code, fmt, failLine)
        ? `This line failed. It is shown reflowed for reading — in the code as written it was one longer line.`
        : "This line failed.";
    const block = useRef<HTMLDivElement>(null);
    const find = useCodeFind(block);
    return (
        <div class="r-python r-py-in">
            <div class="r-py-mode">Mode: <span class="tt"><span class="r-py-modeval">{PY_MODE[d.mode].label}</span><span class="tt-pop left" role="tooltip">{PY_MODE[d.mode].tip}</span></span></div>
            {d.image ? <div class="r-image r-py-img"
                {...(d.imageToken ? { onPointerEnter: () => highlightToken(d.imageToken!), onPointerLeave: clearHighlight } : {})}>
                <ClickableImg src={d.image} alt="input image" /><div class="r-image-label">input image (img / img_np){d.imageToken ? " — hover to locate on page" : ""}</div></div> : null}
            {(d.tables || []).map((t, i) => {
                const src = tableSourceDesc(t.source);
                const cols = t.columns?.length || t.rows?.[0]?.length || 0;
                // A SECTION, like the Out block's, so focus mode can fold the input data once the step has
                // settled — what a reader wants from a python step is the code and the answer, and the
                // dataframe that went in is the debugger's half. Open everywhere else, so nothing is hidden
                // from the view whose job is debugging.
                return <PyInTable key={i} fold={!live} label={<>
                        input table → <b class="r-py-var">{t.name}</b>{t.rows ? ` (${t.rows.length} × ${cols})` : ""}
                        {" · "}
                        {t.source.kind === "sheet-external"
                            ? <SheetChip id={t.source.label} label={t.source.name || undefined} />   /* id → a friendly chip; name = the real sheet title */
                            : <span class="tt r-py-src"><span class="r-py-srcval">{src.short}</span><span class="tt-pop left" role="tooltip">{src.tip}</span></span>}
                </>}>
                    {t.rows ? <PyDfTable columns={t.columns || []} rows={t.rows} rowCount={t.rowCount} />
                        : <div class="dim r-py-more">loaded via pd.read_html (no clean row preview)</div>}
                </PyInTable>;
            })}
            {/* The CITED cell for `:in`. A python step renders its inputs (image, dataframes) above the
                source, and a citation that scrolled to the top of the step landed the reader on a table when
                what they clicked was the code. The renderer declares it because only the renderer knows
                which of its sections is the answer. */}
            {/* REFLOWED for reading (see py-format.ts) — tokens untouched, so this is the code that ran. The
                line MAP is published on the element rather than passed between descriptors: the In and the
                Out are two independent RenderDescriptors rendered in two separate blocks, and threading one
                through the other would couple them for the sake of one number. */}
            {(() => {
                const blk = (
                    <div class={`code-block${find.bar ? " finding" : ""}`} data-cite="in" data-rev={rv} data-py-map={fmt.changed ? JSON.stringify(fmt.map) : undefined}
                        ref={block} tabIndex={0} onKeyDown={find.onKey}>
                        {find.bar ? <div class="code-find">{find.bar}</div> : null}
                        {ctx ? <CodeTools ctx={ctx} lang="python" src={fmt.text} /> : null}
                        <Code text={fmt.text} lang="python" hash={ctx?.hash} lineIds="pyline" markLine={failAt} markTitle={failNote} notes={notesForBlock(ctx, rv)} />
                    </div>);
                return d.revision ? <CodeDiff revision={d.revision} after={fmt.text} lang="python" hash={ctx?.hash} failed={failed}>{blk}</CodeDiff> : blk;
            })()}
        </div>
    );
}
// How close to the bottom still counts as "parked there" (px) — tail-follow keeps working through a pixel
// of rounding / a fractional device-pixel scroll instead of silently detaching.
const FOLLOW_SLACK = 24;
/** Is this scroller parked at (or within a hair of) the bottom? Pure arithmetic, so it unit-tests directly. */
export const atBottomOf = (el: { scrollHeight: number; scrollTop: number; clientHeight: number }): boolean =>
    el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK;
/** What a scroll event means for tail-follow: only a scroll the READER made re-arms it. `ownWrite` is the `scrollTop`
 *  a find reveal wrote; the event that write causes (it clamps at the tail, so the cell looks parked at the bottom)
 *  keeps `follow` as it was. The record is spent by the first event after it, so the reader's next scroll is judged. */
export const judgeScroll = (el: { scrollHeight: number; scrollTop: number; clientHeight: number }, ownWrite: number | null, follow: boolean): { follow: boolean; ownWrite: null } =>
    ({ follow: ownWrite !== null && el.scrollTop === ownWrite ? follow : atBottomOf(el), ownWrite: null });

/** Captured output, with the tail the MODEL NEVER RECEIVED marked. A tool clips its model-facing result to a
 *  context budget, but the UI keeps far more (UI_OUT_CAP) — so without this you'd read the surplus as "what the
 *  model saw". Everything past `seen` chars renders dimmed under an explicit label. Shared by python_exec and
 *  exec (and any future tool that reports a `seen` boundary). No boundary → plain output, unchanged. */
// The per-line timestamp helpers live in ./timestamps (pure — the exports read the same mapping). Re-exported
// here because this module is where they were first published and the standalone tests import them from it.
export { timeForOffset, alignedMarks, elideHour, fmtDelta } from "../timestamps";

/** One line of output with its http(s) links drawn as anchors (see output-links.ts for which qualify). The click opens a
 *  tab through `services().openLink` and never navigates the panel, as an approval's URL does; `href`, `target` and
 *  `rel` stay for the platform's own context menu. The tip names the HOST first, from the URL parser, and is JSX
 *  (a string would be rendered as Markdown, and the address is the program's to choose). A line with no link is the
 *  bare string, so nothing about the text nodes (the find, a selection) differs from before.
 *  @group transcript
 *  @gallery a linked line {"line":"Open this URL to continue in your web browser: https://github.com/login/device"}
 *  @gallery userinfo stays text {"line":"looks like good.com but goes to evil.com: https://good.com@evil.com/login"} */
export function LinkedLine({ line }: { line: string }) {
    const segs = outputLinks(line);
    if (segs.length === 1 && typeof segs[0] === "string") return <>{line}</>;
    return <>{segs.map((seg, i) => typeof seg === "string" ? seg
        : <a key={i} class="out-link" href={seg.url} target="_blank" rel="noopener noreferrer"
            onClick={(e) => { e.preventDefault(); services().openLink(seg.url); }}
            {...cursorTipOn(<>{outputLinkTip(seg)}</>)}>{seg.text}</a>)}</>;
}

/** Plain captured output (no timestamp gutter). With no http(s) link in it and no recorded cut, the code block it always
 *  was; with either, the same `pre.code > code.hljs` markup (numbered like a `Code` when the setting asks) with each link
 *  an anchor and each cut the worker's scrub recorded (`cuts`, the step's `redactions`) a redaction pill (`splitCuts`:
 *  never a marker matched in the text).
 *  @group sidebar/transcript
 *  @gallery a recorded cut and a forged one {"text":"token: [REDACTED:GITHUB_TOKEN]\nprinted by the page: [REDACTED:GITHUB_TOKEN]","cuts":[[7,"GITHUB_TOKEN"]]}
 *  @gallery plain {"text":"ok\n3 rows"} */
export function PlainOutput({ text, cuts }: { text: string; cuts?: unknown }) {
    const parts = cuts ? splitCuts(text, cuts) : null;
    if (parts && parts.some((p) => "mark" in p)) return <CutOutput parts={parts} />;
    if (!hasOutputLink(text)) return <Code text={text} lang="text" />;
    const lines = text.split("\n");
    if (!codeLineNumbers.value || !text.replace(/\n+$/, "").includes("\n"))
        return <pre class="code"><code class="hljs">{lines.flatMap((l, i) => [i ? "\n" : "", <LinkedLine key={i} line={l} />])}</code></pre>;
    return <pre class="code numbered"><code class="hljs">{lines.map((l, i) =>
        <span class="cline" key={i}><span class="lno">{i + 1}</span><span class="lcode"><LinkedLine line={l} />{l ? "" : " "}</span></span>)}</code></pre>;
}

/** THE LINE UNDER A STEP'S OUT whose script was handed text the scrub had cut (`strippedInside`): how many, and each
 *  name as a redaction pill. Outside the output's text and drawn from names and counts alone, so nothing the step
 *  printed can move or forge it. It can name a secret the output does not show: the script read it and printed none.
 *  @group sidebar/transcript
 *  @gallery two names {"counts":{"PLUG_PASSWORD":1,"DB_URL":1}}
 *  @gallery one {"counts":{"PLUG_PASSWORD":1}} */
export function StrippedInside({ counts }: { counts?: unknown }) {
    const { names, total } = strippedInsideOf(counts);
    if (!names.length) return null;
    return <div class="stripped-inside">{`${total} ${total === 1 ? "secret" : "secrets"} stripped inside this step: `}
        {names.flatMap((n, i) => [i ? ", " : "", <RedactedMark key={n} name={n} />])}</div>;
}

/** Output split at its recorded cuts, drawn line by line: each text stretch with its links, each cut a pill. A cut holds
 *  no newline (its placeholder has none), so a pill is always on one line. */
function CutOutput({ parts }: { parts: MarkPart[] }) {
    const lines: ComponentChildren[][] = [[]];
    parts.forEach((p, i) => {
        if ("mark" in p) { lines[lines.length - 1].push(<RedactedMark key={`m${i}`} name={p.mark} />); return; }
        p.text.split("\n").forEach((seg, j) => {
            if (j) lines.push([]);
            if (seg) lines[lines.length - 1].push(<LinkedLine key={`t${i}.${j}`} line={seg} />);
        });
    });
    if (!codeLineNumbers.value || lines.length < 2) return <pre class="code"><code class="hljs">{lines.flatMap((l, i) => [i ? "\n" : "", ...l])}</code></pre>;
    return <pre class="code numbered"><code class="hljs">{lines.map((l, i) =>
        <span class="cline" key={i}><span class="lno">{i + 1}</span><span class="lcode">{l}{l.length ? "" : " "}</span></span>)}</code></pre>;
}

/** Streamed output with a TIMESTAMP GUTTER — when each line was produced, per the executor's marks. The time
 *  is repeated only when it CHANGES, so a burst of lines reads as one moment rather than a wall of identical
 *  clocks. The gutter is its own element with `user-select: none`, so it is never part of the text you copy
 *  (and it was never part of what the model read). Falls back to a plain block when there are no marks or the
 *  gutter is switched off in Settings — the same markup either way, so the toggle changes only the gutter.
 *
 *  An http(s) address in the output is a link (see {@link LinkedLine}).
 *  @gallery links in output {"text":"fetched https://example.com/docs/api?page=2 (200)\nsee [https://en.wikipedia.org/wiki/Foo_(bar)].\nlook-alike https://good.com@evil.com/ stays text\nnot a link: javascript:alert(1)","marks":[[0,1700000000000],[60,1700000001000]]}
 *  @gallery links, no gutter {"text":"docs at https://example.com/a and https://example.org/b, thanks\ndone"} */
export function TimedOutput({ text, marks, groups, groupKeys, headWidth }: { text: string; marks?: [number, number][]; groups?: readonly string[]; groupKeys?: readonly string[]; headWidth?: number }) {
    if (!showOutTimes.value || !marks || !marks.length) return <PlainOutput text={text} />;
    const lines = text.split("\n");
    // `hourNow` is a SIGNAL, not Date.now(): a single timer bumps it at each hour boundary, so every gutter on
    // screen widens from mm:ss to hh:mm:ss the moment eliding stops being true — a long session left open
    // across the hour would otherwise keep claiming the current hour. armHourTick is idempotent and re-arms
    // only from a render, so the timer stops itself once no timestamped output is mounted.
    armHourTick();
    const short = elideHour(marks, hourNow.value);   // current hour throughout → show mm:ss, not hh:mm:ss
    // The gutter is time-only, so a run crossing midnight would put 00:00:01 directly under 23:59:58 with
    // nothing marking the day. A divider row goes in at each change (and resets the repeat elision, so the
    // first stamp of the new day always prints).
    const breaks = dayBreaks(text, marks);
    // GROUP COLOURS BY POSITION, not by hashing the name. A log's groups are a known, ordered, small set — the
    // same thing a POOL is — so they can be given distinct colours by construction instead of colliding
    // whenever two names happen to hash together, which on a four-group log is likely rather than unlucky.
    // `poolColor` is that rule already, palette included, and it spreads hues evenly once there are more groups
    // than the palette has colours. The order is the caller's and must be over EVERY group the log holds, not
    // the ones currently shown, or hiding one would recolour the rest.
    const colorOf = new Map((groupKeys ?? []).map((g, i) => [g, poolColor(i, (groupKeys ?? []).length)]));
    let off = 0, shown = "", prevTs: number | null = null;
    const rows: preact.ComponentChild[] = [];
    lines.forEach((line, i) => {
        const day = breaks.get(i);
        if (day) { shown = ""; rows.push(<div class="r-ts-day" key={`d${i}`}><span class="r-ts-day-lbl">{day}</span></div>); }
        const ts = timeForOffset(marks, off);
        off += line.length + 1;
        const label = ts == null ? "" : (short ? hhmmss(ts).slice(3) : hhmmss(ts));
        const repeat = !!label && label === shown;
        if (label) shown = label;
        // Hover shows the exact instant (to the millisecond) and the gap since the previous timestamped line —
        // which is what you actually want when reading a loop's output ("where did the 4 seconds go?").
        const tip = ts == null ? undefined
            : `${hhmmssms(ts)}${prevTs != null && ts !== prevTs ? ` · +${fmtDelta(ts - prevTs)} since the previous line` : ""}`;
        if (ts != null) prevTs = ts;
        // GROUP COLOURING, when the caller asked for it: the leading column (the subsystem, the lane, whatever
        // the caller groups by) is tinted from the SAME palette the resource panel draws with, so the person's
        // "Colour palette" choice (Grafana and the rest) is what a log is coloured from too. Absent `groups` it
        // draws exactly what it drew before.
        const g = groups?.[i];
        const head = g != null && headWidth ? line.slice(0, headWidth) : null;
        rows.push(
            <div class="r-ts-row" key={i}>
                <span class={`r-ts${tip ? " hoverable" : ""}`} {...(tip ? cursorTipPlain(tip) : {})}>{repeat ? "" : label}</span>
                {head == null
                    ? <span class="r-ts-line"><LinkedLine line={line} /></span>
                    : <span class="r-ts-line"><span class="r-ts-g" style={{ "--g": colorOf.get(g!) }}>{head}</span><LinkedLine line={line.slice(headWidth)} /></span>}
            </div>,
        );
    });
    // Drawn in the SAME element a plain block is: `<pre class="code"><code class="hljs">`. A code block's
    // painted surface is the highlighter's own `code.hljs` rule rather than `.code`, so a gutter in a bare
    // `div.code` took the panel's background and foreground while the same output with the gutter off took
    // the theme's — and toggling the stamps changed the colour and the weight of the text under them.
    return <pre class="code"><code class={`hljs r-timed${short ? " short" : ""}`}>{rows}</code></pre>;
}

/** Captured output with the tail the MODEL NEVER RECEIVED marked. A tool clips its model-facing result
 *  to a context budget while the UI keeps far more, so without this you would read the surplus as "what
 *  the model saw". Everything past `seen` renders dimmed under an explicit label. */
export function SeenSplit({ text, seen, live, marks, lang }: { text: string; seen?: number; live?: boolean; marks?: [number, number][];
    /** Highlight both halves as this language instead of as timestamped output (a returned JSON value). */ lang?: string }) {
    const part = (t: string, m?: [number, number][]) => lang ? <Code text={t} lang={lang} /> : <TimedOutput text={t} marks={m} />;
    if (seen == null || seen >= text.length) return part(text, marks);
    return (
        <>
            {part(text.slice(0, seen), marks)}
            {/* While the tool is still RUNNING we already know where the model's cut will fall, so mark it as it
                streams rather than springing it on you at the end — greyed, with a "?" that explains why. */}
            <div class={`r-unseen-lbl${live ? " live" : ""}`}
                {...cursorTipOn(live
                    ? "Past this point the output is beyond the model's per-call output cap — it is still being captured for you, but it will NOT be part of the result sent to the model."
                    : "The tool captured this, but it was clipped out of the result sent to the model (its output cap). The model never read it.")}>
                {live ? "beyond the model's cutoff " : "↓ captured, but NOT sent to the model"}{live ? <span class="r-unseen-q">?</span> : null}
            </div>
            <div class="r-unseen">{part(text.slice(seen), marks?.map(([o, t]) => [o - seen, t] as [number, number]))}</div>
        </>
    );
}

/** Substring scan over the cell's text — deliberately NOT a regex: this exists to eyeball a script's output,
 *  and a regex box buys escaping bugs and pathological patterns for no gain. Returns [start, end) offsets.
 *  Pure, so the matching rules (case folding, overlap, empty query) unit-test without a DOM. */
export function findMatches(text: string, query: string, caseSensitive: boolean): [number, number][] {
    if (!query) return [];
    const hay = caseSensitive ? text : text.toLowerCase();
    const needle = caseSensitive ? query : query.toLowerCase();
    const out: [number, number][] = [];
    for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) out.push([i, i + needle.length]);
    return out;
}

// Which OutputCell currently owns the find UI. The CSS Custom Highlight registry is GLOBAL (one
// `::highlight(ml-find)` rule), so exactly one cell may search at a time — opening find in another closes this.
const findOwner = signal(0);
let nextCellId = 1;

// Text that is ON SCREEN BUT NOT THE CONTENT: a line-number gutter, a tooltip's hidden prose, a margin note under
// a code line, a code block's own toolbar and find bar. Searching "3" in a numbered block matched every gutter
// digit, and a JSON tree's key descriptions matched as invisible hits the reader could never see.
const FIND_SKIP = ".lno, .tt-pop, .lnote, .code-tools, .r-find, .r-df-idx, .r-df-basis";

/** Map match offsets over a container's concatenated text back onto real DOM Ranges, so matches can be painted
 *  with the CSS Custom Highlight API — no DOM surgery, so the syntax highlighting underneath is untouched. */
function rangesFor(root: HTMLElement, query: string, caseSensitive: boolean): Range[] {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) => (n.parentElement?.closest(FIND_SKIP) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    const nodes: Text[] = [];
    let text = "";
    for (let n = walker.nextNode(); n; n = walker.nextNode()) { nodes.push(n as Text); text += (n as Text).data; }
    const ranges: Range[] = [];
    // Walk the node list once per match, tracking each node's start offset in the flattened text.
    const at = (off: number): { node: Text; offset: number } | null => {
        let base = 0;
        for (const n of nodes) {
            if (off <= base + n.data.length) return { node: n, offset: off - base };
            base += n.data.length;
        }
        return null;
    };
    for (const [s, e] of findMatches(text, query, caseSensitive)) {
        const a = at(s), b = at(e);
        if (!a || !b) continue;
        const r = document.createRange();
        try { r.setStart(a.node, a.offset); r.setEnd(b.node, b.offset); ranges.push(r); } catch { /* node went away mid-stream */ }
    }
    return ranges;
}

// Paint the matches (all + the current one) via the global highlight registry. A no-op where the API is
// missing (jsdom / older engines) — find still counts and scrolls, it just doesn't tint.
/** The nearest thing between a match and its cell that ACTUALLY scrolls sideways — or null when nothing
 *  does. The cell is the wrong element to scroll: with wrapping off, the overflow lives on `code.hljs`
 *  inside it, so adjusting the cell's own scrollLeft moves nothing at all.
 *
 *  Bounded by the cell so a match can never scroll the panel or the page out from under the reader, and
 *  `> clientWidth + 1` because sub-pixel layout makes a non-scrolling element report a scrollWidth a hair
 *  larger than its client width, which would otherwise pick a scroller that cannot scroll. */
export function scrollerX(from: Node | null, bound: HTMLElement): HTMLElement | null {
    let el: HTMLElement | null = (from && (from as Element).nodeType === 1
        ? (from as HTMLElement) : (from?.parentElement ?? null));
    while (el) {
        if (scrollsX(el)) return el;
        if (el === bound) return null;
        el = el.parentElement;
    }
    return null;
}

/** Does this element actually SCROLL sideways — as opposed to merely containing something wider than
 *  itself? Those are different questions and conflating them is a real bug: `scrollWidth > clientWidth` is
 *  true of any block whose child overflows VISIBLY, so the walk stopped at a JSON-tree row and set
 *  `scrollLeft` on something that does not scroll, while the cell that does stayed put. Nothing moved and
 *  the find looked broken in precisely the case it had just been fixed for.
 *
 *  `hidden` counts: it clips visually but still accepts a programmatic `scrollLeft`, and the output cell was
 *  exactly that until the wrap preference started reaching it. */
function scrollsX(el: HTMLElement): boolean {
    if (el.scrollWidth <= el.clientWidth + 1) return false;
    // No computed style available (jsdom) → fall back to the overflow test alone, which is what the pure
    // unit tests exercise. A missing style must not make this return "nothing scrolls" in a real browser.
    const ov = typeof getComputedStyle === "function" ? getComputedStyle(el).overflowX : "auto";
    return ov === "auto" || ov === "scroll" || ov === "hidden";
}

function paintFind(all: Range[], current: Range | null): void {
    const reg = (globalThis as any).CSS?.highlights;
    if (!reg) return;
    try {
        if (all.length) reg.set("ml-find", new (globalThis as any).Highlight(...all)); else reg.delete("ml-find");
        if (current) reg.set("ml-find-cur", new (globalThis as any).Highlight(current)); else reg.delete("ml-find-cur");
    } catch { /* registry unavailable → skip painting */ }
}
function clearFindPaint(): void {
    const reg = (globalThis as any).CSS?.highlights;
    try { reg?.delete("ml-find"); reg?.delete("ml-find-cur"); } catch { /* ignore */ }
}

/** The shared OUTPUT CELL every code-ish tool's Out renders into — python_exec and exec today, and any future
 *  tool (a `bash_exec`, say) for free: wrap your sections in it and you inherit the whole behaviour. Jupyter's
 *  output-area semantics:
 *   · capped height (Settings → Appearance) so a chatty run can't bury the transcript, then it SCROLLS;
 *   · drag the grip to resize THIS cell (bigger or smaller) without changing the global default;
 *   · TAIL-FOLLOW — while you're parked at the bottom, new streamed output scrolls into view; scroll up and
 *     it holds still so you can read, and resumes following the moment you return to the bottom.
 *  Deliberately children-based (not a section schema): each tool's sections legitimately differ (python has a
 *  DataFrame/LaTeX/image; exec has a console), while the CONTAINER behaviour is what's worth sharing. */
export function OutputCell({ children, text, corner, fill }: { children: ComponentChildren; text?: boolean; corner?: ComponentChildren; fill?: boolean }) {
    const box = useRef<HTMLDivElement>(null);
    const follow = useRef(true);                       // tail-follow armed? (parked at the bottom)
    const ownWrite = useRef<number | null>(null);      // the scrollTop a find reveal wrote; its scroll event is not the reader's
    const [dragH, setDragH] = useState<number | null>(null);   // a drag pins THIS cell; null → the configured cap
    // `fill` gives up the cap and takes the height of whatever contains it. In the LOG a cell is capped so
    // one step's output cannot swallow the transcript; in the BENCH the pane IS the cap — you dragged the
    // divider to say how much you wanted — and a short box floating in a tall empty pane reads as output
    // that got cut off. So `fill` draws no grip either: the divider is the resize, and one edge wants one.
    const cap = dragH ?? (fill ? 0 : outMaxH.value);

    const [overflows, setOverflows] = useState(false);
    // Runs after EVERY render — i.e. on each streamed delta — so the newest line stays visible while following.
    useEffect(() => {
        const el = box.current;
        if (!el) return;
        if (follow.current) el.scrollTop = el.scrollHeight;
        // Only offer the resize grip once there's something to resize — this cell wraps EVERY tool's output,
        // and a one-line result shouldn't grow a drag handle.
        const over = el.scrollHeight - el.clientHeight > 2;
        if (over !== overflows) setOverflows(over);
    });
    // Park a match about a third of the way down THIS container. scrollIntoView would also scroll the panel
    // and the page (and no-ops at `nearest` when the match is already visible), so do the arithmetic here.
    const find = useFind(box, (el, r) => {
        follow.current = false;   // the reader is navigating; don't yank them back to the tail
        const box0 = el.getBoundingClientRect(), hit = r.getBoundingClientRect();
        const before = el.scrollTop;
        el.scrollTop += (hit.top - box0.top) - el.clientHeight / 3;
        ownWrite.current = el.scrollTop !== before ? el.scrollTop : ownWrite.current;   // no move → no event to ignore
        revealSideways(el, r, hit);
    });
    const onScroll = (): void => {
        const el = box.current;
        if (!el) return;
        const j = judgeScroll(el, ownWrite.current, follow.current);
        follow.current = j.follow; ownWrite.current = j.ownWrite;
    };
    const onGrab = (e: any): void => {
        const startY = e.clientY, start = box.current?.getBoundingClientRect().height ?? cap;
        followDrag(e, (ev) => setDragH(Math.max(60, Math.round(start + (ev.clientY - startY)))));
    };
    return (
        <div class={`r-outcell${fill ? " fill" : ""}`}>
            {/* Ctrl/Cmd+F opens an in-cell find (the cell is focusable so the shortcut is scoped to it, not the page). */}
            {find.bar}
            {/* `text` marks a cell whose content is PLAIN OUTPUT — a console stream, a traceback — as opposed
                to a rendered structure (a table, a JSON tree). Only those honour the wrap preference, because
                only those have lines to leave unbroken; forcing `white-space: pre` on a table would be about
                a different thing entirely. */}
            {/* A CORNER CONTROL belongs to the CELL, not to its content — the copy button used to live inside
                the scrolling element, so it slid away with the text and, on a wide line, off the edge
                entirely. The find bar was already positioned out here for the same reason; anything you
                reach for WHILE reading has to stay where you last saw it. */}
            {corner ? <span class="r-outcorner">{corner}</span> : null}
            <div class={`r-outscroll${text ? " r-outtext" : ""}`} ref={box} tabIndex={0} onKeyDown={find.onKey} onScroll={onScroll}
                style={cap > 0 ? { maxHeight: `${cap}px` } : undefined}>{children}</div>
            {/* NOT in `fill`: there the pane is the cap and the bench's divider already resizes it, so a grip here
                is a second resize gesture for the same edge — and dragging it would re-cap a cell whose whole point
                is to have no cap of its own. */}
            {!fill && (overflows || dragH != null) ? <div class="r-outgrip" role="separator" aria-label="Drag to resize this output" {...cursorTipOn("Drag to resize this output")} onPointerDown={onGrab} /> : null}
        </div>
    );
}

/** Scroll a match into view SIDEWAYS, and only as far as needed. Not on the container: with wrapping off a long line
 *  scrolls horizontally, but the scroller is `code.hljs` inside it (the highlight theme puts overflow-x there) — so a
 *  match to the right of the fold was painted and counted while the view never moved. Parking it at a fraction of the
 *  width the way the vertical does would yank an already-visible match sideways on every ↑/↓, which no editor does. */
function revealSideways(bound: HTMLElement, r: Range, hit: DOMRect): void {
    const sx = scrollerX(r.startContainer, bound);
    if (!sx) return;
    const b = sx.getBoundingClientRect();
    const pad = Math.min(40, sx.clientWidth / 4);
    const left = hit.left - b.left, right = hit.right - b.left;
    if (left < pad) sx.scrollLeft += left - pad;
    else if (right > sx.clientWidth - pad) sx.scrollLeft += right - (sx.clientWidth - pad);
}

/** The nearest ancestor that actually SCROLLS vertically, else the document's scroller. A code block does not scroll
 *  on its own (it grows to its content), so a match below the fold is brought up by whatever holds the block. */
function scrollerY(from: HTMLElement): HTMLElement | null {
    for (let el = from.parentElement; el; el = el.parentElement) {
        if (el.scrollHeight <= el.clientHeight + 1) continue;
        const ov = typeof getComputedStyle === "function" ? getComputedStyle(el).overflowY : "auto";
        if (ov === "auto" || ov === "scroll") return el;
    }
    return (document.scrollingElement as HTMLElement | null) ?? null;
}

/** Find wired for a rendered CODE BLOCK (a python In, an exec's code): searches only the source itself (`pre.code`,
 *  not the retry diff above it), and reveals a match by scrolling whatever contains the block, but only when the
 *  match is out of view, so ↑/↓ through matches already on screen never moves the panel. */
function useCodeFind(block: { current: HTMLElement | null }): ReturnType<typeof useFind> {
    return useFind(block, (el, r) => {
        const hit = r.getBoundingClientRect();
        const sy = scrollerY(el);
        if (sy) {
            const top = sy === document.scrollingElement ? 0 : sy.getBoundingClientRect().top;
            const h = sy === document.scrollingElement ? window.innerHeight : sy.clientHeight;
            // 40px of headroom: the find bar sticks to the top of the view and would sit over a match parked there.
            if (hit.top < top + 40 || hit.bottom > top + h - 8) sy.scrollTop += (hit.top - top) - h / 3;
        }
        revealSideways(el, r, hit);
    }, ":scope > pre.code");
}

/**
 * IN-PLACE FIND (Ctrl/Cmd+F) over a container's text: the query box, match case, the n-of-m count and ↑/↓, with
 * every match painted through the CSS Custom Highlight API (no DOM surgery, so syntax highlighting underneath is
 * untouched). Extracted from the output cell so a rendered CODE BLOCK searches the same way — one bar, one set of
 * keys, one owner at a time (the highlight registry is global, so opening find in one place closes it in another).
 *
 * Wire it with `onKey` on the focusable element that owns the shortcut and render `bar` inside a positioned
 * ancestor. `reveal` brings the current match into view: a scrolling cell parks it in its own box, a code block that
 * does not scroll vertically lets its nearest scrolling ancestor do it. `within` narrows the SEARCHED text to a
 * descendant of `box` (a selector), for a container whose other children are not the thing being read.
 */
export function useFind(box: { current: HTMLElement | null }, reveal: (el: HTMLElement, r: Range) => void, within?: string): { findOpen: boolean; onKey: (e: any) => void; bar: preact.JSX.Element | null } {
    const id = useMemo(() => nextCellId++, []);
    const findOpen = findOwner.value === id;
    const [q, setQ] = useState("");
    const [cs, setCs] = useState(false);               // case-sensitive toggle (the "Aa" button)
    const [idx, setIdx] = useState(0);                 // which match is current
    const [count, setCount] = useState(0);
    const input = useRef<HTMLInputElement>(null);
    const searchRoot = (el: HTMLElement): HTMLElement => (within ? el.querySelector<HTMLElement>(within) : null) ?? el;
    // Re-run the search whenever the query/case changes — and on every render, so a STREAMING cell keeps its
    // match count honest as new output lands. A LAYOUT effect, so the count lands in the same commit as the
    // query: as a plain effect it ran a frame later, and in between the bar showed the query beside the OLD
    // count — "No results" for a query with matches, or the previous query's total.
    useLayoutEffect(() => {
        if (!findOpen || !box.current) return;
        try {
            const rs = rangesFor(searchRoot(box.current), q, cs);
            setCount(rs.length);
            paintFind(rs, rs.length ? rs[Math.min(idx, rs.length - 1)] : null);
        } catch (e) { console.error("ml find:", e); setCount(0); }
    });
    useEffect(() => {
        const el = box.current;
        if (!findOpen || !q || !el) return;
        const rs = rangesFor(searchRoot(el), q, cs);
        const r = rs[Math.min(idx, Math.max(rs.length - 1, 0))];
        // Purely an affordance: where there's no layout to measure (jsdom) or the range went stale mid-stream,
        // skip it. Never let it throw — the match is still painted and counted.
        if (!r || typeof (r as { getBoundingClientRect?: unknown }).getBoundingClientRect !== "function") return;
        try { reveal(el, r); } catch { /* detached range → nothing to scroll to */ }
    }, [q, cs, idx, findOpen]);
    useEffect(() => () => { if (findOwner.value === id) { findOwner.value = 0; clearFindPaint(); } }, []);   // unmount → drop the paint

    const jump = (delta: number): void => {
        if (!count) return;
        setIdx((idx + delta + count) % count);   // the reveal effect scrolls to whatever becomes current
    };
    const closeFind = (): void => { findOwner.value = 0; clearFindPaint(); setQ(""); setCount(0); setIdx(0); };
    const onKey = (e: any): void => {
        if ((e.ctrlKey || e.metaKey) && (e.key === "f" || e.key === "F")) {
            e.preventDefault(); e.stopPropagation();
            findOwner.value = id;
            // preventScroll: focusing normally makes the browser reveal the target by scrolling its
            // ANCESTORS — which yanks the panel around and then fights the tail-follow effect (the
            // "Ctrl+F randomly scrolls up and down" jitter). Opening find must never move the view.
            setTimeout(() => input.current?.focus({ preventScroll: true }), 0);
        } else if (e.key === "Escape" && findOpen) { e.preventDefault(); closeFind(); }
    };
    const onFindKey = (e: any): void => {
        if (e.key === "Enter") { e.preventDefault(); jump(e.shiftKey ? -1 : 1); }
        else if (e.key === "Escape") { e.preventDefault(); closeFind(); box.current?.focus({ preventScroll: true }); }
    };
    const bar = findOpen ? (
        <div class="r-find" role="search">
            <input ref={input} class="r-find-q" value={q} placeholder="Find" spellcheck={false}
                onInput={(e: any) => { setIdx(0); setQ(e.target.value); }} onKeyDown={onFindKey} />
            <button class={`r-find-case${cs ? " on" : ""}`} aria-label="Match case" {...cursorTipOn("Match case")} aria-pressed={cs}
                onClick={() => { setIdx(0); setCs(v => !v); }}>Aa</button>
            <span class="r-find-n">{q ? (count ? `${Math.min(idx, Math.max(count - 1, 0)) + 1} of ${count}` : "No results") : ""}</span>
            <button class="r-find-nav" aria-label="Previous match" {...cursorTipOn("Previous match")} onClick={() => jump(-1)} disabled={!count}>↑</button>
            <button class="r-find-nav" aria-label="Next match" {...cursorTipOn("Next match")} onClick={() => jump(1)} disabled={!count}>↓</button>
            <button class="r-find-x" aria-label="Close find" {...cursorTipOn("Close (Esc)")} onClick={closeFind}>✕</button>
        </div>
    ) : null;
    return { findOpen, onKey, bar };
}

/** A python traceback, with its user frames turned into links.
 *
 *  A traceback's whole content is a line number, so it is the one thing that must survive the rendered view
 *  reflowing the code. Each `File "<python_exec>", line N` is mapped through the formatter's line map and
 *  becomes a click target: it scrolls to the In block and pulses that line, the same green flash a cited
 *  step gets, because it is the same gesture — "show me the thing this is about".
 *
 *  The DEEPEST user frame is where the failure actually happened, so it is marked; the frames above it are
 *  the call path. Frames in `<exec>` are the prelude's own call site and are about nothing the user wrote —
 *  they are dimmed rather than dropped, because the RAW view must stay recoverable and quietly deleting a
 *  line of what the model received is exactly what the raw-view rule forbids.
 *
 *  The text itself is never rewritten. This is a rendering of it. */
/** The In block's line map — original line → the line the READER sees, after the reflow that block draws.
 *  ONE implementation, because there are now three consumers (the mark on the code, the number a JS failure
 *  reports, and every frame of a python traceback) and three copies of this arithmetic would be three
 *  chances to disagree about which line a failure was on. Null when nothing moved, which is also the answer
 *  for a descriptor that is not code. */
export function inLineMap(d: RenderDescriptor | undefined): number[] | null {
    if (!d) return null;
    if (d.type === "python-in") { const f = pyFormat(d.code); return f.changed ? f.map : null; }
    if (d.type === "code") {
        const shown = displaySource(d.text, d.lang, d.format, d.marks);
        return shown === d.text ? null : lineMapBetween(d.text, shown);
    }
    return null;
}
/** The row a source line is drawn on. Identity when nothing moved — never null, because "we could not map
 *  it" and "it did not move" produce the same right answer here. */
export const shownLine = (map: number[] | null | undefined, line: number): number => map?.[line] ?? line;

/** Show the line a failure NAMES, in the code block above it — the same gesture (and the same pulse) a
 *  citation makes, because it is the same intent: show me the thing this is about. Lifted out of the python
 *  traceback so a JS failure, which reports exactly one line and has no traceback to render, lands
 *  identically instead of growing a second near-copy of this. */
/** What a jump did: landed on the line, found nothing to land on, or found the line CHANGED since the code ran
 *  (the bench's editor, where you keep typing after a run). */
export type JumpResult = "shown" | "missing" | "changed";
/** The event a traceback in the BENCH sends, since the code it names is in an editor this renderer does not
 *  own (and cannot import — vram.tsx imports this file). Dispatched synchronously, so the bench's handler
 *  writes `result` before `dispatchEvent` returns. */
export const BENCH_JUMP_EVENT = "ml-bench-jumpline";
export interface BenchJumpDetail { line: number; fail: boolean; result: JumpResult }

const jumpToLine = (line: number, isFail: boolean, from: Element): JumpResult => {
    // IN THE BENCH the code is a live editor, not a rendered block: hand the jump to it. The line a traceback
    // names is in the code that RAN, and only the bench knows how that maps onto what is in the editor now.
    const bench = from.closest(".bench");
    if (bench) {
        const detail: BenchJumpDetail = { line, fail: isFail, result: "missing" };
        bench.dispatchEvent(new CustomEvent(BENCH_JUMP_EVENT, { detail }));
        return detail.result;
    }
    // The map lives on the In block, published by the renderer that reflowed the code — so a line number
    // written against the ORIGINAL source lands on the line that is actually on screen.
    // Scoped from the CLICKED BUTTON, not from a ref on the block: the ref is null at click time here
    // and a null scope silently falls back to the document, which is the bug being fixed wearing a
    // disguise. The event's own target cannot be null — it is what was clicked.
    const scope: Element | Document = from.closest(".astep") ?? from.closest(".bench-out") ?? document;
    const holder = scope.querySelector("[data-py-map], [data-cite='in']");
    const raw = holder?.getAttribute("data-py-map");
    let shown = line;
    if (raw) { try { const m = JSON.parse(raw) as number[]; if (m[line]) shown = m[line]; } catch { /* unmapped */ } }
    const el = holder?.querySelector(`.cline[data-line="${shown}"]`);
    if (!el) return "missing";
    // MARK FIRST, then scroll. The mark is the answer; the scroll is a convenience — and doing it the
    // other way round means any environment where `scrollIntoView` is missing (jsdom, and anything
    // embedding this in a stripped DOM) loses the answer to a failed nicety.
    // RED for the line that failed, green for the rest of the call path. Green means "here is the thing
    // you asked for"; on the failing line it would be the one colour the line is not, flashing over the
    // red mark already there and saying the opposite of it.
    const cls = isFail ? "cline-pulse-fail" : "cline-pulse";
    el.classList.add(cls);
    setTimeout(() => el.classList.remove(cls), 1400);
    try { el.scrollIntoView({ block: "center", behavior: "smooth" }); } catch { /* not every DOM has it */ }
    return "shown";
};

function Traceback({ text, map }: { text: string; map?: number[] | null }) {
    // SCOPED TO ITS OWN STEP, found by walking up from this element. A document-wide lookup finds the FIRST
    // In block on the page, so with two failing steps open both tracebacks jumped into the first one's code —
    // confidently, and at a line number that meant nothing there. Walking up needs no prop threaded through
    // two renderers that otherwise know nothing about each other.
    const rows = text.split("\n");
    // Which rows name a user line, so the last of them can be called out as the failure.
    const userRows = rows.map((r, i) => (/File "<python_exec>", line (\d+)/.test(r) ? i : -1)).filter((i) => i >= 0);
    const deepest = userRows.length ? userRows[userRows.length - 1] : -1;
    // The frame whose line is no longer in the editor, said beside it (the bench only — a step's code never
    // changes). Silence there would read as the link being broken.
    const [changed, setChanged] = useState<number | null>(null);
    const jump = (line: number, fail: boolean, from: Element, row: number) => setChanged(jumpToLine(line, fail, from) === "changed" ? row : null);
    return (
        <pre class="code tb"><code class="hljs">{rows.map((r, i) => {
            // `_user` is the name of the wrapper the sandbox indents the code into — an implementation
            // detail, and one that makes a perfectly correct frame read as nonsense ("line 5, in _user"
            // looks like it is pointing at something internal, so the reader distrusts the number too).
            // Renamed HERE and not in the traceback text: the raw view and the model's copy stay verbatim.
            const r0 = r.replace(/, in _user$/, ", at the top level of your code");
            // Split so the CONTROL is the whole frame reference — `File "<python_exec>", line 9` — and not
            // the bare number. Two characters is a poor hit target, and the reference is the semantic unit:
            // what you are clicking is the FRAME, so that is what should look clickable.
            const m = /^(\s*)(File "<python_exec>", line )(\d+)(.*)$/.exec(r0);
            if (!m) return <span class={`tbline${/File "<exec>"/.test(r) ? " dim" : ""}`} key={i}>{r0}{"\n"}</span>;
            const line = Number(m[3]);
            // As DRAWN, for the same reason ExecError does it: the block above is reflowed, so the
            // traceback's own number names a row that is not the one it means. The raw view keeps the
            // traceback verbatim — this is a rendering of it, and remapping the number is the whole
            // difference between a rendering that helps and one that misdirects.
            const at = shownLine(map, line);
            return (
                <span class={`tbline${i === deepest ? " tb-fail" : ""}`} key={i}>
                    {m[1]}
                    {/* The panel's own tooltip, not the native one: `title` waits about a second before it
                        appears, which on something you are hovering to decide whether to click is long
                        enough to have moved on. */}
                    <span class="tt tb-line-wrap">
                        <button class="tb-line" onClick={(e: MouseEvent) => jump(line, i === deepest, e.currentTarget as Element, i)}>{m[2]}{at}</button>
                        <span class="tt-pop wrap" role="tooltip">{(i === deepest
                            ? `Line ${at} — where it failed. Click to show it in the code above.`
                            : `Line ${at}. Click to show it in the code above.`)
                            + (at !== line ? ` The model wrote it as line ${line}; the code is reflowed for reading here.` : "")}</span>
                    </span>
                    {m[4]}
                    {changed === i ? <span class="tb-changed" role="status"> — that line has changed since this ran</span> : null}
                    {"\n"}
                </span>
            );
        })}</code></pre>
    );
}

/** HOW LONG IT RAN, under the output. A script's elapsed time is the one thing about it you cannot read off
 *  the transcript — the timestamps either side include the model's own turn — and while it is still going it
 *  is the difference between "slow" and "stuck".
 *
 *  Live, it ticks; finished, it is what the loop measured (`toolMs`, the tool's own wall clock, which is not
 *  the step's: a human at an approval gate is the step's time and none of the machine's work). */
/** A COLLAPSED step's live elapsed time. "running…" says a thing is alive; it does not say whether it has
 *  been alive for two seconds or two minutes, which is the difference between waiting and going to look.
 *  Silent under half a second, so an ordinary fast tool does not flash a number on its way past. */
export function RunningFor({ since }: { since?: number }) {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (since == null) return;
        // A tenth of a second, like the Out footer: visibly moving, and cleared on unmount or the interval
        // keeps a jsdom window alive and the test runner never exits.
        const id = setInterval(() => setNow(Date.now()), 100);
        return () => clearInterval(id);
    }, [since]);
    const ms = since == null ? 0 : Math.max(0, now - since);
    if (ms < 500) return null;
    return <span class="astep-elapsed"> ({fmtDur(ms)})</span>;
}

/** HOW LONG A SCRIPT RAN, under its output — ticking while it is in flight, settled once it lands. A
 *  first `python_exec` splits its COLD START from the script, because one figure would charge the code
 *  for the seconds spent fetching a runtime. */
export function RanFor({ live, ms, since, remote }: { live?: boolean; ms?: number; since?: number; remote?: { durationMs: number; bootMs?: number } | null }) {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (!live || since == null) return;
        // A tenth of a second: fast enough that the number is visibly moving (which is the point — it says
        // the thing is alive), slow enough to cost nothing. Cleared on unmount, or the interval keeps a
        // jsdom window alive and the test runner never exits.
        const id = setInterval(() => setNow(Date.now()), 100);
        return () => clearInterval(id);
    }, [live, since]);
    if (live && since != null) return <div class="r-ranfor live">running… {fmtDur(Math.max(0, now - since))}</div>;
    if (ms == null) return null;
    // A COLD START is not the script. The first python_exec of a session spends seconds fetching Pyodide and
    // its wheels before a line of the code runs, and a single figure charges the script for time it never
    // spent — the same confusion a model's `load_duration` exists to settle. Shown only when this call is
    // the one that paid for it: every later run is warm and has nothing to explain.
    const boot = remote?.bootMs;
    if (boot != null) return (
        <div class="r-ranfor" {...cursorTipPlain(`${fmtDur(boot)} starting the Python sandbox (downloading the runtime and its packages — once per session), then ${fmtDur(remote!.durationMs)} actually running your code. This call paid for the cold start; later ones will not.`)}>
            ran in {fmtDur(ms)} — <b class="r-ranfor-part">{fmtDur(boot)}</b> cold start,{" "}
            <b class="r-ranfor-part">{fmtDur(remote!.durationMs)}</b> script
        </div>
    );
    return <div class="r-ranfor">ran in {fmtDur(ms)}</div>;
}

// A collapsible section of the python-out block (stdout / value / error / token). Same disclosure
// pattern as the In:/Out: blocks — open by default, its label is the summary. A big stdout can be
// folded away to get to the value.
/** Should this section start folded? Focus mode reads the run as a conversation, so a SETTLED python step's
 *  inputs and its captured output fold — but the reader must still be able to open one, which rules out the
 *  CSS hide the rest of focus mode uses. So it seeds the `details`' own state.
 *
 *  Re-seeded when the MODE changes and not on every render: binding `open` straight to the signal would slam
 *  a section you had just opened shut on the panel's next poll, and never re-seeding would leave the fold not
 *  applying until the step was re-mounted. */
function useFocusFold(fold: boolean | undefined): [boolean, (v: boolean) => void, boolean] {
    const focus = focusMode.value;
    const [open, setOpen] = useState(!(fold && focus));
    // Whether the READER has opened or closed it since the fold was seeded: the "folded in focus mode" note explains a
    // section that closed itself, and means nothing on one you closed with your own hand.
    const [touched, setTouched] = useState(false);
    const seeded = useRef(focus);
    if (seeded.current !== focus) { seeded.current = focus; if (fold) { setOpen(!focus); setTouched(false); } }
    // A `toggle` also fires for the seed's own change, which arrives already equal to the state: only a difference is a hand.
    return [open, (v) => { if (v !== open) setTouched(true); setOpen(v); }, touched];
}

function PyOutSection({ label, cls, children, cite, open = true, foldInFocus, actions }: { label: string; cls: string; children: ComponentChildren; cite?: "in" | "out"; open?: boolean; foldInFocus?: boolean;
    /** Controls on the section's own header line, at its right edge (a copy button). */ actions?: ComponentChildren }) {
    // `foldInFocus` is a CLASS, not a different `open`: focus mode is a CSS-only hide everywhere else (see
    // the FOCUS MODE block), so the section keeps one real open/closed state and turning the mode off
    // restores exactly what you left. A `details` whose openness depended on the mode would forget it.
    const [shown, setShown, touched] = useFocusFold(foldInFocus);
    const isOpen = foldInFocus ? shown : open;
    return <details class={`r-py-sec ${cls}${foldInFocus ? " focus-fold" : ""}${touched ? " touched" : ""}`} open={isOpen}
        onToggle={(e: any) => foldInFocus && setShown(!!e.currentTarget.open)}
        {...(cite ? { "data-cite": cite } : {})}><summary class="r-py-lbl">{label}</summary>
        {/* OUTSIDE the <summary>, placed onto its line by CSS: inside it, the control's tooltip text became part of the
            header's text (a screen reader announced "console copy the whole console output…") and a click on it
            folded the section. Out here it is part of the open section, so it shows while there is output to copy. */}
        {actions ? <span class="r-py-actions">{actions}</span> : null}{children}</details>;
}
/** WHICH SECTIONS a python result actually has, in the order the log stacks them, with the labels the log
 *  uses. Single-sourced because two surfaces compose them differently — the LOG stacks them as disclosures
 *  (you read a step top to bottom) and the BENCH puts them behind tabs (you are iterating, and want one at a
 *  time) — and a section that existed in one and not the other, or was called something else, would be a
 *  reader wondering which surface is lying. The exclusivity rules are the interesting part: a returned
 *  DataFrame supersedes the raw value, and an error supersedes any of them. */
export type PyOutSectionId = "stdout" | "error" | "df" | "latex" | "value" | "image" | "token";
/** Which sections a python result HAS, in the log's order and with the log's labels — shared by the step's
 *  stacked disclosures and the bench's tab strip so neither can name or omit a section the other shows. */
export function pyOutSections(d: Extract<RenderDescriptor, { type: "python-out" }>): { id: PyOutSectionId; label: string }[] {
    const out: { id: PyOutSectionId; label: string }[] = [];
    if (d.stdout) out.push({ id: "stdout", label: "stdout" });
    if (d.error) out.push({ id: "error", label: "error" });
    if (d.image) out.push({ id: "image", label: "image" });
    if (d.token) out.push({ id: "token", label: "token" });
    if (d.df && !d.error) out.push({ id: "df", label: "value (DataFrame)" });
    else if (d.value != null && !d.image && !d.token && !d.error)
        out.push(d.latex ? { id: "latex", label: "value (LaTeX)" } : { id: "value", label: "value" });
    return out;
}

/** ONE section's BODY, with no disclosure or tab around it — the half both surfaces share. Keeping the
 *  bodies here is what stops the bench growing a second, subtly different renderer for the same data. */
function PyOutBody({ id, d, marks, lineMap, fill }: { id: PyOutSectionId; d: Extract<RenderDescriptor, { type: "python-out" }>; marks?: [number, number][]; lineMap?: number[] | null; fill?: boolean }) {
    switch (id) {
        case "stdout": return <OutputCell text fill={fill}><SeenSplit text={d.stdout!} seen={d.seen} marks={alignedMarks(marks, d.stdout!)} /></OutputCell>;
        case "error": return <OutputCell fill={fill}><Traceback text={d.error!} map={lineMap} /></OutputCell>;
        case "image": return <div class="r-image"><ClickableImg src={d.image!} alt="output image" /><div class="r-image-label">returned image</div></div>;
        case "token": return <code class="r-hoverable" onPointerEnter={() => highlightToken(d.token!)} onPointerLeave={clearHighlight}>{d.token}</code>;
        case "df": return <PyDfTable columns={d.df!.columns} rows={d.df!.rows} rowCount={d.df!.rowCount} value={d.df!.value} noCollapse={fill} />;
        // A sympy return auto-flagged `latex` → typeset the value (display mode), not a raw code block.
        case "latex": return <div class="md" dangerouslySetInnerHTML={{ __html: markdown(`\\[${d.value}\\]`, { math: true }) }} />;
        // In a cell like the output above it: a returned value can be as long as anything printed on the way
        // there, and it is the half you most often want to search — so it is capped, scrollable and
        // Ctrl+F-able by being wrapped, rather than by each section inventing its own.
        case "value": return <ValueOut text={String(d.value)} fill={fill} seen={d.valueSeen} treeFirst={focusMode.value} />;
    }
}

// `python_exec`'s Out slot: captured stdout, then one of a returned image / a minted
// @pt·@box token / the raw value / a Python traceback.
function PythonOutRender({ d, marks, live, ranMs, ranSince, lineMap, remoteMs }: { d: Extract<RenderDescriptor, { type: "python-out" }>; marks?: [number, number][]; live?: boolean; ranMs?: number; ranSince?: number; lineMap?: number[] | null; remoteMs?: { durationMs: number; bootMs?: number } | null }) {
    const sections = pyOutSections(d);
    return (
        <div class="r-python r-py-out">
            {/* Only the captured OUTPUT scrolls (and hosts the find bar) — the returned value/table/image sit
                below it, always visible, like a notebook cell's result. */}
            {/* FOCUS MODE folds stdout — but only once the step has SETTLED. While it is still streaming the
                output is the thing proving the run is alive, which is exactly what a reading mode should not
                hide; `live` is what tells the two apart. Outside focus mode nothing folds: there you are
                reading the console on purpose. */}
            {/* The stdout section is NOT always there — it renders only when something was printed — so the
                elapsed footer goes INSIDE it when it exists and after the last section when it does not.
                Never both, and never an empty section conjured up to hold it: a container that exists only
                to carry a footer is chrome pretending to be output. */}
            {/* Which sections exist is `pyOutSections`, shared with the bench so the two surfaces cannot
                disagree about what a result HAS; the composition around them is each surface's own. Only
                the IMAGE is bare here — it is a picture, and a disclosure around a picture is a lid. */}
            {d.stdout ? <PyOutSection label="stdout" cls="r-py-stdout" foldInFocus={!live}>
                <PyOutBody id="stdout" d={d} marks={marks} />
                <RanFor live={live} ms={ranMs} since={ranSince} remote={remoteMs} />
            </PyOutSection> : null}
            {d.image ? <PyOutBody id="image" d={d} /> : null}
            {d.token ? <PyOutSection label="token" cls="r-py-token"><PyOutBody id="token" d={d} /></PyOutSection> : null}
            {sections.filter((x) => x.id !== "stdout" && x.id !== "image" && x.id !== "token").map((x) => (
                <PyOutSection key={x.id} label={x.label} cls={x.id === "error" ? "r-py-err" : "r-py-val"} cite="out">
                    <PyOutBody id={x.id} d={d} lineMap={lineMap} />
                </PyOutSection>
            ))}
            {/* No console to hang it off — so it goes after the last section instead. */}
            {!d.stdout ? <RanFor live={live} ms={ranMs} since={ranSince} remote={remoteMs} /> : null}
        </div>
    );
}

/** THE BENCH'S OUTPUT PANE — the same section renderers a step's Out uses, composed for a workbench instead
 *  of a log.
 *
 *  The two surfaces are opposite reading modes, which is why the composition differs while the renderers do
 *  not. A step is a row in a SCROLLING transcript: you read it top to bottom, so stacked disclosures are
 *  right and a folded stdout is a kindness. The bench is a LOOP — edit, run, look, edit — in a pane whose
 *  height you already had to fight the editor for, so stacking meant the output you ran the script to see
 *  arrived collapsed behind two clicks, every single run.
 *
 *  THE STRIP IS AT THE TOP of the pane, under the divider, rather than along the bottom edge: the divider and
 *  the label of the pane it resizes then stay together, and the strip does not drift away from its content as
 *  the pane grows. (DevTools' drawer and VSCode's panel both do this; PyCharm's bottom tabs work because they
 *  belong to the tool WINDOW rather than to one pane.)
 *
 *  NOTHING IS HIDDEN SILENTLY, which is the one thing tabs are worse at than disclosures: a disclosure at
 *  least advertises that something exists. So every section a result has gets a tab, an ERROR is marked and
 *  steals the selection, a chosen tab survives the next run when it still exists (or the loop would reset
 *  your view on every run), and a script that produced nothing SAYS so rather than showing an empty pane. */
export function PyBenchOut({ d, running, marks }: { d: Extract<RenderDescriptor, { type: "python-out" }> | null; running?: boolean; marks?: [number, number][] }) {
    const sections = d ? pyOutSections(d) : [];
    // ONLY A CLICK PINS A TAB. The distinction is load-bearing rather than fussy: while a script is running,
    // the only section that exists is the stdout streaming in, so an auto-selection would "stick" to stdout
    // and the value you ran the script for would then land behind a tab you never chose. What survives the
    // next run is the tab YOU picked.
    const [pinned, setPinned] = useState<PyOutSectionId | null>(null);
    useEffect(() => {
        // Nothing to pick from — and the pin is LEFT ALONE rather than cleared. Every run clears the result
        // first, so this fires between runs; clearing here wiped your choice in that gap and the next result
        // re-picked the default, which looked exactly like the pin not working at all.
        if (!sections.length) return;
        // A NEW FAILURE takes the selection — you were on the value because that is what you are iterating
        // on, and the moment it breaks that is no longer the question. It pins, so clicking away to read what
        // was printed first holds.
        if (sections.some((x) => x.id === "error")) { setPinned("error"); return; }
        setPinned((p) => (p && sections.some((x) => x.id === p) ? p : null));
    }, [d]);
    // With nothing pinned: the LAST section, which is the returned value — stdout comes first, and what you
    // ran the script for is the answer, not the printing on the way to it.
    const active = sections.find((x) => x.id === pinned) ?? sections[sections.length - 1];
    // OFFERED ONLY WHEN THERE ARE TIMES TO HIDE. With Settings → Appearance off, or a run that printed
    // nothing, the gutter is not drawn, and a toggle that visibly changes nothing reads as a broken one.
    const hasTimes = showOutTimes.value && !!marks?.length;
    const times = benchTimes.value;
    return (
        <div class="bench-outpane">
            {/* ALWAYS the strip, even for one section — and even while the script is still running, when the
                only section is the stdout streaming in. Drawing it only at two-or-more meant the pane
                RESHAPED at the moment the result landed: a bare label became a tab row, everything under it
                moved, and the surface you had been watching for the last ten seconds turned into a different
                one. The header of a pane should not depend on what happens to be in it. */}
            <div class="bench-tabs" role="tablist">
                {sections.map((x) => (
                    <button key={x.id} role="tab" aria-selected={x.id === active?.id}
                        class={`bench-tab${x.id === active?.id ? " on" : ""}${x.id === "error" ? " err" : ""}`}
                        onClick={() => setPinned(x.id)}>{x.label}</button>
                ))}
                {/* While it runs and nothing has printed yet there is no section to name — but the strip
                    still has to be the same height, or it appears from nowhere with the first line. */}
                {!sections.length ? <span class="bench-tab dim" aria-hidden="true">output</span> : null}
                {/* The produced-at gutter, switched off HERE rather than in Settings: it is usually worth having
                    and occasionally just noise, and the moment you want it gone you are looking at this pane.
                    Its eye is crossed out when off, which says the state without striking through the label. */}
                {hasTimes ? (
                    <button class="tt bench-times" aria-pressed={times}
                        aria-label={times ? "Hide the time each line was printed" : "Show the time each line was printed"}
                        onClick={() => { benchTimes.value = !times; lsSet("ml_bench_times", benchTimes.value ? "on" : "off"); }}>
                        <span class="bench-times-icon" aria-hidden="true">{times ? <IconEye /> : <IconEyeOff />}</span>
                        timestamps
                        <span class="tt-pop wrap left" role="tooltip"><TipText md={times
                            ? "The time each line was **printed**, stamped by the sandbox as it ran. Click to hide it when it is noise — remembered for the bench."
                            : "Timestamps are **hidden** in the bench. Click to show when each line was printed. Settings → Appearance turns them off everywhere."} /></span>
                    </button>
                ) : null}
            </div>
            <div class="bench-outbody">
                {/* The states that are not a section, each said out loud — an empty pane is
                    indistinguishable from a bench that did not run. There is no "nothing yet" case: until
                    the first run this whole pane is absent and the editor has the bench to itself. */}
                {running && !d ? <span class="dim">running…</span>
                    : !d ? null
                        : !active ? <span class="dim">(ran — no output, no return)</span>
                            : <>
                                <PyOutBody id={active.id} d={d} marks={times ? marks : undefined} fill />
                            </>}
            </div>
            {/* NO TIMING ROW AT ALL. A settled "ran in 3.0s" is a number nobody came to the bench to read, and
                it left the finished pane looking different from the one you had been watching; keeping only
                the live clock was worse, because then the pane gained and lost a row on every run. Liveness
                is already said where you are looking when you start a run — the ▶ in the header becomes a
                spinner. (The log still reports the duration for a `python_exec` step, cold start broken out,
                which is where that question actually gets asked.) */}
        </div>
    );
}

// `exec`'s Out slot — the JS twin of PythonOutRender, so a JS run reads like the same notebook cell:
// captured console output, then the returned value (or the thrown error). Reuses PyOutSection so both
// tools share one look; "console" (not "stdout") because that's what the JS side actually captured.
/** A `code` In block — `exec`'s beautified JS, and anything else that renders as source. It publishes the
 *  same `data-cite` anchor and `data-py-map` the Python one does, so a stack trace beside it maps and jumps
 *  identically: the mapping is a property of SHOWING REFORMATTED CODE, not of the language. */
/** A CODE BLOCK WITH ITS AFFORDANCES — the highlighted source plus `CodeTools` (explain / bench / copy), the
 *  retry diff when the call revises another, and a failing line marked and mapped through the reflow.
 *
 *  Exported so the ANSWER's embedded citations draw code the same way a step does: `![the code](@tool:…:in)`
 *  used to render a bare `Code`, so the same block was explainable in one surface and inert in the other,
 *  purely because of where it was cited. Pass `ctx` to get the tools; without it this is just the block.
 *
 *  A descriptor with several `rules` (a policy proposal) draws one section per rule instead.
 *  @gallery links in code {"d":{"type":"code","lang":"javascript","text":"// docs: https://example.com/docs/api\nconst base = \"https://example.com/v1/items?page=2\";\n// look-alike stays text: https://good.com@evil.com/login\n// not a link: javascript:alert(1)\nreturn fetch(base);"}}
 *  @gallery revising call {"d":{"type":"code","lang":"javascript","text":"const n = 1 + 1;\nreturn n;","revision":{"ref":"9d3822f","tool":"exec","seq":1,"label":"the timeline survey","before":"const n = 1;\nreturn n;","claim":"Counts both lists."}},"ctx":{"hash":"g1","seq":2}}
 *  @gallery {"d":{"type":"code","lang":"javascript","text":"// Rule 1 of 2: allow\nreturn true;\n\n// Rule 2 of 2: deny\nreturn false;","note":"Rule 1 of 2. Covers 3 of 3 fetches.\n\nRule 2 of 2. Covers none.","rules":[{"effect":"allow","source":"return c.host === \"a.example\";","note":"Covers 3 of 3 fetches."},{"effect":"deny","source":"return c.url.includes(\"/admin/\");","note":"Covers none."}]}} */
export function CodeRender({ d, failLine, ctx, failed }: { d: Extract<RenderDescriptor, { type: "code" }>; failLine?: number | null; ctx?: CodeCtx; failed?: boolean }) {
    const rv = rev.value;   // subscribe: a landed annotation repaints the block (retained via data-rev below)
    // The annotator has to number the lines the READER sees, and `Code` beautifies JS internally — so the
    // source it will draw is derived here rather than assumed to be `d.text`.
    const shown = displaySource(d.text, d.lang, d.format, d.marks);
    // The map from the typed lines to the shown ones, derived HERE (it is what `Code` derives and reports through
    // `onMap`): a revising call can be showing its diff, with no `Code` mounted to report anything, and a stack trace
    // beside it still resolves through this map.
    const map = useMemo(() => (shown === d.text ? null : lineMapBetween(d.text, shown)), [d.text, shown]);
    const shownFail = failLine != null ? (map?.[failLine] ?? failLine) : null;
    const block = useRef<HTMLDivElement>(null);
    const find = useCodeFind(block);
    // A several-rule proposal draws one section per rule. `text` stays the whole proposal (the raw view and the export
    // read it); the sections are the same rules, each under its own effect and its own measured note.
    if (d.rules && d.rules.length > 1) return (
        <div class="code-block rule-sections" data-cite="in">
            {d.rules.map((r, i) => (
                <section class="rule-section" data-effect={r.effect} key={i}>
                    <div class="rule-head"><span class="rule-n">Rule {i + 1} of {d.rules!.length}</span><span class={`rule-effect rule-${r.effect}`}>{r.effect}</span></div>
                    <Code text={r.source} lang={d.lang} format={d.format} hash={ctx?.hash} />
                    <div class="rp-note">{r.note}</div>
                </section>
            ))}
        </div>
    );
    const inner = <>
            {ctx ? <CodeTools ctx={ctx} lang={d.lang === "python" ? "python" : "javascript"} src={shown} /> : null}
            {/* Said out loud, because the rendered text is not always what the caller typed: `exec` expands
                pointer macros before running, so a reader comparing this against the raw args would
                otherwise conclude the log is lying to them. */}
            {d.note ? <div class="rp-note">{d.note}</div> : null}
            {/* The same caveat the python side carries, and for the same reason: a beautifier breaks one
                statement across several rows, so the marked row is where the statement STARTS and the token
                that actually threw can be a few lines down. Said only when the line really moved — an
                unconditional caveat is noise that undermines the times it is true. */}
            <Code text={d.text} lang={d.lang} format={d.format} marks={d.marks} hash={ctx?.hash}
                lineIds="line" markLine={shownFail}
                markTitle={shownFail != null && shownFail !== failLine
                    ? "This line failed. It is shown reflowed for reading — in the code as written this was one line, so the failure is somewhere in the statement starting here."
                    : "This line failed."}
                notes={notesForBlock(ctx, rv)} />
    </>;
    return (
        <div class={`code-block${find.bar ? " finding" : ""}`} data-cite="in" data-rev={rv} data-py-map={map ? JSON.stringify(map) : undefined}
            ref={block} tabIndex={0} onKeyDown={find.onKey}>
            {find.bar ? <div class="code-find">{find.bar}</div> : null}
            {/* The toolbar is positioned against its nearest positioned ancestor. On a revising call that has to be
                the CODE (`.code-body`), or it sits over the REVISES header above it. */}
            {d.revision
                ? <CodeDiff revision={d.revision} after={shown} lang={d.lang === "python" ? "python" : "javascript"} hash={ctx?.hash} failed={failed}>
                    <div class="code-body">{inner}</div>
                </CodeDiff>
                : inner}
        </div>
    );
}

/** A JS failure, with the LINE it happened on made clickable — the counterpart to a python traceback frame.
 *  JS gives us one line and no call path (an evaluated script's stack is mostly the wrapper), so there is
 *  nothing to render as a traceback; the number is marked in place, in the message text the model also
 *  received. No line → the message verbatim, which is what it always was. */
function ExecError({ text, line, map }: { text: string; line?: number; map?: number[] | null }) {
    const m = line != null ? /^([\s\S]*)\(line (\d+)\)([\s\S]*)$/.exec(text) : null;
    if (!m) return <Code text={text} lang="text" />;
    // THE NUMBER SHOWN IS THE ROW ABOVE. The model was told its own line, and that is what the raw view (and
    // its context) keeps — but the block beside this one is REFLOWED, so repeating the model's number here
    // points the reader at a line that is not the one that failed. The remap belongs to the human-facing
    // render and nowhere else; the tooltip says both numbers so the two views cannot look like a
    // contradiction.
    const at = shownLine(map, line!);
    return (
        <pre class="code tb"><code class="hljs"><span class="tbline tb-fail">
            {m[1]}
            <span class="tt tb-line-wrap">
                {/* The whole `(line 9)`, for the same reason the python frame is: the number alone is a
                    two-character target, and what you are clicking is the reference. */}
                <button class="tb-line" onClick={(e: MouseEvent) => jumpToLine(line!, true, e.currentTarget as Element)}>(line {at})</button>
                <span class="tt-pop wrap" role="tooltip">Line {at} — where it failed. Click to show it in the code above.{at !== line ? ` The model wrote it as line ${line}; the code is reflowed for reading here.` : ""}</span>
            </span>
            {m[3]}
        </span></code></pre>
    );
}

/** Put the "cut here" marker where a clipped value's text ended: the last member of the innermost container that
 *  was still open. Mutates `value`, which is a fresh parse. */
function markCut(value: object, path: (string | number)[]): object {
    let node: unknown = value;
    for (const k of path) node = (node as Record<string | number, unknown>)?.[k];
    if (Array.isArray(node)) node.push(JT_CUT);
    else if (node && typeof node === "object") (node as Record<string, unknown>)["…"] = JT_CUT;
    return value;
}

/** Put the "not sent to the model" marker where the model's copy of a value ended, and record, for every container on
 *  the way down, the first member the model never received. `prefix` is the model's copy parsed on its own: its innermost
 *  open container holds exactly the members the model saw whole, so the marker goes at that count in the FULL tree. */
function markSeen(value: object, seenText: string): WeakMap<object, number> | undefined {
    const prefix = parseLooseJson(seenText);
    if (!prefix?.cutPath) return undefined;
    const unsent = new WeakMap<object, number>();
    // A container the model got NONE of whole (its copy ended just inside it) is marked from its parent, before it:
    // a marker as the first row of `{ … }` says less than one between the rows it received and the one it did not.
    const path = [...prefix.cutPath];
    const at = (root: any, keys: (string | number)[]) => keys.reduce((n, k) => n?.[k], root);
    while (path.length) {
        const inner = at(prefix.value, path);
        if (inner && typeof inner === "object" && (Array.isArray(inner) ? inner.length : Object.keys(inner).length)) break;
        path.pop();
    }
    let full: any = value, part: any = prefix.value;
    for (const k of path) {
        if (!full || typeof full !== "object" || !part || typeof part !== "object") return undefined;
        const at = Array.isArray(full) ? Number(k) : Object.keys(full).indexOf(String(k));
        unsent.set(full, at + 1);   // the member on the path was only partly sent; everything after it, not at all
        full = full[k]; part = part[k];
    }
    if (!full || typeof full !== "object" || !part || typeof part !== "object") return undefined;
    // Members received whole: all of `part`'s, except one that was trimmed back to here (the model got part of it).
    const trimmed = path.length < prefix.cutPath.length;
    const seenCount = (Array.isArray(part) ? part.length : Object.keys(part).length) - (trimmed ? 1 : 0);
    if (Array.isArray(full)) full.splice(seenCount, 0, JT_SEEN);
    else {
        // Re-insert the keys around the marker, since an object's order is its insertion order.
        const entries = Object.entries(full);
        for (const [k] of entries) delete full[k];
        entries.forEach(([k, x], i) => { if (i === seenCount) full["↓"] = JT_SEEN; full[k] = x; });
        if (seenCount >= entries.length) full["↓"] = JT_SEEN;
    }
    unsent.set(full, seenCount + 1);
    return unsent;
}

/** A tool's returned VALUE (exec, python_exec): the JSON text exactly as the model got it, plus a corner button that
 *  draws it as a collapsible JSON TREE whenever it is an object or array. A value clipped for the UI (the
 *  `… [first K of M chars]` note) still gets its tree: the part that arrived whole, closed at the cut, with a row
 *  saying where the cut was. Text is the default, since it is what the model read and what Ctrl+F searches; the calm
 *  view (`treeFirst`) opens a JSON value as the tree instead, with "text" one click away. */
export function ValueOut({ text, fill, seen, after, treeFirst }: { text: string; fill?: boolean; /** chars the model received; absent → all */ seen?: number;
    /** open as the tree rather than the text, when the value is JSON (the calm view's default; the toggle still flips it) */ treeFirst?: boolean;
    /** drawn inside the cell, after the value (an exec's print notes), so it scrolls and is found with it */
    after?: ComponentChildren }) {
    const partial = seen != null && seen < text.length;
    const [asTree, setAsTree] = useState(!!treeFirst);
    const loose = useMemo(() => parseLooseJson(text), [text]);
    // Re-parsed rather than shared with `loose`, because marking the cut mutates the value.
    const tree = useMemo(() => {
        if (!asTree || !loose) return null;
        const fresh = parseLooseJson(text)!;
        const value = fresh.cutPath ? markCut(fresh.value, fresh.cutPath) : fresh.value;
        // The seen marker goes in AFTER the cut marker: both are placed by position, and the cut is always at the end.
        return { value, unsent: partial ? markSeen(value, text.slice(0, seen)) : undefined };
    }, [asTree, text, seen]);
    // A value that is not JSON but holds an http(s) address draws as plain output, so the address is a link (an embedded
    // sign-in link is the case). JSON keeps its highlighting.
    const asText = <SeenSplit text={text} seen={partial ? seen : undefined} lang={loose || !hasOutputLink(text) ? "json" : undefined} />;
    // A value that is not JSON has no tree, but it is still a value you may want out: copy stays, the toggle goes.
    if (!loose) return <OutputCell fill={fill} corner={<CopyBtn text={text} tip="copy the value" />}>{asText}{after}</OutputCell>;
    const dropped = loose.droppedChars;
    const cut = `… cut here${dropped != null ? `: ${dropped.toLocaleString("en-US")} more characters were not kept` : ""}`;
    const tip = asTree ? "Show the value as text"
        : `Show the value as a collapsible JSON tree${loose.repaired ? ". The text was cut off, so the tree ends at the last value that arrived whole." : ""}`;
    // COPY sits beside the view toggle, because a value you are looking at is a value you may want out — and it
    // copies the TEXT whichever view is showing, since a tree is a way of reading the same thing.
    const corner = <>
        <CopyBtn text={text} tip="copy the value" />
        <button class={`code-tool${asTree ? " on" : ""}`} aria-pressed={asTree} {...cursorTipPlain(tip)} onClick={() => setAsTree(v => !v)}>{asTree ? "text" : "tree"}</button>
    </>;
    return (
        <OutputCell fill={fill} corner={corner}>
            {tree ? <div class="jt-value"><JsonNode v={tree.value} defaultOpen cut={cut} unsent={tree.unsent} /></div> : asText}
            {after}
        </OutputCell>
    );
}

/** The print boundary's notes for one part of an exec's output: what the print showed as a VIEW of the value (a large
 *  `ml.current` message summarised), with the JSONPaths of what was replaced. Drawn INSIDE the part's output cell, after
 *  the output, because the model reads them right after its cut: they scroll with the output, and the cell's find
 *  (Ctrl/Cmd+F) searches them with it. A code block of their own, like the output above them, because they are text
 *  the model read in the same place. */
function PrintNotes({ notes }: { notes: string[] }) {
    return <div class="r-print-notes"><Code text={notes.join("\n")} lang="text" /></div>;
}

function ExecOutRender({ d, marks, live, ranMs, ranSince, lineMap, remoteMs }: { d: Extract<RenderDescriptor, { type: "exec-out" }>; marks?: [number, number][]; live?: boolean; ranMs?: number; ranSince?: number; lineMap?: number[] | null; remoteMs?: { durationMs: number; bootMs?: number } | null }) {
    return (
        <div class="r-python r-py-out">
            {/* "console" for exec, but a REMOTE tool's streamed frames are not a console — the section is the
                same shape (progress produced as it worked) and only the word differs. */}
            {/* Inside the console when there IS one, after the last section when there is not — see the note
                in PythonOutRender. */}
            {d.stdout ? <PyOutSection label={d.stdoutLabel ?? "console"} cls="r-py-stdout" foldInFocus={!live}
                // The WHOLE console as the panel holds it, both sides of the "not sent to the model" split: the split
                // draws two blocks, and selecting across them by hand drags the marker's text along. The print notes
                // come with it: they say what a printed line stands in for, and a copy without them reads as the data.
                actions={<CopyBtn text={d.stdoutNotes?.length ? `${d.stdout}\n${d.stdoutNotes.join("\n")}` : d.stdout} tip={d.seen != null && d.seen < d.stdout.length ? "copy the whole console output, including the part the model was not sent" : "copy the console output"} />}>
                <OutputCell text><SeenSplit text={d.stdout} seen={d.seen} marks={alignedMarks(marks, d.stdout)} />
                    {d.stdoutNotes?.length ? <PrintNotes notes={d.stdoutNotes} /> : null}</OutputCell>
                <RanFor live={live} ms={ranMs} since={ranSince} remote={remoteMs} />
            </PyOutSection> : null}
            {d.token ? <PyOutSection label="token" cls="r-py-token"><code class="r-hoverable" onPointerEnter={() => highlightToken(d.token!)} onPointerLeave={clearHighlight}>{d.token}</code></PyOutSection> : null}
            {d.error ? <PyOutSection label="error" cls="r-py-err"><OutputCell text><ExecError text={d.error} line={d.errorLine} map={lineMap} /></OutputCell></PyOutSection> : null}
            {d.value != null && !d.error ? <PyOutSection label="value" cls="r-py-val"><ValueOut text={d.value} seen={d.valueSeen} treeFirst={focusMode.value}
                after={d.valueNotes?.length ? <PrintNotes notes={d.valueNotes} /> : null} /></PyOutSection> : null}
            {!d.stdout ? <RanFor live={live} ms={ranMs} since={ranSince} remote={remoteMs} /> : null}
        </div>
    );
}

// A DELEGATED look's Out: the exact image the reader saw + which model read it + its text output —
// so it reads like a locate sub-call, not the weird auto-derived element text it used to show.
function LookRender({ d }: { d: Extract<RenderDescriptor, { type: "look" }> }) {
    return (
        <div class="r-look">
            <div class="r-image">
                <ClickableImg src={d.image} alt={d.label || "look"} />
                <div class="r-image-label">{d.label ? `${d.label} · ` : ""}viewed by <b>{d.model || "default"}</b></div>
            </div>
            {/* The exact prompt the reader was asked over the image — collapsed by default (secondary), but
                there so you can see WHY the VLM answered as it did (e.g. the click-mark annotation note). */}
            {d.prompt ? <details class="r-py-sec r-look-prompt-sec"><summary class="r-py-lbl">prompt sent</summary>
                <div class="r-look-prompt">{d.prompt}</div></details> : null}
            {/* The reader's output can be long → collapsible (open by default), same disclosure as python-out. */}
            <details class="r-py-sec r-look-out-sec" open>
                <summary class="r-py-lbl">model output</summary>
                <div class="r-look-out md" dangerouslySetInnerHTML={{ __html: markdown(d.output, { math: true }) }} />
            </details>
        </div>
    );
}

// NOTE: this lived INSIDE RenderPanel's `switch`, between two `case`s. A switch jumps straight to the
// matching label, so the declaration never ran and the binding stayed in its temporal dead zone: every
// `action` descriptor carrying a negotiation ladder threw `Cannot access 'FetchLadder' before
// initialization` and rendered nothing at all. It reads as "fetch_url has no rendering", intermittently,
// because only a fetch whose ladder ran reaches it.
/** The Markdown ladder as a resolution TREE: what was tried, what worked, what was never needed. Every rung is
 *  drawn, dimmed when unused, so the protocol is legible from any single render rather than having to be
 *  inferred across several. The failures it exists to expose are invisible in the body alone — a stub twin is
 *  a valid 200 Markdown document that is simply the wrong page. */
function FetchLadder({ attempts, resolvedBy }: { attempts: import("../../contract").FetchAttempt[]; resolvedBy?: string }): preact.JSX.Element {
    return (
        <div class="r-lad">
            {attempts.map((a, i) => {
                const last = i === attempts.length - 1;
                const meta = rungMeta(a);
                return (
                    <div class={`r-lad-row${a.outcome === "skipped" ? " r-lad-unused" : ""}`} key={`${a.strategy}-${i}`}>
                        <span class="r-lad-rail">{last ? "└─" : "├─"}</span>
                        <span class={`r-lad-glyph r-lad-${a.outcome}`}>{GLYPH[a.outcome] || "·"}</span>
                        <span class="r-lad-label">{rungLabel(a)}</span>
                        {meta ? <span class="r-lad-meta">{meta}</span> : null}
                        {a.note ? <span class="r-lad-note">{a.note}</span> : null}
                    </div>
                );
            })}
            {resolvedBy ? <div class="r-lad-by"><b>resolved by</b> {RESOLVED_LABEL[resolvedBy as import("../../contract").FetchAttempt["strategy"]] || resolvedBy}</div> : null}
        </div>
    );
}

/** `lineMap` is the IN block's reflow map, handed to the OUT block so a failure can name the row the
 *  reader is actually looking at. The two are separate descriptors that cannot see each other; only the
 *  step holds both, so it is the step that passes this across.
 *
 *  @gallery-flow sections slide in the calm chat tests/gallery-flows/RenderPanelSections.mjs {"d":{"type":"python-out","value":"{\"ls\":\"total 32\\nline\\ttab\",\"n\":3}","stdout":"one\ntwo\nthree\nfour\nfive\nsix"}} */
export function RenderPanel({ d, marks, live, failLine, ranMs, ranSince, ctx, lineMap, remoteMs, failed }: { d: RenderDescriptor; marks?: [number, number][]; live?: boolean; failLine?: number | null; ranMs?: number; ranSince?: number; ctx?: CodeCtx; lineMap?: number[] | null; remoteMs?: { durationMs: number; bootMs?: number } | null; failed?: boolean }) {
    switch (d.type) {
        case "image": {
            // If the label references an @pt/@box (e.g. look's `element "@pt:…"`), hovering the shot
            // outlines that point/region on the page — same overlay setup.
            const th = tokenHover(d.label);
            return <div class={`r-image${th.onPointerEnter ? " r-hoverable" : ""}`} {...th}>
                <ClickableImg src={d.src} alt={d.label || "image"} />{d.label ? <div class="r-image-label">{d.label}</div> : null}</div>;
        }
        case "code": return <CodeRender d={d} failLine={failLine} ctx={ctx} failed={failed} />;
        case "packages": return <PkgCardRender request={d.request} verdict={d.verdict} />;
        case "setting": return <SettingCardRender d={d} />;
        case "files-rule": return <FilesRuleCardRender d={d} />;
        // The SAME grid a DataFrame gets (scroll-capped, sticky header, sort, copy-CSV, hide) — answer-render
        // already made this call for a cited df, and a fetched CSV is the same kind of object. The bare
        // alternative had no max-height, so a 200-row fetched table rendered as an unbroken wall in the step.
        case "table": return <PyDfTable columns={d.columns} rows={d.rows} rowCount={d.rowCount} dtypes={d.dtypes} delimiter={d.delimiter} headerless={d.headerless} value={d.value} />;
        case "keyval": return <div class="r-keyval">{d.pairs.map(([k, v], i) => <div class="r-kv" key={i}><span class="r-k">{k}</span><span class="r-v">{v}</span></div>)}</div>;
        case "elements": return <RenderElements items={d.items} />;
        case "action":
            // DEBUG In view (overlay/devtools + HUD "show work"): a hoverable ELEMENT reference when the action
            // targets a page element (selector — hover → outline, right-click → copy a reference); otherwise a
            // clean verb + URL line for a navigate/fetch (NOT raw JSON, and NOT the card's "Agent wants to …"
            // sentence — that's ApprovalBody's job; the log stays a plain debugging view).
            if (d.selector) return <RenderElements items={[{ path: d.selector, ...(d.target ? { text: d.target } : {}) }]} />;
            if (d.target) {
                const target = d.target;
                // A fetch's URL, which after the call is the one the answer came from, a redirect's included.
                const local = d.verb === "fetch" ? localHostOf(target) : null;
                return (
                    <div class="r-action">
                        <div>
                            <span class="r-action-verb">{d.verb}</span>{" "}
                            {d.input ? <><b class="r-action-input">“{truncate(d.input, 120)}”</b>{" "}</> : null}
                            <span class="r-action-target" {...cursorTipOn("Right-click to open this or copy it.")}
                                onContextMenu={e => openCtxMenu(e, [
                                    { label: "Open in new tab", run: () => { try { window.open(target, "_blank", "noopener"); } catch { /* popup blocked */ } } },
                                    { label: "Copy URL", run: () => { try { void navigator.clipboard?.writeText(target); } catch { /* no clipboard */ } } },
                                ])}>{target}</span>
                            {d.note ? <span class="r-action-note"> · {d.note}</span> : null}
                        </div>
                        {local ? <LocalAddressLine host={local} /> : null}
                        {/* The Markdown ladder — which URL these bytes actually came from, and whether the
                            Markdown is the site's own or ours. Absent unless negotiation ran. */}
                        {d.attempts?.length ? <FetchLadder attempts={d.attempts} resolvedBy={d.resolvedBy} /> : null}
                        {/* fetch `ask` mode: the question gets its own line (FULL, never truncated), then who answered
                            it + the tokens that reader sub-call spent — so the distill is legible, not a squeezed note. */}
                        {d.ask ? <FetchAsk ask={d.ask} answeredBy={d.answeredBy} /> : null}
                        {d.answeredBy ? <div class="r-action-meta">Answered by: <span class="r-action-model">{d.answeredBy}</span>{d.tokens ? <> · {d.tokens.toLocaleString()} tokens</> : null}</div> : null}
                        {/* The in-the-middle step: the RAW content the reader model actually saw before answering.
                            Collapsed (it can be large), like locate's per-substep prompt — open it to audit the distill. */}
                        {d.askBody ? <details class="r-py-sec r-action-body-sec"><summary class="r-py-lbl">content read by the model{d.askBodyTruncated ? " (truncated)" : ""} · {d.askBody.length.toLocaleString()} chars</summary>
                            <Code text={d.askBody} lang={d.askBodyLang || "text"} /></details> : null}
                        {/* fetch_url `pipe`: the shell pipeline the fetched text was scanned through — shown as the
                            interpreted `bash` command it is, so it reads as code, not a note. */}
                        {d.pipe ? <div class="r-action-pipe"><div class="r-py-lbl">piped through</div><Code text={d.pipe} lang="bash" /></div> : null}
                    </div>
                );
            }
            return <Code text={pretty(d)} lang="json" />;
        case "locate": return <LocateRender d={d} />;
        case "python-in": return <PythonInRender d={d} live={live} failLine={failLine} ctx={ctx} failed={failed} />;
        case "python-out": return <PythonOutRender d={d} marks={marks} live={live} ranMs={ranMs} ranSince={ranSince} lineMap={lineMap} remoteMs={remoteMs} />;
        case "exec-out": return <ExecOutRender d={d} marks={marks} live={live} ranMs={ranMs} ranSince={ranSince} lineMap={lineMap} remoteMs={remoteMs} />;
        case "look": return <LookRender d={d} />;
        default: return <Code text={pretty(d)} lang="json" />;   // unknown type → dump it
    }
}
