// sw-exec-task.ts — a worker-built run's isolated-world exec under its lease (docs/spec/ASYNC_CALLS.md, mode 1): attached
// until the lease, detached past it into a page-bound task that ends with its turn, and cancelled through the debugger.

// Only the isolated routes detach: the userScripts world and the CDP isolated world (sw-isolated-exec.ts). An exec in the
// page's world never does (the content relay's 120 s and `cdpEval`'s cap end it). A detached exec holds the debugger, runs
// in the page, and would start turns from a page script if it outlived its answer, so it ends with its turn (rule 4, not
// 4b): `settle` cancels it through `endTurnTasks` before the debugger is released, and a page change through
// `cancelPageTasks`.
//
// The cancel, from the measurements (scratch FINDINGS M1-M7, recorded in the spec): the Debugger domain is ARMED when the
// lease ends (enabled, breakpoints inactive), since an enable sent while the thread is busy answers only once it frees.
// A cancel pauses the thread and reads the OUTERMOST frame: ours (the call's `wml-exec-<tag>` sourceURL, or its CDP
// world's context) → `Runtime.terminateExecution`, resume, verify by a fresh evaluate; anyone else's → resume, never
// terminate; no pause → our script was idle at an await. Unarmed, nothing is ever sent: a terminate that is not answered
// lands on the next script on the thread, whoever's it is. Every verdict also refuses the script's further `ml.*` calls.

import { detachTask, type TaskExecutor, type TaskOutcome } from "./sw-tasks";
import { CDP_EXEC_CAP_MS, ensureDebuggerAttached, holdDebugger, touchDebugger } from "./sw-cdp";
import { recordRunLog } from "./sw-run-log";
import { runControllers, runInboxes } from "./sw-runs";
import { forModel } from "./sw-scrub";
import { shiftCuts, type RedactionCut } from "../secret-registry";
import { OUTPUT_CAP } from "../contract/contract-pointers";

// The figures, pure, so the prompt's lifetimes list reads them too (agent/exec-lease.ts); exported here as e3's rows name them.
import { EXEC_ARM_MS, EXEC_DETACHED_MAX_MS, EXEC_LEASE_MAX_MS, EXEC_LEASE_MS, EXEC_PAUSE_WAIT_MS, EXEC_TAIL_BYTES, EXEC_TERMINATE_MS } from "../agent/exec-lease";
export { EXEC_ARM_MS, EXEC_DETACHED_MAX_MS, EXEC_LEASE_MAX_MS, EXEC_LEASE_MS, EXEC_PAUSE_WAIT_MS, EXEC_TAIL_BYTES, EXEC_TERMINATE_MS };

/** The longest the turn's end waits for its exec tasks' cancels before the debugger is released anyway. */
export const EXEC_CANCEL_BOUND_MS = EXEC_PAUSE_WAIT_MS + 2 * EXEC_TERMINATE_MS + 500;   // state: fixed

const secs = (ms: number): string => `${Math.round(ms / 1000)} s`;

/** A cap as the model reads it: whole minutes when it is, else seconds. */
const capText = (ms: number): string => (ms % 60_000 === 0 ? `${ms / 60_000} min` : secs(ms));

/** What a cancel found: the script stopped; idle at an await (or the pause landed in the page's own code); a stop sent and
 *  not confirmed; or nothing could be sent (the domain was not armed), so it is only no longer awaited. */
export type ExecVerdict = "terminated" | "idle" | "not-confirmed" | "orphaned";

/**
 * What a cancel did, in words the model reads: a fact, never a promise.
 * @param v the verdict
 */
export function execCancelText(v: ExecVerdict): string {
    if (v === "terminated") return "It was stopped; the page's state is as the script left it.";
    if (v === "idle") return "It was not running code just then: its ml.* calls now fail; its own code (timers, listeners) may still run in the page.";
    if (v === "not-confirmed") return "A stop was sent and not confirmed: its ml.* calls now fail; it may still be running.";
    return "It is no longer awaited and its ml.* calls now fail; it may still be running.";
}

/** The note on a page's-world exec that was given `expect_ms`. */
export const EXEC_EXPECT_IGNORED_NOTE = "(expect_ms was ignored: this exec ran in the page's world, where a call does not detach.)";

/** What a worker-driven run's exec description gains: when it detaches, and that the page's world never does. */
export const EXEC_DETACH_DESC = `An exec in an isolated world that runs past expect_ms (or ${secs(EXEC_LEASE_MS)} without it) detaches into a task that ends when you answer; one in the page's world never detaches: the call ends within ${secs(CDP_EXEC_CAP_MS)}.`;

