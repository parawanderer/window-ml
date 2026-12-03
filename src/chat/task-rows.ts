// task-rows.ts — the background-task list's rules as pure functions: the row type the worker's feed answers, the words
// each field draws, grouping by session, the filters, what "Stop all running" stops and the running count beside the
// button. The list itself is task-list.tsx; the spec is docs/spec/CHAT_PAGE.md, "Background tasks".

import type { RuntimeId, SessionKey, SessionSummary } from "../session/session-host";

/** One background task as the task list draws it. Built by the worker from the task table; never from a page.
 *  Declared here until the worker's feed lands (the async lane's step 5), which moves it beside the feed. */
export interface TaskRow {
    /** the task id the model uses ("t3") */
    id: string;
    /** What runs it. The UI maps it to the tool's name: sh → ml.sh, python → python_exec, exec → exec, fetch → fetch. */
    kind: "sh" | "python" | "exec" | "fetch";
    lifetime: "overran" | "background" | "survives";
    /** One line saying what it runs, scrubbed for a page (ruling 134), whitespace collapsed, at most 120 characters with
     *  "…". Model-written: drawn as text, never as markup or a link. Shown in the app's lists, never in a notification. */
    summary: string;
    /** `orphaned`: the cancel was not confirmed, or the worker lost the call. A process the host keeps (5b) is `running`
     *  with lifetime `survives`, never `orphaned`. */
    status: "running" | "done" | "failed" | "cancelled" | "orphaned";
    startedMs: number;
    /** `session` is the runtime:hash key (split on the LAST ':'). A live session's header reads its title from the session
     *  list; when `gone`, the header uses `title`, the last known title, drawn as text, null if none was known. */
    owner: { session: string; run: string; step: number | null; gone: boolean; title: string | null };
    /** set once ended */
    end?: { ms: number; code: number | null };
    /** its result has not reached the model yet */
    waiting: boolean;
    /** What Stop really does; the UI owns the words. */
    stopCost: "kills-process" | "may-reset-python" | "aborts-request" | "stops-waiting";
}

/** What the feed answers: every task the runtime holds, sorted by session then newest start first, and the runtime's clock
 *  when it answered (epoch ms). */
export interface TaskFeed { rows: TaskRow[]; at: number }

/** A task's status, by name. */
export type TaskStatusName = TaskRow["status"];
/** Every status, in the order the filters list them. */
export const TASK_STATUSES: readonly TaskStatusName[] = ["running", "done", "failed", "cancelled", "orphaned"];

/** The tool each kind of task runs, as the transcript names it. */
export const TASK_TOOL: Record<TaskRow["kind"], string> = { sh: "ml.sh", python: "python_exec", exec: "exec", fetch: "fetch" };

/**
 * The tool's name a row draws and the filter matches: `TASK_TOOL`'s for the four kinds, the kind itself as text for any
 * other the feed sends (a newer worker), so the list never throws or draws "undefined" on one. Own keys only, so a kind
 * named like an Object member ("toString") is still just text.
 * @param kind the row's kind, as the feed sent it
 */
export function taskToolName(kind: string): string {
    return Object.hasOwn(TASK_TOOL, kind) ? TASK_TOOL[kind as TaskRow["kind"]] : String(kind);
}

/** The tool's tip: how the task came to outlive its turn. */
export const LIFETIME_WORDS: Record<TaskRow["lifetime"], string> = {
    overran: "Ran past its turn",
    background: "Started in the background",
    survives: "Keeps running when the browser closes",
};

/** What Stop does, by `stopCost`: Stop's tip and its accessible description. */
export const STOP_COST_WORDS: Record<TaskRow["stopCost"], string> = {
    "kills-process": "Ends the process.",
    "may-reset-python": "May reset Python: the run's Python names are lost.",
    "aborts-request": "Aborts the request.",
    "stops-waiting": "The run stops waiting; the call itself goes on.",
};

