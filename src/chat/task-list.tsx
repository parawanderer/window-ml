// task-list.tsx — the background-task list: one row per task, grouped by session on the `#/tasks` page and alone on a
// session summary's tasks tab, with Stop and "Stop all running". docs/spec/CHAT_PAGE.md, "Background tasks", and
// docs/spec/SESSION_SUMMARY.md, "Tasks tab". The rules are task-rows.ts; this draws them.
//
// Everything a row says comes from the feed (`services().tasks()`), and nothing changes until the feed or a cancel's
// answer says so. The summary and a gone session's title are model- or page-reachable: drawn as text, never markup or a
// link. A link here only opens a view; only Stop and Stop all cancel, and only on a click.

import { signal } from "@preact/signals";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { SessionKey, SessionSummary } from "../session/session-host";
import { services } from "../sidebar/services";
import { cursorTipOn, cursorTipPlain, Dot, Stamp } from "../sidebar/ui-kit";
import { fmtDur } from "../sidebar/timestamps";
import { truncate } from "../sidebar/format";
import { Dialog } from "../sidebar/dialog";
import { IconDevice, IconStop } from "../sidebar/icons";
import type { ChatStore } from "./chat-store";
import { mainView, openSession as showSession, useEscapeCloses } from "./nav";
import { SheetHead } from "./settings-page";
import {
    filterTasks, groupTasks, LIFETIME_WORDS, NOT_CONFIRMED, OTHER_RUNTIMES, otherRuntimeTasks,
    stillRunning, STOP_COST_WORDS, stopAllPlan, stopAllReport, stopAllWords, TASK_STATUSES, taskDot,
    taskElapsedMs, taskOwnerText, taskStatusText, taskToolName, type StopAllPlan, type TaskFeed, type TaskRow, type TaskStatusName,
} from "./task-rows";

/** How often the list asks the feed again while it is on screen. The async lane's to change; a push feed replaces it. */
export const TASK_POLL_MS = 2000;

/** The status the `#/tasks/<status>` address presets, read once by the page as it opens; toggling a filter never writes it
 *  back. Set by the router. */
export const tasksPreset = signal<TaskStatusName | null>(null);   // state: ui — the status an address asked the tasks page to open filtered by

/** What the list has from the feed: nothing to ask (`absent`), not yet answered, or the last answer and when it came. */
export type TaskFeedState = { kind: "absent" } | { kind: "loading" } | { kind: "ready"; feed: TaskFeed; receivedAt: number };

/**
 * The feed, asked now and again every {@link TASK_POLL_MS} while the document is visible. A surface whose services have no
 * `tasks` member is `absent`, and nothing polls. `refresh` asks at once (after a Stop).
 */
export function useTaskFeed(): { state: TaskFeedState; refresh: () => void } {
    const ask = services().tasks;
    const [state, setState] = useState<TaskFeedState>(ask ? { kind: "loading" } : { kind: "absent" });
    const live = useRef(true);
    const pull = useRef<() => void>(() => {});
    useEffect(() => {
        live.current = true;
        if (!ask) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const hidden = () => globalThis.document?.hidden === true;
        const once = async () => {
            clearTimeout(timer);
            try {
                const feed = await ask();
                if (live.current) setState({ kind: "ready", feed, receivedAt: Date.now() });
            } catch { /* keep the last answer; the next poll tries again */ }
            if (live.current && !hidden()) timer = setTimeout(once, TASK_POLL_MS);
        };
        pull.current = () => void once();
        const onVis = () => { if (!hidden()) void once(); else clearTimeout(timer); };
        document.addEventListener("visibilitychange", onVis);
        void once();
        return () => { live.current = false; clearTimeout(timer); document.removeEventListener("visibilitychange", onVis); };
    }, [ask]);
    return { state, refresh: () => pull.current() };
}

/** This client's clock, ticking once a second while `on`: a running row's elapsed time moves without asking the feed. */
function useNow(on: boolean): number {
    const [now, setNow] = useState(Date.now());
    useEffect(() => {
        if (!on) return;
        const t = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(t);
    }, [on]);
    return now;
}