/** `expect_ms` on a worker-driven run's exec. */
export const EXEC_EXPECT_PARAM = `Your estimate of this script's run time in ms. Past it, or ${secs(EXEC_LEASE_MS)} without it, an isolated-world exec detaches into a task. At most ${secs(EXEC_LEASE_MAX_MS)}: a longer one counts as that. Ignored in the page's world.`;

/**
 * The text the tool call answers when its exec detaches: which of rule 2's cases it was, the task's id and how its result
 * arrives, and that it ends with the turn, on a page change, or at its cap.
 * @param id the task
 * @param leaseMs how long it ran attached
 * @param expectMs the model's own estimate, or null
 * @param tail its console so far, already cut and scrubbed ("" for none)
 * @param capMs its cap
 */
export function execDetachedText(id: string, leaseMs: number, expectMs: number | null, tail: string, capMs: number = EXEC_DETACHED_MAX_MS): string {
    const why = expectMs === null
        ? `no expect_ms was given, so the ${secs(leaseMs)} default applied and it is still running: estimate (expect_ms), investigate, or`
        : expectMs > EXEC_LEASE_MAX_MS
            ? `you expected ~${secs(expectMs)}, and an exec runs attached for at most ${secs(EXEC_LEASE_MAX_MS)}, so it is running as expected: wait for it, or`
            : `you expected ~${secs(expectMs)} and it is still running: investigate the stall, or`;
    return `Detached: exec detached as task ${id} after ${secs(leaseMs)}; ${why} use the task tool (await, tail, cancel). Its result arrives as a [task ${id} …] message. `
        + `It ends when you answer, so await it first if you need its result: if still running then, it is cancelled, as it is if the page navigates or the tab closes, and at ${capText(capMs)} at the latest.`
        + (tail ? `\nOutput so far:\n${tail}` : "");
}

/**
 * A task's text when its cap cancelled it.
 * @param id the task
 * @param v the cancel's verdict
 * @param capMs the cap
 */
export const execCapText = (id: string, v: ExecVerdict, capMs: number = EXEC_DETACHED_MAX_MS): string => `exec task ${id} was cancelled at the ${capText(capMs)} cap: ${execCancelText(v)}`;

/**
 * A worker-driven run's tools with exec's lease offered: `expect_ms`, and the description's sentence on detaching.
 * Applied beside `withExecWorld`, so a page-built run's model is told of neither.
 * @param tools the run's tools as the model is sent them
 */
export function withExecLease<T extends { name: string; description?: string; parameters?: unknown }>(tools: T[]): T[] {
    return tools.map((t) => {
        const params = t.parameters as { properties?: Record<string, unknown> } | undefined;
        if (t.name !== "exec" || !params?.properties || "expect_ms" in params.properties) return t;
        return { ...t, description: `${t.description ?? ""} ${EXEC_DETACH_DESC}`.trim(), parameters: { ...params, properties: { ...params.properties, expect_ms: { type: "number", description: EXEC_EXPECT_PARAM } } } };
    });
}

/**
 * The model's `expect_ms`, or null when it gave none it could mean: a positive finite number of ms.
 * @param v the argument
 */
export function execExpectMs(v: unknown): number | null {
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : null;
}

// --- the tail ---

/** The last characters of a detached exec's console, at most `cap`: what `task tail` reads. */
export class ExecTail {
    private text = "";
    constructor(private readonly cap = EXEC_TAIL_BYTES) {}
    /** Keep one chunk the stream showed. */
    push(chunk: string): void {
        this.text += chunk;
        if (this.text.length > this.cap) {
            let cut = this.text.slice(-this.cap);
            if ((cut.charCodeAt(0) & 0xFC00) === 0xDC00) cut = cut.slice(1);
            this.text = cut;
        }
    }
    /**
     * The last `lines` lines, cut to `cap` characters from the end, with a header that says so.
     * @param lines how many lines at most
     * @param cap characters at most
     */
    lines(lines: number, cap: number): string {
        if (!this.text) return "console: nothing printed yet";
        const all = this.text.split(/\r?\n/);
        if (all[all.length - 1] === "") all.pop();
        const kept = all.slice(-Math.max(1, Math.floor(lines) || 1));
        let body = kept.join("\n");
        if (body.length > cap) { body = body.slice(-cap); if ((body.charCodeAt(0) & 0xFC00) === 0xDC00) body = body.slice(1); body = `…${body}`; }
        return `console (${all.length > kept.length ? `last ${kept.length} lines` : `${kept.length} lines`} so far):\n${body}`;
    }
    /** Whether anything was printed. */
    get empty(): boolean { return !this.text; }
}

