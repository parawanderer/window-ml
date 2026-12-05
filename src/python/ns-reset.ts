// ns-reset.ts — what a run is told, and what a person reads, when the run's Python namespace was dropped: the words for each reason, the model's line, and the resume divider's Python line.

import type { SessionResumedPython } from "../contract";

/** The model's words and the person's for each reason a namespace is dropped (offscreen.ts `dropNamespace`, sw-sessions.ts `NS_DROP_REASONS`). */
const NS_RESET_WORDS: Readonly<Record<string, { model: string; person: string }>> = {
    "timeout": { model: "timeout", person: "a cell ran past its time limit" },
    "start-timeout": { model: "start-timeout", person: "Python took too long to start" },
    "stopped": { model: "stopped", person: "a cell was stopped" },
    "library-removed": { model: "library-removed", person: "a library it used was removed" },
    "install-deadline": { model: "install-deadline", person: "a package install ran out of time" },
    "kernel-death": { model: "the interpreter crashed", person: "the interpreter crashed" },
    "crashed": { model: "crashed", person: "the Python sandbox stopped unexpectedly" },
    "idle": { model: "idle (python_exec keep: true holds it through long waits)", person: "it sat idle" },
    "idle-between-turns": { model: "idle between turns", person: "it sat idle between turns" },
    "tab-closed": { model: "tab-closed", person: "it had no tab and no one came back to it in time" },
    "person": { model: "stopped by the person", person: "it was stopped by hand" },
};

/**
 * The words for why a namespace was dropped, for the model (its cell line and resume note) or for a person (the resume
 * divider). A reason not in the table is given as itself, never as "unknown".
 * @param reason the drop's reason slug
 * @param audience who reads it
 * @returns the words
 */
export function nsResetWords(reason: string, audience: "model" | "person"): string {
    return Object.hasOwn(NS_RESET_WORDS, reason) ? NS_RESET_WORDS[reason]![audience] : reason;
}

/** Whether `reason` is one {@link nsResetWords} has words for. */
export const knownNsReset = (reason: string): boolean => Object.hasOwn(NS_RESET_WORDS, reason);

/**
 * The line a run's first cell after its namespace was dropped opens with (docs/spec/PYTHON_DIALECT.md, "Lifetime and loss").
 * @param at when it was dropped, in ms
 * @param reason the drop's reason slug
 * @returns `namespace reset at <ISO>: <the model's words>`
 */
export const nsResetLine = (at: number, reason: string): string => `namespace reset at ${new Date(at).toISOString()}: ${nsResetWords(reason, "model")}`;

/**
 * What the resume divider says of a run's Python, from what was asked: whether the run offers `python_exec`, whether
 * the offscreen document holds its namespace (and how many names), and the session's stored drop record. A held
 * namespace wins over a record, which is kept for good and older than the names held now.
 * @param offers whether the run offers `python_exec`
 * @param ns what the offscreen document answered
 * @param record the session's stored drop record, if any
 * @returns the event's `python`, or undefined when the run has no Python
 */
export function resumePython(offers: boolean, ns: { held: boolean; count?: number }, record?: { at: number; reason: string; names?: string[]; total?: number }): SessionResumedPython | undefined {
    if (!offers) return undefined;
    if (ns.held) return { kept: typeof ns.count === "number" ? { count: ns.count } : {} };
    if (record) return { reset: { at: record.at, reason: record.reason, ...(record.names ? { names: record.names } : {}), ...(record.total !== undefined ? { total: record.total } : {}) } };
    return { gone: true };
}

/** The most names the divider lists; the rest are counted. */
export const RESUME_NAMES_SHOWN = 3;
/** The longest name or unknown reason the divider shows, in characters, "…" included. */
export const RESUME_TEXT_MAX = 40;

/** `s` cut to {@link RESUME_TEXT_MAX} characters (code points, so no half pair), its last one "…" when cut. */
function cut(s: string): string {
    const cps = Array.from(s);
    return cps.length <= RESUME_TEXT_MAX ? s : `${cps.slice(0, RESUME_TEXT_MAX - 1).join("")}…`;
}

/**
 * The resume divider's Python line, in pieces around the time of a reset, so the transcript draws its own stamp there
 * and an export writes the ISO time: `lead`, then the time when `at` is set, then `tail`. Plain text, always: a name is
 * the cell's own text and is never parsed.
 * @param py the event's `python`
 * @returns the pieces
 */
export function pythonResumeParts(py: SessionResumedPython): { lead: string; at?: number; tail: string } {
    if ("kept" in py) {
        const n = py.kept.count;
        if (n === undefined) return { lead: "Python: kept its names", tail: "" };
        if (n === 0) return { lead: "Python: kept, no names yet", tail: "" };
        return { lead: `Python: kept ${n} name${n === 1 ? "" : "s"}`, tail: "" };
    }
    if ("reset" in py) {
        const { at, reason, names, total } = py.reset;
        if (!knownNsReset(reason)) return { lead: "Python: started fresh at ", at, tail: ` (${cut(reason)})` };
        const shown = (names ?? []).slice(0, RESUME_NAMES_SHOWN).map(cut);
        const more = Math.max(0, (total ?? names?.length ?? 0) - shown.length);
        const list = shown.length ? ` (${shown.join(", ")}${more ? ` and ${more} more` : ""})` : "";
        return { lead: "Python: started fresh at ", at, tail: `, because ${nsResetWords(reason, "person")}${list}` };
    }
    return { lead: "Python: started fresh; why is not recorded", tail: "" };
}

/**
 * The divider's Python line as one string, the time written as ISO: what the exports print.
 * @param py the event's `python`
 * @returns the line
 */
export function pythonResumeText(py: SessionResumedPython): string {
    const p = pythonResumeParts(py);
    return `${p.lead}${p.at !== undefined ? new Date(p.at).toISOString() : ""}${p.tail}`;
}

/**
 * Whether `v` is a well-formed `DebugSessionResumed.python`: what the session index checks before a note enters the
 * stream, since a page-forwarded note is untrusted and the divider reads every field. Names and reason are strings of
 * bounded length (at most 50 names), `at` a finite time, counts non-negative integers.
 * @param v the field as it arrived
 * @returns true when the divider can read it
 */
export function isResumePython(v: unknown): v is SessionResumedPython {
    if (!v || typeof v !== "object") return false;
    const o = v as Record<string, unknown>;
    const count = (n: unknown) => n === undefined || (Number.isSafeInteger(n) && (n as number) >= 0);
    const text = (s: unknown) => typeof s === "string" && s.length <= 256;
    if ("kept" in o) return !!o.kept && typeof o.kept === "object" && count((o.kept as { count?: unknown }).count);
    if ("reset" in o) {
        const r = o.reset as { at?: unknown; reason?: unknown; names?: unknown; total?: unknown } | null;
        return !!r && typeof r === "object" && typeof r.at === "number" && Number.isFinite(r.at) && text(r.reason) && count(r.total)
            && (r.names === undefined || (Array.isArray(r.names) && r.names.length <= 50 && r.names.every(text)));
    }
    return o.gone === true;
}