/** One task's Stop, asked through the confirm only when it may reset Python. */
const stopAsk = signal<{ row: TaskRow; go: () => void } | null>(null);   // state: ui — the one Stop confirm open, if any

/**
 * Stop one task: `cancelTask` at once, except for a task whose stop may reset Python, which asks first and names that
 * cost. An unconfirmed answer marks the row until the feed says otherwise.
 */
function useStop(refresh: () => void): { stop: (r: TaskRow) => void; unconfirmed: ReadonlySet<string> } {
    const [unconfirmed, setUnconfirmed] = useState<ReadonlySet<string>>(new Set());
    const send = async (r: TaskRow) => {
        const cancel = services().cancelTask;
        if (!cancel) return;
        const k = rowKey(r);
        try {
            const { confirmed } = await cancel(r.owner.session, r.owner.run, r.id);
            if (!confirmed) setUnconfirmed((s) => new Set(s).add(k));
        } catch { setUnconfirmed((s) => new Set(s).add(k)); }
        refresh();
    };
    const stop = (r: TaskRow) => {
        if (r.stopCost === "may-reset-python") stopAsk.value = { row: r, go: () => void send(r) };
        else void send(r);
    };
    return { stop, unconfirmed };
}

const rowKey = (r: Pick<TaskRow, "owner" | "id">) => `${r.owner.session}\n${r.owner.run}\n${r.id}`;

/**
 * One background task as a row: its tool, what it runs, where it stands, when it started and for how long, which run and
 * step it belongs to, and Stop while it runs.
 * @gallery {"row":{"id":"t3","kind":"sh","lifetime":"survives","summary":"npm run build -- --watch","status":"running","startedMs":1795100000000,"owner":{"session":"laptop:3f9a0c21","run":"r7","step":4,"gone":false,"title":null},"waiting":false,"stopCost":"kills-process"},"now":1795100095000}
 * @group chat
 */
export function TaskRowView({ row, now, skewMs = 0, unconfirmed = false, onStop, onOpenSession }: {
    row: TaskRow; now: number; skewMs?: number; unconfirmed?: boolean;
    onStop?: (r: TaskRow) => void;
    /** opens the owning session; absent where the session is not listed (a link opens only a listed one) */
    onOpenSession?: () => void;
}) {
    const r: TaskRow = unconfirmed && row.status === "running" ? { ...row, status: "orphaned" } : row;
    const dot = taskDot(r);
    const tool = taskToolName(r.kind);
    const owner = taskOwnerText(r.owner);
    return (
        <li class={`task-row st-${r.status}`} data-task={r.id}>
            <Dot status={dot.status} warn={dot.warn} />
            <span class="task-tool" {...cursorTipPlain(LIFETIME_WORDS[r.lifetime])}>{tool}</span>
            {/* MODEL-WRITTEN: a text node, never HTML or a link (task-rows.ts, `summary`). */}
            {/* The tip as a TEXT NODE: a string tip goes through `mdInline`, which would draw the model's link as a link. */}
            <span class="task-sum" {...cursorTipOn(<>{r.summary}</>)}>{r.summary}</span>
            <span class="task-status">{taskStatusText(r)}</span>
            <span class="task-when"><Stamp ts={r.startedMs + skewMs} /></span>
            <span class="task-elapsed">{fmtDur(taskElapsedMs(r, now, skewMs))}</span>
            {onOpenSession
                ? <button type="button" class="chat-link task-owner" onClick={onOpenSession} {...cursorTipOn("Opens the session (a step has no address yet)")}>{owner}</button>
                : <span class="task-owner">{owner}</span>}
            {r.lifetime === "survives" ? <span class="task-mark task-survives" aria-label={LIFETIME_WORDS.survives} {...cursorTipPlain(LIFETIME_WORDS.survives)}><IconDevice /></span> : null}
            {r.waiting ? <span class="task-mark task-waiting">Result not read yet</span> : null}
            {r.status === "running" && onStop
                ? <button type="button" class="tt hbtn task-stop" aria-label={`Stop ${tool}`} aria-description={STOP_COST_WORDS[r.stopCost]}
                    {...cursorTipPlain(`Stop. ${STOP_COST_WORDS[r.stopCost]}`)} onClick={() => onStop(row)}><IconStop /></button>
                : null}
        </li>
    );
}