// --- the debugger side ---

type Send = (method: string, params?: { [key: string]: unknown }) => Promise<unknown>;
type Paused = { callFrames?: { url?: string; location?: { scriptId?: string } }[] };

/** One tab's Debugger domain, armed for its detached execs while any runs. */
interface TabArm {
    users: number;
    state: "arming" | "armed" | "off";
    armed: Promise<boolean>;
    /** Each parsed script's context and URL (`Debugger.scriptParsed`), by script id: how a paused frame is attributed. */
    scripts: Map<string, { ctx?: number; url?: string }>;
    /** Who takes the next `Debugger.paused`: a cancel waiting on its pause. With none, a pause is resumed at once. */
    onPaused: ((p: Paused) => void) | null;
    /** One cancel at a time on the tab: a second pause must not land while the first is read. */
    lock: Promise<unknown>;
    send: Send;
    drop: () => void;
}

const tabArms = new Map<number, TabArm>();   // state: plumbing — tab id → its armed Debugger domain, while a detached exec of it runs

/** Forget every armed tab: what a worker eviction does (the eviction test hook). */
export function dropExecTaskMemory(): void { for (const a of tabArms.values()) a.drop(); tabArms.clear(); }

/** An armed task's handle on its tab's domain. */
export interface ExecArm { armed: Promise<boolean>; disarm: () => void }

/**
 * Arm the tab's Debugger domain for a detached exec: attach (held, so the idle timer cannot detach it while the task runs),
 * enable the domain and set breakpoints inactive, so the page's own `debugger;` statements never pause (measured F4). Shared
 * by the tab's tasks; the last `disarm` disables it. An enable sent while the thread is busy is left pending (measured M7):
 * it arms the task when the thread frees, and the run's end detaches either way.
 * @param tabId the run's tab
 */
export function armExecTask(tabId: number): ExecArm {
    let a = tabArms.get(tabId);
    if (!a) {
        const target: chrome.debugger.Debuggee = { tabId };
        const send: Send = (method, params) => chrome.debugger.sendCommand(target, method, params) as Promise<unknown>;
        const scripts = new Map<string, { ctx?: number; url?: string }>();
        const release = holdDebugger(tabId);
        const onEvent = (src: chrome.debugger.Debuggee, method: string, params?: object) => {
            if (src.tabId !== tabId) return;
            if (method === "Debugger.scriptParsed") {
                const p = params as { scriptId?: string; executionContextId?: number; url?: string } | undefined;
                if (p?.scriptId) scripts.set(p.scriptId, { ctx: p.executionContextId, url: p.url });
                return;
            }
            if (method !== "Debugger.paused") return;
            const take = arm.onPaused;
            if (take) { arm.onPaused = null; take(params as Paused); } else void send("Debugger.resume").catch(() => {});
        };
        const onDetach = (src: chrome.debugger.Debuggee) => { if (src.tabId === tabId) arm.state = "off"; };
        const arm: TabArm = {
            users: 0, state: "arming", armed: Promise.resolve(false), scripts, onPaused: null, lock: Promise.resolve(), send,
            drop: () => { chrome.debugger.onEvent.removeListener(onEvent); chrome.debugger.onDetach.removeListener(onDetach); release(); },
        };
        chrome.debugger.onEvent.addListener(onEvent);
        chrome.debugger.onDetach.addListener(onDetach);
        arm.armed = (async () => {
            const at = await ensureDebuggerAttached(tabId).catch((e) => ({ error: String(e) }));
            if ("error" in at) { arm.state = "off"; return false; }
            try {
                await send("Debugger.enable");
                await send("Debugger.setBreakpointsActive", { active: false });
            } catch { arm.state = "off"; return false; }
            if (arm.state !== "arming") return false;
            // Disarmed while the enable was pending: nothing is left to arm for.
            if (tabArms.get(tabId) !== arm) { void send("Debugger.disable").catch(() => {}); arm.state = "off"; return false; }
            arm.state = "armed";
            return true;
        })();
        tabArms.set(tabId, (a = arm));
    }
    const mine = a;
    mine.users++;
    let done = false;
    return {
        armed: mine.armed,
        disarm: () => {
            if (done) return;
            done = true;
            if (--mine.users > 0) return;
            if (tabArms.get(tabId) === mine) tabArms.delete(tabId);
            if (mine.state === "armed") void mine.send("Debugger.disable").catch(() => {});
            mine.drop();
            touchDebugger(tabId);
        },
    };
}

