// sw-python-task.ts — a worker-hosted run's python_exec cell under its lease (docs/spec/ASYNC_CALLS.md, mode 1): attached
// until the lease, detached into a task past it, cancelled by its interrupt, and the run's kernel locked while it runs.

// The executor half of the task table (sw-tasks.ts) for Python, as sw-shell-call.ts is for `ml.sh`. The lease starts when
// the cell does (`PY_STARTED`), never while it waits for its runtime or its turn. Past it the tool call answers
// "detached" and the cell runs on in the offscreen document under the detached ceiling, its output kept there for `task
// tail`; when it ends, its result goes through python_exec's own formatter (the output cap, the pointer) and arrives as a
// task. A cancel is the cell's interrupt first and its sandbox's kill only when the interrupt does not land, and says
// which; a Stop of the run cancels an attached cell the same way.

import { detachTask, SIGN_IN_HINT, type TaskRehydrator, type TaskOutcome, type TailAnswer, type TaskExecutor } from "./sw-tasks";
import { cancelPyCell, heldPyResult, onPyCellStarted, PY_RESULT_LOST, tailPyCell } from "./sw-python";
import { plainPyOutcome } from "./sw-python-late";
import { recordRunLog } from "./sw-run-log";
import { runControllers } from "./sw-runs";
import { forModel } from "./sw-scrub";
import { shiftCuts, type RedactionCut } from "../secret-registry";
import { storeText } from "./sw-values";
import { clampDetachedMs, PY_DETACHED_MAX_MS, PY_INTERRUPT_KILL_MS, PY_LEASE_MAX_MS, PY_LEASE_MS, type CellCancel, type CellCancelAnswer } from "../python/py-lease";
import { OUTPUT_CAP } from "../contract/contract-pointers";
import { ASKED_TAIL_CHARS } from "../shell/sh-tail";

/** What the tool call answers once its cell has detached: the spec's tool shape (`{ status: "detached", id, elapsed_ms,
 *  tail }`), and the sentence the model reads. */
export interface PyDetached { detached: { id: string; elapsedMs: number; tail: string; text: string; redactions?: RedactionCut[] } }

/** The run's cell that is running detached, by run: the kernel is locked while it runs, into the next turns. */
const detachedCells = new Map<string, string>();   // state: plumbing — run id → the task id of its detached cell, until it ends (across turns)

/** Forget which runs' kernels are locked: what a worker eviction does (the eviction test hook). */
export function dropPyTaskMemory(): void { detachedCells.clear(); }

/**
 * The sentence a second python_exec reads while the run's detached cell still runs (the kernel lock), or null.
 * @param runId the run
 */
export function pyKernelBusy(runId: string): string | null {
    const id = detachedCells.get(runId);
    return id ? `busy: task ${id} is still running in this run's Python; await or cancel it first (the task tool).` : null;
}

const secs = (ms: number): string => `${Math.round(ms / 1000)} s`;

/** The sentence for a cap, as the model reads it: whole minutes when it is, else seconds. */
const capText = (ms: number): string => (ms % 60_000 === 0 ? `${ms / 60_000} min` : secs(ms));

/**
 * What a cancel did, in words: a fact, never a promise. A kill names WHY the interrupt did not end the cell only when
 * the sandbox reported one (`CellCancelWhy`): the interpreter never looked at the interrupt (a C call held the thread),
 * the helper read it and the cell kept running (it caught KeyboardInterrupt, or handles SIGINT itself — the flag cannot
 * tell those apart), or there was no channel to write. A bare "killed" names no cause, because the sandbox said none.
 * @param a the sandbox's answer
 */