/** The confirm a Stop that may reset Python goes through, and nothing else does. Mounted by the page and the tab. */
function StopConfirm() {
    const a = stopAsk.value;
    const cancel = useRef<HTMLButtonElement>(null);
    if (!a) return null;
    const close = () => (stopAsk.value = null);
    return (
        <Dialog onClose={close} labelledBy="task-stop-h" describedBy="task-stop-p" alert initialFocus={cancel}>
            <h2 id="task-stop-h">Stop this Python task?</h2>
            <p id="task-stop-p">{STOP_COST_WORDS["may-reset-python"]} This cannot be undone.</p>
            <div class="chat-dialog-actions">
                <button ref={cancel} class="btn" onClick={close}>Cancel</button>
                <button class="btn primary" onClick={() => { close(); a.go(); }}>Stop</button>
            </div>
        </Dialog>
    );
}

/** What the list says when the feed has nothing to draw, or null when it has rows. */
function feedEmpty(state: TaskFeedState, none: string): string | null {
    if (state.kind === "absent") return "This runtime does not report background tasks.";
    if (state.kind === "loading") return null;
    return state.feed.rows.length ? null : none;
}

/** The clock skew the feed implies: this client's clock less the runtime's, when it answered. */
const skewOf = (state: TaskFeedState) => (state.kind === "ready" ? state.receivedAt - state.feed.at : 0);

/**
 * The tasks page (`#/tasks`): every task the feed holds, a header per session, status and text filters, and "Stop all
 * running" over the running rows shown.
 * @gallery none needs a task feed installed; the custom entry `tasks-page` (task-list.gallery.tsx) draws it over the fixture
 */
export function TasksPage({ store }: { store: Pick<ChatStore, "index"> }) {
    useEscapeCloses();
    const { state, refresh } = useTaskFeed();
    const rows = state.kind === "ready" ? state.feed.rows : [];
    const [statuses, setStatuses] = useState<ReadonlySet<TaskStatusName>>(() => new Set(tasksPreset.value ? [tasksPreset.value] : []));
    const [text, setText] = useState("");
    const shown = useMemo(() => filterTasks(rows, { statuses, text }), [rows, statuses, text]);
    const groups = groupTasks(shown);
    const now = useNow(rows.some((r) => r.status === "running"));
    const { stop, unconfirmed } = useStop(refresh);
    const [plan, setPlan] = useState<StopAllPlan | null>(null);
    const [report, setReport] = useState("");
    const index = store.index.value;
    const runtime = services().tasksRuntime;
    const others = runtime ? otherRuntimeTasks(index, runtime) : false;
    const skew = skewOf(state);
    const toggle = (s: TaskStatusName) => setStatuses((cur) => { const n = new Set(cur); if (n.has(s)) n.delete(s); else n.add(s); return n; });
    const stopAll = async (p: StopAllPlan) => {
        setPlan(null);
        const cancel = services().cancelTask;
        if (!cancel) return;
        // Only the ids shown when the confirm opened, and of those only the ones the latest feed still has running.
        const go = stillRunning(p, rows);
        const answers = await Promise.all(go.map((t) => cancel(t.session, t.run, t.id).then((a) => a.confirmed, () => false)));
        setReport(stopAllReport(answers));
        refresh();
    };
    const empty = feedEmpty(state, "No background tasks.");
    const runningShown = shown.some((r) => r.status === "running");
    return (
        <main class="chat-main chat-settings chat-tasks" aria-label="Background tasks">
            <div class="view chat-sheet-scroll">
                <div class="chat-sheet-col">
                    <SheetHead title="Background tasks" back="Close" />
                    {state.kind !== "absent" ? (
                        <div class="task-tools">
                            <div class="task-filters" role="group" aria-label="Show tasks that are">
                                {TASK_STATUSES.map((s) => (
                                    <button type="button" class={`task-filter${statuses.has(s) ? " on" : ""}`} aria-pressed={statuses.has(s)} onClick={() => toggle(s)}>
                                        {s === "orphaned" ? NOT_CONFIRMED : s}
                                    </button>
                                ))}
                            </div>
                            <input type="search" class="task-find" placeholder="Filter by tool or text" aria-label="Filter tasks by tool or text"
                                value={text} onInput={(e) => setText((e.target as HTMLInputElement).value)} />
                            <button type="button" class="btn task-stop-all" disabled={!runningShown || !services().cancelTask}
                                onClick={() => setPlan(stopAllPlan(shown))}>Stop all running</button>
                        </div>
                    ) : null}
                    {report ? <p class="task-report" role="status">{report}</p> : null}
                    {others ? <p class="chat-set-lede task-others">{OTHER_RUNTIMES}</p> : null}
                    {empty ? <p class="chat-set-lede">{empty}</p>
                        : rows.length && !shown.length ? <p class="chat-set-lede">No tasks match.</p>
                        : groups.map((g) => {
                            const s = index.get(g.session as SessionKey);
                            const title = s ? (s.title || s.task || "Session") : g.title ?? "A session that is gone";
                            return (
                                <section class="task-group" key={g.session} aria-label={title}>
                                    <h2 class="task-group-head">
                                        {s ? <button type="button" class="chat-link" onClick={() => openSession(g.session)}>{truncate(title, 120)}</button>
                                            : <span class="task-gone">{truncate(title, 120)}</span>}
                                    </h2>
                                    <ul class="task-list">
                                        {g.rows.map((r) => <TaskRowView key={rowKey(r)} row={r} now={now} skewMs={skew} unconfirmed={unconfirmed.has(rowKey(r))}
                                            onStop={services().cancelTask ? stop : undefined} onOpenSession={s ? () => openSession(g.session) : undefined} />)}
                                    </ul>
                                </section>
                            );
                        })}
                </div>
            </div>
            {plan ? <StopAllConfirm plan={plan} onCancel={() => setPlan(null)} onGo={() => void stopAll(plan)} /> : null}
            <StopConfirm />
        </main>
    );
}