/** What identifies a task's own frames: its sourceURL tag, and its CDP world's context when it runs in one. */
export interface ExecFrames { tag: string; contextId?: number }

/** The URL a call's wrapper script is given (`//# sourceURL=`), by its tag. */
export const execSourceUrl = (tag: string): string => `wml-exec-${tag}`;

const sleep = <T>(ms: number, v: T): Promise<T> => new Promise((r) => setTimeout(() => r(v), ms));

/**
 * Cancel a detached exec through its tab's armed domain: pause, and terminate only when the paused stack's OUTERMOST frame is
 * the task's own; resume either way; verify. Unarmed, nothing is sent at all: the verdict is "orphaned".
 * @param tabId the run's tab
 * @param task the task's frames
 * @returns the verdict and its text
 */
export async function cancelExecTask(tabId: number, task: ExecFrames): Promise<{ verdict: ExecVerdict; text: string }> {
    const a = tabArms.get(tabId);
    const verdict = !a || a.state !== "armed" ? "orphaned" : await (a.lock = a.lock.then(() => cancelArmed(a, task), () => cancelArmed(a, task))) as ExecVerdict;
    return { verdict, text: execCancelText(verdict) };
}

/** {@link cancelExecTask} on an armed tab, one at a time. */
async function cancelArmed(a: TabArm, task: ExecFrames): Promise<ExecVerdict> {
    if (a.state !== "armed") return "orphaned";
    const paused = new Promise<Paused>((r) => { a.onPaused = r; });
    try {
        try { await a.send("Debugger.pause"); } catch { return "orphaned"; }
        const p = await Promise.race([paused, sleep(EXEC_PAUSE_WAIT_MS, null)]);
        a.onPaused = null;
        if (!p) {
            // Nothing ran: our script is idle at an await. A pause still pending would land on whatever runs next, the page's
            // own script included, so it is taken back by disabling, and armed again for the tab's other tasks.
            await a.send("Debugger.disable").catch(() => {});
            if (a.users > 1) await a.send("Debugger.enable").then(() => a.send("Debugger.setBreakpointsActive", { active: false })).catch(() => { a.state = "off"; });
            else a.state = "off";
            return "idle";
        }
        const frames = p.callFrames ?? [];
        const outer = frames[frames.length - 1];
        const s = outer?.location?.scriptId ? a.scripts.get(outer.location.scriptId) : undefined;
        const url = s?.url || outer?.url;
        const mine = !!outer && (url === execSourceUrl(task.tag) || (task.contextId !== undefined && s?.ctx === task.contextId));
        if (!mine) {
            // The page's own code (or another task's): never terminated. Our script was not running.
            await a.send("Debugger.resume").catch(() => {});
            return "idle";
        }
        // A paused thread answers the terminate only once it resumes (measured F3): send, resume, then await it.
        const term = a.send("Runtime.terminateExecution").then(() => true, () => false);
        await a.send("Debugger.resume").catch(() => {});
        await Promise.race([term, sleep(EXEC_TERMINATE_MS, false)]);
        const ok = await Promise.race([
            a.send("Runtime.evaluate", { expression: "1", returnByValue: true }).then((r) => (r as { result?: { value?: unknown } })?.result?.value === 1, () => false),
            sleep(EXEC_TERMINATE_MS, false),
        ]);
        return ok ? "terminated" : "not-confirmed";
    } finally { a.onPaused = null; }
}

// --- the lease ---

/** What a leased exec's run is given: where its console goes, its served calls' guard, the inner-call clock, its tag. */
export interface ExecLeaseCtl {
    /** The live console, when the run streams tool output: kept for the tail, and passed on to the step while attached.
     *  Absent when it does not, so the call opens no channel it would not have opened (no messaging, no binding). */
    stream?: (text: string, ts?: number) => void;
    /** Wrap the call's server: once a cancel began, every served call (`ml.sh`, `ml.fs`, a pointer read) is refused. */
    guard: <A>(serve: (req: unknown) => Promise<A>) => (req: unknown) => Promise<A | { error: string }>;
    /** Run an inner call that has its own lease (`ml.sh`): its time is not charged to the exec's. */
    inner: <X>(f: () => Promise<X>) => Promise<X>;
    /** The call's sourceURL tag (`wml-exec-<tag>`). */
    tag: string;
    /** The CDP world's context, once created: its frames are the task's too. */
    onContext: (id: number) => void;
}