/** The status's word. The one wording for a stop nobody confirmed, in the row and in the Stop-all report. */
export const NOT_CONFIRMED = "not confirmed stopped";
const STATUS_WORDS: Record<TaskStatusName, string> = { running: "running", done: "done", failed: "failed", cancelled: "cancelled", orphaned: NOT_CONFIRMED };

/**
 * A row's status in words: "failed, exit 2" where a failure has an exit code.
 * @param r the row
 * @returns the words, as text
 */
export function taskStatusText(r: Pick<TaskRow, "status" | "end">): string {
    const w = STATUS_WORDS[r.status];
    const code = r.end?.code;
    return r.status === "failed" && typeof code === "number" && Number.isFinite(code) ? `${w}, exit ${code}` : w;
}

/** The transcript dot for a row, reusing its colours so the list adds none: running pulses, done is green, failed red, and
 *  a cancelled or unconfirmed stop amber (the dot's `warn`, whose sentence is its tip). */
export function taskDot(r: Pick<TaskRow, "status">): { status: "pending" | "ok" | "err"; warn?: string } {
    switch (r.status) {
        case "running": return { status: "pending" };
        case "done": return { status: "ok" };
        case "failed": return { status: "err" };
        case "cancelled": return { status: "ok", warn: "Cancelled." };
        case "orphaned": return { status: "ok", warn: "Stop was asked for and not confirmed: it may still be running." };
    }
}

/**
 * How long a task has run, in ms: to its end once ended, else to now. `startedMs` is on the runtime's clock; `skewMs` (this
 * client's clock less the runtime's, from the feed's `at`) moves it onto this one, so a skewed device never draws a
 * negative time.
 * @param r the row
 * @param now this client's clock
 * @param skewMs this client's clock minus the runtime's
 */
export function taskElapsedMs(r: Pick<TaskRow, "startedMs" | "end">, now: number, skewMs = 0): number {
    const ms = r.end ? r.end.ms - r.startedMs : now - (r.startedMs + skewMs);
    return Math.max(0, Number.isFinite(ms) ? ms : 0);
}

/** "run <run>, step <step>", or "run <run>" with no step. */
export function taskOwnerText(o: TaskRow["owner"]): string {
    return o.step == null ? `run ${o.run}` : `run ${o.run}, step ${o.step}`;
}

/** One session's rows, under one header. */
export interface TaskGroup { session: string; gone: boolean; title: string | null; rows: TaskRow[] }

/**
 * The rows by session, keeping the feed's order (by session, then newest start first) both of the groups and inside each.
 * A group is `gone` when any of its rows says so; its title is the last known one a row carries.
 * @param rows the feed's rows
 */
export function groupTasks(rows: readonly TaskRow[]): TaskGroup[] {
    const out: TaskGroup[] = [];
    const at = new Map<string, TaskGroup>();
    for (const r of rows) {
        let g = at.get(r.owner.session);
        if (!g) { g = { session: r.owner.session, gone: false, title: null, rows: [] }; at.set(r.owner.session, g); out.push(g); }
        g.rows.push(r);
        if (r.owner.gone) g.gone = true;
        if (g.title == null && r.owner.title != null) g.title = r.owner.title;
    }
    return out;
}

/** The page's filters: the statuses toggled on (none on means all) and the text typed. */
export interface TaskFilter { statuses: ReadonlySet<TaskStatusName>; text: string }

/**
 * The rows the filters let through. The text matches the tool's name and the summary, case-insensitively, as plain text
 * (never a pattern).
 * @param rows the feed's rows
 * @param f the filters
 */
export function filterTasks(rows: readonly TaskRow[], f: TaskFilter): TaskRow[] {
    const q = f.text.trim().toLowerCase();
    return rows.filter((r) => (f.statuses.size === 0 || f.statuses.has(r.status))
        && (!q || taskToolName(r.kind).toLowerCase().includes(q) || r.summary.toLowerCase().includes(q)));
}