/** The one confirm "Stop all running" goes through: the count, and how many of them may reset Python. */
function StopAllConfirm({ plan, onCancel, onGo }: { plan: StopAllPlan; onCancel: () => void; onGo: () => void }) {
    const cancel = useRef<HTMLButtonElement>(null);
    const w = stopAllWords(plan);
    return (
        <Dialog onClose={onCancel} labelledBy="task-all-h" describedBy="task-all-p" alert initialFocus={cancel}>
            <h2 id="task-all-h">{w.title}</h2>
            {w.cost ? <p id="task-all-p">{w.cost}</p> : null}
            <div class="chat-dialog-actions">
                <button ref={cancel} class="btn" onClick={onCancel}>Cancel</button>
                <button class="btn primary" onClick={onGo}>Stop</button>
            </div>
        </Dialog>
    );
}

/** Open a listed session's view, closing the page over it; the router writes the address. Opens; never cancels. */
function openSession(key: string) {
    mainView.value = null;
    showSession(key as SessionKey);
}

/**
 * The session summary's tasks tab: this session's rows, with Stop, and no Stop all.
 * @gallery none needs a task feed installed; its rows are `TaskRowView`'s, and the `tasks-page` entry draws the same list
 */
export function TasksTab({ s }: { s: SessionSummary }) {
    const key = `${s.id.runtime}:${s.id.hash}`;
    const { state, refresh } = useTaskFeed();
    const rows = state.kind === "ready" ? state.feed.rows.filter((r) => r.owner.session === key) : [];
    const now = useNow(rows.some((r) => r.status === "running"));
    const { stop, unconfirmed } = useStop(refresh);
    const skew = skewOf(state);
    const empty = state.kind === "absent" ? "This runtime does not report background tasks."
        : state.kind === "ready" && !rows.length ? "No background tasks in this session." : null;
    return (
        <div class="sum-tasks">
            {empty ? <p class="sum-empty">{empty}</p> : (
                <ul class="task-list">
                    {rows.map((r) => <TaskRowView key={rowKey(r)} row={r} now={now} skewMs={skew} unconfirmed={unconfirmed.has(rowKey(r))}
                        onStop={services().cancelTask ? stop : undefined} />)}
                </ul>
            )}
            <StopConfirm />
        </div>
    );
}