/** What the tool call answers once its exec detached: the spec's shape and the sentence the model reads. */
export interface ExecDetached { detached: { id: string; elapsedMs: number; tail: string; text: string; redactions?: RedactionCut[] } }

/**
 * Whether a verdict confirms the task ended as far as the model is concerned: stopped, or idle with its calls refused. A
 * stop sent and not confirmed, or nothing sent, leaves it `orphaned`.
 * @param v the verdict
 */
export const confirmedVerdict = (v: ExecVerdict): boolean => v === "terminated" || v === "idle";

/** What `task tail` answers for an exec whose run does not stream tool output: its console never reaches the worker. */
export const EXEC_TAIL_ABSENT = "Its console reaches the worker only while tool output streams, which is off in this run, so it cannot be read before it ends; await the task for its output.";

/** The sentence a cancelled exec's served call reads. */
const REFUSED = "This exec's task was cancelled, so its ml.* calls now fail.";

/** A fresh random tag for one call. */
const freshTag = (): string => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");

/** One leased exec. */
export interface LeasedExec<R> {
    runId: string;
    tabId: number;
    /** The tool call's step seq, for the run log. */
    seq?: number;
    /** The model's own estimate (`expect_ms`), or null: it replaces the lease. */
    expectMs: number | null;
    /** The route, for the run log. */
    how: "userScripts" | "cdp";
    /** The debugger may be used on the tab: always for the CDP world, for the userScripts world only with CDP on and its
     *  permission held. Without it the task is never armed, and its cancel is "orphaned". */
    canDebug: boolean;
    /** The step's live-output sink, while attached. */
    onStream?: (text: string, ts?: number) => void;
    /** Start the exec with the lease's controls. */
    run: (ctl: ExecLeaseCtl) => Promise<R>;
    /** The finished call as the task's outcome, through exec's own formatter. */
    late: (r: R) => TaskOutcome;
}

/**
 * Run an isolated exec under its lease: its result while attached, or past the lease the detached answer, the result
 * arriving later as a task. Time inside a served call with its own lease (`ml.sh`) is not charged. A Stop while attached
 * stops awaiting it as before; the turn's end cancels it once detached (`endTurnTasks`).
 * @param o the exec
 * @returns the result, or {@link ExecDetached}
 */