export function pyCancelText(a: CellCancel | CellCancelAnswer): string {
    const how = typeof a === "string" ? a : a.how, why = typeof a === "string" ? undefined : a.why;
    if (how === "interrupted") return "interrupted (KeyboardInterrupt); its names are kept.";
    if (how !== "killed") return "it had already ended.";
    if (why === "unread") return `it did not stop within ${secs(PY_INTERRUPT_KILL_MS)} of its interrupt (the interpreter never reached it: a C call held the thread), so the sandbox was terminated; this run's names are lost.`;
    if (why === "kept-running") return "it took the interrupt and kept running (the cell caught KeyboardInterrupt, or handles SIGINT itself), so the sandbox was terminated; this run's names are lost.";
    if (why === "no-channel") return "the sandbox has no way to interrupt a cell, so it was terminated; this run's names are lost.";
    return `it did not stop within ${secs(PY_INTERRUPT_KILL_MS)} of its interrupt, so the sandbox was terminated; this run's names are lost.`;
}

/**
 * The text the tool call answers when its cell detaches: which of rule 2's two cases it was (or that the lease's cap,
 * not the estimate, detached it), the task's id and how its
 * result arrives, that it runs on after the answer, and the ceiling the sandbox holds it to.
 * @param id the task
 * @param leaseMs how long it ran attached
 * @param expectMs the model's own estimate, or null
 * @param tail its output so far, already cut and scrubbed ("" for none)
 * @param capMs the cap the sandbox holds it to: the person's `detachedTaskMaxMin`, as the offscreen document applies it (default the ceiling)
 */
export function pyDetachedText(id: string, leaseMs: number, expectMs: number | null, tail: string, capMs: number = PY_DETACHED_MAX_MS): string {
    const why = expectMs === null
        ? `no expect_ms was given, so the ${secs(leaseMs)} default applied and it is still running: estimate (expect_ms), investigate, or`
        : expectMs > PY_LEASE_MAX_MS
            ? `you expected ~${secs(expectMs)}, and a cell runs attached for at most ${secs(PY_LEASE_MAX_MS)}, so it is running as expected: wait for it, or`
            : `you expected ~${secs(expectMs)} and it is still running: investigate the stall, or`;
    return `Detached: python_exec detached as task ${id} after ${secs(leaseMs)}; ${why} use the task tool (await, tail, cancel). Its result arrives as a [task ${id} …] message. `
        + `It keeps running after your answer until it finishes or is cancelled, and the sandbox ends it at ${capText(capMs)}; a result that comes after your answer is read at the start of the next turn. Until it is done or cancelled, another python_exec in this run is refused. ${SIGN_IN_HINT}`
        + (tail ? `\nOutput so far:\n${tail}` : "");
}

/**
 * The last `lines` lines of a cell's kept output, cut to `cap` characters from the end, with a header that says so.
 * @param ring what the offscreen document kept
 * @param lines how many lines at most
 * @param cap characters at most
 */
export function pyTailText(ring: string, lines: number, cap: number): { text: string; whole: string; cut: boolean } {
    if (!ring) return { text: "stdout: nothing printed yet", whole: "stdout: nothing printed yet", cut: false };
    const all = ring.split(/\r?\n/);
    if (all[all.length - 1] === "") all.pop();
    const kept = all.slice(-Math.max(1, Math.floor(lines) || 1));
    let body = kept.join("\n");
    const cut = body.length > cap;
    if (cut) { body = body.slice(-cap); if ((body.charCodeAt(0) & 0xFC00) === 0xDC00) body = body.slice(1); body = `…${body}`; }
    const head = `stdout (${all.length > kept.length ? `last ${kept.length} lines` : `${kept.length} lines`} so far)`;
    return { text: `${head}:\n${body}`, whole: `${head}:\n${all.join("\n")}`, cut };
}

/**
 * Lock the run's kernel for a detached cell until it settles (`pyKernelBusy`).
 * @param runId the run
 * @param task the task's id
 * @param settled settles when the cell ends
 * @returns a function that frees the lock now
 */
function holdKernel(runId: string, task: string, settled: Promise<unknown>): () => void {
    detachedCells.set(runId, task);
    const release = () => { if (detachedCells.get(runId) === task) detachedCells.delete(runId); };
    void settled.finally(release);
    return release;
}

