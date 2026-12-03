// task-fixture.ts — a typed background-task feed for the web build's demo and the gallery, until the worker's feed lands
// (the async lane's step 5): every status, every stop cost, both marks, a gone session with a task that survives it, a
// summary at the 120-character cap. Stop is a stub that records each call (docs/spec/CHAT_PAGE.md, "Background tasks").

import type { TaskFeed, TaskRow } from "./task-rows";

/** The longest summary the worker sends: 119 characters and the "…" it cuts with. */
export const SUMMARY_AT_CAP = `${"python3 -m pytest tests/ -x --maxfail=3 --durations=20 -k 'not slow and not network' --junitxml=out/report.xml --cov".padEnd(119, "x")}…`;

/**
 * The demo's rows on `runtime`, for the sessions it lists (`waiting`, `chat`) and one it no longer does. Sorted as the feed
 * sorts: by session, then newest start first.
 * @param now the demo's clock
 * @param keys the demo sessions to hang the rows on
 */
export function demoTaskRows(now: number, keys: { waiting: string; chat: string; gone: string }): TaskRow[] {
    const s = 1000, min = 60 * s;
    const owner = (session: string, run: string, step: number | null, gone = false, title: string | null = null) => ({ session, run, step, gone, title });
    const rows: TaskRow[] = [
        { id: "t1", kind: "sh", lifetime: "background", summary: "npm run build -- --watch", status: "running", startedMs: now - 3 * min, owner: owner(keys.waiting, "r2", 4), waiting: false, stopCost: "kills-process" },
        { id: "t2", kind: "python", lifetime: "overran", summary: "train the fare model on 40k rows", status: "running", startedMs: now - 5 * min, owner: owner(keys.waiting, "r2", 3), waiting: false, stopCost: "may-reset-python" },
        { id: "t3", kind: "fetch", lifetime: "overran", summary: "GET https://flights.example/api/fares?from=AMS&to=LIS", status: "done", startedMs: now - 6 * min, owner: owner(keys.waiting, "r2", 2), end: { ms: now - 6 * min + 4200, code: null }, waiting: true, stopCost: "aborts-request" },
        { id: "t4", kind: "exec", lifetime: "background", summary: SUMMARY_AT_CAP, status: "failed", startedMs: now - 7 * min, owner: owner(keys.waiting, "r2", 1), end: { ms: now - 7 * min + 61 * s, code: 2 }, waiting: false, stopCost: "stops-waiting" },
        { id: "t5", kind: "sh", lifetime: "survives", summary: "rsync -a ~/photos/ nas:/backup/photos/", status: "running", startedMs: now - 42 * min, owner: owner(keys.chat, "r1", null), waiting: false, stopCost: "kills-process" },
        { id: "t6", kind: "sh", lifetime: "background", summary: "tail -f /var/log/app.log", status: "cancelled", startedMs: now - 50 * min, owner: owner(keys.chat, "r1", 2), end: { ms: now - 49 * min, code: null }, waiting: false, stopCost: "kills-process" },
        { id: "t7", kind: "python", lifetime: "background", summary: "watch the queue and report every minute", status: "orphaned", startedMs: now - 55 * min, owner: owner(keys.chat, "r1", 1), waiting: false, stopCost: "may-reset-python" },
        { id: "t8", kind: "sh", lifetime: "survives", summary: "./serve.sh --port 8080", status: "running", startedMs: now - 3 * 60 * min, owner: owner(keys.gone, "r9", 6, true, "Local preview server"), waiting: false, stopCost: "kills-process" },
    ];
    return rows;
}

/**
 * Many rows over many sessions, for the gallery's long list and a scrolling page.
 * @param now the clock
 * @param n rows
 * @param sessions how many sessions they spread over
 */
export function manyTaskRows(now: number, n = 200, sessions = 12): TaskRow[] {
    const kinds: TaskRow["kind"][] = ["sh", "python", "exec", "fetch"];
    const statuses: TaskRow["status"][] = ["running", "done", "failed", "cancelled", "orphaned"];
    const costs: Record<TaskRow["kind"], TaskRow["stopCost"]> = { sh: "kills-process", python: "may-reset-python", exec: "stops-waiting", fetch: "aborts-request" };
    const rows: TaskRow[] = [];
    for (let i = 0; i < n; i++) {
        const k = kinds[i % kinds.length], st = statuses[i % statuses.length];
        const session = `laptop:${(0xa000 + (i % sessions)).toString(16)}0000`;
        rows.push({ id: `t${i + 1}`, kind: k, lifetime: i % 7 === 0 ? "survives" : i % 2 ? "overran" : "background", summary: `task ${i + 1}: ${k} work item`, status: st,
            startedMs: now - (i + 1) * 37_000, owner: { session, run: `r${i % 3}`, step: i % 5 ? i % 9 : null, gone: false, title: null },
            ...(st === "running" ? {} : { end: { ms: now - (i + 1) * 37_000 + 9000, code: st === "failed" ? 1 : null } }),
            waiting: i % 6 === 0, stopCost: costs[k] });
    }
    return rows.sort((a, b) => (a.owner.session < b.owner.session ? -1 : a.owner.session > b.owner.session ? 1 : b.startedMs - a.startedMs));
}

/** A fixture feed: what the list asks, what Stop calls, and each call recorded. */
export interface FixtureTaskService {
    runtime: string;
    list(): Promise<TaskFeed>;
    cancel(session: string, run: string, id: string): Promise<{ confirmed: boolean }>;
    /** every cancel, in order */
    calls: { session: string; run: string; id: string }[];
    /** the rows as they stand; a test may replace them */
    rows: TaskRow[];
    /** ids whose stop the runtime will not confirm */
    unconfirmed: Set<string>;
    /** how many times the list was asked */
    listed: number;
    /** the runtime's clock less this one's, for `at`: a skewed runtime */
    skewMs: number;
    /** while set, each list waits for it before answering: a request held in flight */
    hold: Promise<void> | null;
}

/**
 * A feed over `rows`: Stop marks a running row `cancelled` and confirms, or `orphaned` unconfirmed for an id in
 * `unconfirmed`, as the worker's table would.
 * @param runtime the runtime it answers for
 * @param rows the starting rows
 * @param clock the feed's clock
 */
export function fixtureTaskService(runtime: string, rows: TaskRow[], clock: () => number = Date.now): FixtureTaskService {
    const svc: FixtureTaskService = {
        runtime, rows, calls: [], unconfirmed: new Set(), listed: 0, skewMs: 0, hold: null,
        list: async () => { svc.listed++; if (svc.hold) await svc.hold; return { rows: svc.rows.map((r) => ({ ...r, owner: { ...r.owner } })), at: clock() + svc.skewMs }; },
        cancel: async (session, run, id) => {
            svc.calls.push({ session, run, id });
            const r = svc.rows.find((x) => x.owner.session === session && x.owner.run === run && x.id === id);
            if (!r || r.status !== "running") return { confirmed: false };
            const confirmed = !svc.unconfirmed.has(id);
            Object.assign(r, { status: confirmed ? "cancelled" : "orphaned" }, confirmed ? { end: { ms: clock(), code: null } } : {});
            return { confirmed };
        },
    };
    return svc;
}