/** What "Stop all running" will stop: the running rows shown when its confirm opens, by id, and how many of them may reset
 *  Python. The ids are fixed then, so a task that starts after the count was shown is never stopped by it. */
export interface StopAllPlan { tasks: { session: string; run: string; id: string }[]; pythonResets: number }

/**
 * The plan for "Stop all running" over the rows on screen.
 * @param shown the rows the filters let through
 */
export function stopAllPlan(shown: readonly TaskRow[]): StopAllPlan {
    const running = shown.filter((r) => r.status === "running");
    return { tasks: running.map((r) => ({ session: r.owner.session, run: r.owner.run, id: r.id })), pythonResets: running.filter((r) => r.stopCost === "may-reset-python").length };
}

/**
 * The confirm's words for a plan: "Stop 4 running tasks?" and, when some may reset Python, "2 of them may reset Python:
 * their runs' Python names are lost."
 * @param p the plan
 */
export function stopAllWords(p: StopAllPlan): { title: string; cost: string | null } {
    const n = p.tasks.length;
    const title = n === 1 ? "Stop 1 running task?" : `Stop ${n} running tasks?`;
    const cost = p.pythonResets === 0 ? null : n === 1 ? "It may reset Python: its run's Python names are lost."
        : `${p.pythonResets} of them may reset Python: their runs' Python names are lost.`;
    return { title, cost };
}

/**
 * The plan's ids still running in the latest feed: one that ended between the confirm and the click is skipped, not
 * stopped and not reported as unconfirmed.
 * @param p the plan fixed when the confirm opened
 * @param rows the latest feed's rows
 */
export function stillRunning(p: StopAllPlan, rows: readonly TaskRow[]): StopAllPlan["tasks"] {
    const live = new Set(rows.filter((r) => r.status === "running").map((r) => `${r.owner.session}\n${r.owner.run}\n${r.id}`));
    return p.tasks.filter((t) => live.has(`${t.session}\n${t.run}\n${t.id}`));
}

/** The report after Stop all: "" when every stop was confirmed, else "2 not confirmed stopped". */
export function stopAllReport(confirmed: readonly boolean[]): string {
    const n = confirmed.filter((c) => !c).length;
    return n === 0 ? "" : `${n} ${NOT_CONFIRMED}`;
}

/** The runtime a session key is on (the key splits on its LAST ':'). */
export function runtimeOfKey(key: string): string {
    const i = key.lastIndexOf(":");
    return i < 0 ? "" : key.slice(0, i);
}

/**
 * The count beside the tasks button: running background tasks over the listed sessions of the runtime the feed answers
 * for, from the index (`SessionSummary.background.running`). Another runtime's tasks are not in the feed, so not counted.
 * @param index the listed sessions
 * @param runtime the runtime the feed answers for
 */
export function runningTaskCount(index: ReadonlyMap<SessionKey, SessionSummary>, runtime: RuntimeId): number {
    let n = 0;
    for (const s of index.values()) if (s.id.runtime === runtime) n += Math.max(0, Math.floor(s.background?.running ?? 0));
    return n;
}

/**
 * Whether the button is drawn: some listed session of the feed's runtime reports background work (`background` present).
 * @param index the listed sessions
 * @param runtime the runtime the feed answers for
 */
export function anyBackground(index: ReadonlyMap<SessionKey, SessionSummary>, runtime: RuntimeId): boolean {
    for (const s of index.values()) if (s.id.runtime === runtime && s.background) return true;
    return false;
}

/**
 * Whether a listed session on ANOTHER runtime reports background work, which the page then says it does not list.
 * @param index the listed sessions
 * @param runtime the runtime the feed answers for
 */
export function otherRuntimeTasks(index: ReadonlyMap<SessionKey, SessionSummary>, runtime: RuntimeId): boolean {
    for (const s of index.values()) if (s.id.runtime !== runtime && s.background) return true;
    return false;
}

/** The line the page draws when another runtime's sessions report background work. */
export const OTHER_RUNTIMES = "Tasks on other runtimes are not listed here.";