/**
 * A cell's `tail`, for its task: the offscreen document's kept output, cut like the cell's own and, when asked for and
 * cut, the whole of it stored for a pointer.
 * @param cell the cell's id
 */
function pyTail(cell: string): TaskExecutor["tail"] {
    return async (n, asked): Promise<string | TailAnswer | null> => {
        const ring = await tailPyCell(cell);
        if (ring === null) return "It has just ended; its result arrives on its own.";
        const d = pyTailText(ring, n, asked ? ASKED_TAIL_CHARS : OUTPUT_CAP.exec.default);
        if (!asked || !ring) return d.text;
        if (!d.cut) return { text: d.text };
        const whole = (await forModel(d.whole)).text;
        const value = await storeText(whole, `task tail ${cell}`).catch(() => undefined);
        return value ? { text: d.text, value, chars: whole.length } : { text: d.text };
    };
}

// A stored running row of a cell, read back by a worker started since it detached (sw-tasks.ts `hydrateTasks`, which imports this when it needs it): attached to
// the same cell by its id, the kernel locked again, and settled by the cell's own end message (sw-python.ts `pythonDone`).
export const rehydratePyTask: TaskRehydrator = (runId, row) => {
    if (row.ref?.kind !== "py") return null;
    const cell = row.ref.cell;
    let cancelled: CellCancelAnswer | null = null;
    let settle!: (o: TaskOutcome) => void;
    const settled = new Promise<TaskOutcome>((done) => {
        settle = (out) => done(cancelled ? { ...out, status: "cancelled", text: `${pyCancelText(cancelled)} ${out.text}` } : out);
    });
    const release = holdKernel(runId, row.id, settled);
    return { settle, exec: {
        pageBound: false,   // runs in the offscreen document
        // The cell has ended once its cancel is answered, so the kernel is free even before its end message settles the row.
        cancel: async () => { const answer = await cancelPyCell(cell); if (answer.how !== "ended") cancelled = answer; release(); return { confirmed: true, text: pyCancelText(answer) }; },
        tail: pyTail(cell), tailAbsent: "", settled,
    } };
};

/**
 * Whether a stored running cell outlived the gap, asked once before it is attached again: null while the offscreen document
 * still runs it, else its outcome. A cell that ended while no worker listened sent its `PY_DONE` to nobody, so nothing else
 * would settle the row. The tail is asked first: a cell that ends after it answers sends its `PY_DONE` to this worker.
 * @param cell the cell's id
 * @returns null (running), or the outcome: the held result formatted plainly, or (`lost`) a failure saying it is gone
 */
export async function probePyCell(cell: string): Promise<{ outcome: TaskOutcome; lost: boolean } | null> {
    if (await tailPyCell(cell) !== null) return null;
    const held = await heldPyResult(cell);
    return held === null ? { outcome: { status: "failed", result: null, text: PY_RESULT_LOST }, lost: true } : { outcome: plainPyOutcome(held), lost: false };
}

/** What runs one leased cell. */
export interface LeasedCell<R> {
    runId: string;
    /** The cell's id, as its PY_RUN carried it. */
    cell: string;
    /** The tool call's step seq, for the run log, when the run gave one. */
    seq?: number;
    /** The model's own estimate (`expect_ms`), or null: it replaces the lease. */
    expectMs: number | null;
    /** The cap the cell's PY_RUN carried (the person's `detachedTaskMaxMin`, in ms), for the detached text. Absent: the ceiling. */
    detachedMaxMs?: number;
    /** The cell's run in the sandbox, already sent. */
    call: Promise<R>;
    /** Stop live output reaching the step, once it has detached. */
    onDetach?: () => void;
    /** The result as the task's outcome, through the tool's own formatter. */
    late: (r: R) => Promise<TaskOutcome>;
}

/**
 * Run a leased cell: its result while attached, or, past the lease, the detached answer, its result arriving later as a
 * task. A Stop of the run interrupts it while it is attached; once detached it is the task's to cancel (the `task` tool), and neither a Stop nor the turn's end does.
 * @param o the cell
 * @returns the result, or {@link PyDetached}
 */