export function leaseExec<R>(o: LeasedExec<R>): Promise<R | ExecDetached> {
    const leaseMs = Math.min(o.expectMs ?? EXEC_LEASE_MS, EXEC_LEASE_MAX_MS);
    const tag = freshTag();
    const tail = new ExecTail();
    const t0 = Date.now();
    let innerMs = 0, innerOpen = 0, innerSince = 0;
    let detached = false, ended = false, cancelling = false;
    let contextId: number | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settleTask: ((x: { ok: R } | { err: unknown } | { cancelled: string; confirmed: boolean }) => void) | undefined;
    return new Promise<R | ExecDetached>((resolve, reject) => {
        const charged = (): number => Date.now() - t0 - innerMs - (innerOpen ? Date.now() - innerSince : 0);
        const check = (): void => {
            timer = undefined;
            if (ended || detached || innerOpen) return;
            // The turn already ended (a Stop while it ran attached): nothing would end a task made now, so it is only
            // awaited, as before the lease, and its result goes to the step that no longer waits.
            if (!runInboxes.has(o.runId)) return;
            const left = leaseMs - charged();
            if (left <= 0) void detach(); else timer = setTimeout(check, left);
        };
        const ctl: ExecLeaseCtl = {
            tag,
            ...(o.onStream ? { stream: (text: string, ts?: number) => { tail.push(text); if (!detached) o.onStream?.(text, ts); } } : {}),
            guard: (serve) => (req) => (cancelling ? Promise.resolve({ error: REFUSED }) : serve(req)),
            inner: async (f) => {
                if (innerOpen++ === 0) { innerSince = Date.now(); if (timer) { clearTimeout(timer); timer = undefined; } }
                try { return await f(); } finally { if (--innerOpen === 0) { innerMs += Date.now() - innerSince; check(); } }
            },
            onContext: (id) => { contextId = id; },
        };
        const detach = async (): Promise<void> => {
            detached = true;
            signal?.removeEventListener("abort", onAbort);
            const arm = o.canDebug ? armExecTask(o.tabId) : null;
            let capTimer: ReturnType<typeof setTimeout> | undefined;
            let cancel: Promise<{ verdict: ExecVerdict; text: string }> | undefined;
            const settled = new Promise<TaskOutcome>((done) => {
                settleTask = (x) => {
                    // A cancel the debugger did not confirm leaves the task orphaned: it may still be running (rule 3).
                    if ("cancelled" in x) { done({ status: x.confirmed ? "cancelled" : "orphaned", text: x.cancelled, result: null }); return; }
                    if ("err" in x) { done({ status: cancelling ? "cancelled" : "failed", text: `exec failed: ${(x.err as Error)?.message || String(x.err)}`, result: null }); return; }
                    done(o.late(x.ok));
                };
            });
            void settled.finally(() => { clearTimeout(capTimer); arm?.disarm(); });
            /** The cancel, once: every later ask gets the first one's answer. */
            const cancelOnce = (why: "asked" | "cap"): Promise<{ verdict: ExecVerdict; text: string }> => (cancel ??= (async () => {
                cancelling = true;
                const c = await cancelExecTask(o.tabId, { tag, ...(contextId !== undefined ? { contextId } : {}) });
                // A real result that came within the verify window wins (measured M5); an error then is the terminate's.
                if (!ended) settleTask?.({ cancelled: why === "cap" ? execCapText(id, c.verdict) : c.text, confirmed: confirmedVerdict(c.verdict) });
                recordRunLog(o.runId, { level: "warn", subsystem: "exec", kind: "cancelled", reason: c.verdict, ms: Date.now() - t0, detail: { id, why } });
                return c;
            })());
            const exec: TaskExecutor = {
                pageBound: true,   // it runs in the page's document
                turnBound: true,   // it holds the debugger: the turn's end cancels it (rule 4)
                cancel: async () => { const c = await cancelOnce("asked"); return { confirmed: confirmedVerdict(c.verdict), text: c.text }; },
                tail: (n) => (o.onStream ? tail.lines(n, OUTPUT_CAP.exec.default) : null),
                tailAbsent: EXEC_TAIL_ABSENT,
                settled,
            };
            const id = detachTask(o.runId, { tool: "exec", startedMs: t0, leaseMs, expectMs: o.expectMs, exec });
            capTimer = setTimeout(() => void cancelOnce("cap"), Math.max(0, EXEC_DETACHED_MAX_MS - (Date.now() - t0)));
            const armedNow = arm ? await Promise.race([arm.armed, sleep(EXEC_ARM_MS, false)]) : false;
            recordRunLog(o.runId, { subsystem: "exec", kind: "detached", reason: o.expectMs !== null ? "expected" : "default", ms: leaseMs, detail: { ...(o.seq !== undefined ? { seq: o.seq } : {}), id, leaseMs, ...(o.expectMs !== null ? { expectMs: o.expectMs } : {}), how: o.how, armed: armedNow } });
            const scrubbed = tail.empty ? null : await forModel(tail.lines(20, OUTPUT_CAP.exec.default));
            const shown = scrubbed?.text ?? "";
            const text = execDetachedText(id, leaseMs, o.expectMs, shown);
            const redactions = shiftCuts(scrubbed?.cuts, text.length - shown.length);
            resolve({ detached: { id, elapsedMs: Date.now() - t0, tail: shown, text, ...(redactions.length ? { redactions } : {}) } });
        };
        timer = setTimeout(check, leaseMs);
        // A Stop while it runs attached: it never becomes a task (the turn is over, `check`), and its served calls are
        // refused from then on. Nothing is sent to the page: the domain is armed only at the detach.
        const signal = runControllers.get(o.runId)?.signal;
        const onAbort = (): void => { if (!detached) cancelling = true; };
        signal?.addEventListener("abort", onAbort, { once: true });
        let call: Promise<R>;
        try { call = o.run(ctl); } catch (e) { call = Promise.reject(e); }
        call.then((r) => ({ ok: r }), (err) => ({ err })).then((x) => {
            if (timer) clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            if (!detached) { ended = true; if ("ok" in x) resolve(x.ok); else reject(x.err); return; }
            // Detached: a cancel under way keeps its verdict unless the script really returned (a terminated script's call
            // ends in an error, or in nothing at all).
            if (cancelling && ("err" in x || o.late(x.ok).status !== "done")) return;
            ended = true;
            settleTask?.(x);
        });
    });
}