export function leaseCell<R>(o: LeasedCell<R>): Promise<R | PyDetached> {
    // Never past half the cap: a lease at the cap would never detach, the sandbox kills the cell when the cap ends.
    const capMs = o.detachedMaxMs ?? PY_DETACHED_MAX_MS;
    const leaseMs = Math.min(o.expectMs ?? PY_LEASE_MS, PY_LEASE_MAX_MS, Math.floor(capMs / 2));
    return new Promise<R | PyDetached>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let settleTask: ((r: { ok: R } | { err: unknown }) => void) | undefined;
        let cancelled: CellCancelAnswer | null = null;
        const signal = runControllers.get(o.runId)?.signal;
        // A Stop while the cell is attached: its interrupt (the tool call then answers with the KeyboardInterrupt). The
        // listener is removed when it detaches: a detached cell is the turn end's to cancel.
        const onAbort = () => { void cancelPyCell(o.cell); };
        signal?.addEventListener("abort", onAbort, { once: true });
        const forget = onPyCellStarted(o.cell, () => {
            const startedMs = Date.now();
            timer = setTimeout(() => void detach(startedMs), leaseMs);
        });
        const detach = async (startedMs: number) => {
            signal?.removeEventListener("abort", onAbort);
            const settled = new Promise<TaskOutcome>((done) => {
                settleTask = (x) => {
                    if ("err" in x) { done({ status: cancelled ? "cancelled" : "failed", text: `python_exec failed: ${(x.err as Error)?.message || String(x.err)}`, result: null }); return; }
                    o.late(x.ok).then((out) => done(cancelled ? { ...out, status: "cancelled", text: `${pyCancelText(cancelled)} ${out.text}` } : out),
                        (e) => done({ status: "failed", text: `python_exec failed: ${(e as Error)?.message || String(e)}`, result: null }));
                };
            });
            const task = detachTask(o.runId, { tool: "python_exec", startedMs, leaseMs, expectMs: o.expectMs, ref: { kind: "py", cell: o.cell, capMs: clampDetachedMs(capMs) }, exec: {
                pageBound: false,   // runs in the offscreen document
                cancel: async () => { const answer = await cancelPyCell(o.cell); if (answer.how !== "ended") cancelled = answer; return { confirmed: true, text: pyCancelText(answer) }; },
                tail: pyTail(o.cell),
                tailAbsent: "", settled,
            } });
            holdKernel(o.runId, task, settled);
            o.onDetach?.();
            recordRunLog(o.runId, { subsystem: "python", kind: "detached", reason: o.expectMs !== null ? "expected" : "default", ms: leaseMs, detail: { ...(o.seq !== undefined ? { seq: o.seq } : {}), id: task, leaseMs, ...(o.expectMs !== null ? { expectMs: o.expectMs } : {}) } });
            const ring = await tailPyCell(o.cell).catch(() => null);
            const scrubbed = ring ? await forModel(pyTailText(ring, 20, OUTPUT_CAP.exec.default).text) : null;
            const tail = scrubbed?.text ?? "";
            const text = pyDetachedText(task, leaseMs, o.expectMs, tail, capMs);
            // The tail ends the text, so its cuts move by what comes before it (SECRET_HANDLES.md, "Cuts made inside a tool").
            const redactions = shiftCuts(scrubbed?.cuts, text.length - tail.length);
            resolve({ detached: { id: task, elapsedMs: Date.now() - startedMs, tail, text, ...(redactions.length ? { redactions } : {}) } });
        };
        o.call.then((r) => ({ ok: r }), (err) => ({ err })).then((x) => {
            clearTimeout(timer);
            forget();
            signal?.removeEventListener("abort", onAbort);
            if (settleTask) { settleTask(x as { ok: R } | { err: unknown }); return; }
            if ("ok" in x) resolve(x.ok as R); else reject(x.err);
        });
    });
}
