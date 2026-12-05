// Debug-event reducer — the state-aggregation layer of the sidebar. injected.js pushes a one-way
// MlDebugEvent stream (over window.postMessage) and onDebug folds each event into the session model
// (sessionMap + the rev signal): agent runs, chat turns, cross-page replay ordering (the orphan
// queue), mid-run steers, live streaming. It also owns the lazy utility-model TITLE + per-task BLOCK
// summaries and the run-block segmentation (buildRunBlocks). Pure logic, no JSX — extracted from app.tsx.
import { sessionMap, rev, config, sidebarOpen, backendError, unreachableIfNothingSaysOtherwise, noteAside } from "./store";
import type { Session, Status, Turn, AgentStep } from "./store";
import { backgroundOf, type MlDebugEvent, type SiteRunEvent } from "../contract/contract-debug";
import { WORKER_ONLY_KINDS } from "../event-admission";
import { isBackendUnreachable } from "../contract/contract-server";
import { services } from "./services";
import { truncate, lastUser, rollupStatus } from "./format";
import { cleanTitle, titleMessages } from "../session/session-title";

// The highest (cumulative) step number seen so far — the position a say()/answer arriving NOW belongs at,
// so the chat log interleaves user messages + answers with the turn step-groups in order.
//
// A LOOP rather than `Math.max(0, ...steps.map(…))`: spreading an array into a call passes one argument per element,
// and past roughly 125,000 of them V8 throws `RangeError: Maximum call stack size exceeded` — so the old spelling
// turned a long session from slow into broken, at a size a transcript can reach.
export const maxSessionStep = (s: Session): number => {
    let max = 0;
    for (const x of s.steps || []) if ((x.step || 0) > max) max = x.step || 0;
    return max;
};

// --- replaying many events at once -----------------------------------------
// Everything below exists for ONE caller: `ChatStore.applyEarlier`, which rebuilds a session from every event held
// after paging its history back. The reducer is written for events arriving one at a time, and two things it does
// per step are O(steps) each — finding an existing row by `seq`, and copying the array to append. One at a time
// those are nothing; over a replay they are the whole cost, and a 25,600-event session took 1.2 seconds to rebuild.
//
// Inside a batch the same reducer writes into ONE array per session and finds a row by an index. The array is a copy
// taken at the batch's first write, so it is private to the batch: whoever held the previous one never sees it grow,
// and the session's `steps` changes identity exactly once, which is what a single event would have done too. Nothing
// renders in between (`rev` is bumped once, by the caller, afterwards). Outside a batch nothing here runs and the
// reducer is unchanged.

let batching = false;
/** The array this batch is writing into for each session it has touched: see above for why it is a copy. */
const batchOwn = new Map<Session, AgentStep[]>();
/** Each batched session's `seq` → index into those steps, built once from what it already held. */
const batchSeq = new Map<Session, Map<number, number>>();

/**
 * Run `fill` as one pass over a session's history, instead of as a stream of separate events.
 *
 * The caller still bumps `rev` itself afterwards, exactly as it would have; this only changes what the work costs.
 */
export function batchReduce(fill: () => void): void {
    if (batching) return void fill();   // already inside one: the outer call owns the arrays and the clean-up
    batching = true;
    try {
        fill();
    } finally {
        batching = false;
        batchOwn.clear();
        batchSeq.clear();
    }
}

/** The steps array this batch owns for a session, copied from what it held the first time it is asked for. */
function batchSteps(s: Session): AgentStep[] {
    let arr = batchOwn.get(s);
    if (!arr) { arr = (s.steps || []).slice(); batchOwn.set(s, arr); s.steps = arr; }
    return arr;
}

/** Where a step with this `seq` sits, through the batch's index. The index is VERIFIED against the array before it
 *  is trusted, so anything that rewrote `steps` from outside the reducer costs a rebuild rather than a wrong row. */
function batchStepAt(s: Session, seq: number): number {
    const steps = s.steps || [];
    let at = batchSeq.get(s);
    const hit = at?.get(seq);
    if (at && (hit == null || steps[hit]?.seq === seq)) return hit ?? -1;
    at = new Map<number, number>();
    for (let i = 0; i < steps.length; i++) { const q = steps[i].seq; if (q != null) at.set(q, i); }
    batchSeq.set(s, at);
    return at.get(seq) ?? -1;
}

// Agent step/result events whose `agent` START hasn't arrived yet. On a cross-page re-adopt the REPLAY sends
// the start first, but a live agent-result can momentarily beat it onto the fresh document — dropping it lost a
// finished run's answer. We QUEUE such orphans by hash and drain them when the start lands. Crucially we do NOT
// manufacture a session from an orphan: a truly stray event (e.g. a DevTools ring-buffer that evicted an old
// run's start) would otherwise leave a headless "(no prompt)" phantom stuck on screen forever.
const orphanAgentEvents = new Map<string, MlDebugEvent[]>();
const ORPHAN_CAP = 400;   // per-hash bound so a stray hash spamming events can't grow unbounded
// Steer ids the agent has DRAINED ("seen"). Its agent-say-seen may arrive BEFORE the agent-say bubble
// (cross-page replay reorders), so remembering the id here lets a later bubble render pre-marked — the
// same order-independence the orphan queue gives steps. Bounded so a rogue stream can't grow it forever.
const steerSeen = new Set<string>();
const STEER_SEEN_CAP = 2000;
function markSteerSeen(id: string): void { if (steerSeen.size < STEER_SEEN_CAP) steerSeen.add(id); }
function queueOrphan(key: string, ev: MlDebugEvent): void {
    let q = orphanAgentEvents.get(key);
    if (!q) { q = []; orphanAgentEvents.set(key, q); }
    if (q.length < ORPHAN_CAP) q.push(ev);
}
function drainOrphans(key: string, runtime?: string): void {
    const q = orphanAgentEvents.get(key);
    if (!q) return;
    orphanAgentEvents.delete(key);   // delete BEFORE replaying so the drained events find the session, not re-queue
    for (const oev of q) onDebug(oev, runtime);
}

/**
 * Forget everything reduced for one session: its model AND the events parked waiting for its start. Clearing only
 * `sessionMap` leaves those parked events behind, and a later replay then drains them first, out of order. Also: is a
 * session's start what everything else is waiting for? {@link awaitingStart} says.
 */
export function forgetSessionReduced(key: string): void {
    sessionMap.delete(key);
    orphanAgentEvents.delete(key);
}

/** Events are parked for this session because its start has not arrived: a transcript that would show nothing. */
export function awaitingStart(key: string): boolean {
    return !sessionMap.has(key) && !!orphanAgentEvents.get(key)?.length;
}

/**
 * Mark a start card's ask expired: the worker no longer holds it (it restarted, or the ask ran out), so the card says so
 * rather than waiting on an answer nothing will take.
 * @param requestId the ask
 */
export function expireStartAsk(requestId: string): void {
    for (const s of sessionMap.values()) {
        if (s.startAsk?.ask.requestId !== requestId || s.startAsk.outcome) continue;
        s.startAsk = { ...s.startAsk, outcome: "expired" };
        if (s.startAsk.askOnly) { s.status = "err"; s.ended = true; s.cancelled = true; s.summary = ""; }
        rev.value++;
    }
}

/**
 * The worker's notices about a SITE's agent (contract-debug.ts `SiteRunEvent`). The shell and the panel pass these
 * only when they came from the worker (event-admission.ts `WORKER_ONLY_KINDS`). A start card makes a session of its own
 * when the run has none yet (an off-mode start, before anything ran); the rest wait for the run's start like a step.
 * @param ev the notice
 * @param key the session's key
 * @param runtime the runtime, for a client that reduces several
 */
function onSiteRunEvent(ev: SiteRunEvent, key: string, runtime?: string): void {
    let s = sessionMap.get(key);
    if (ev.kind === "agent-start-ask") {
        if (!s) {
            s = { hash: key, ...(runtime ? { runtime } : {}), model: ev.ask.model, tag: "session", kind: "agent", createdTs: ev.ts, lastTs: ev.ts, status: "pending",
                turns: [], steps: [], task: ev.ask.task, maxSteps: ev.ask.budget, site: ev.ask.origin,
                config: { system: null, model: ev.ask.model, think: null, schema: false, toolIds: null, maxTokens: null, save: false } } as import("./store").Session;
            sessionMap.set(key, s);
            s.startAsk = { ask: ev.ask, ts: ev.ts, askOnly: true };
        } else s.startAsk = { ask: ev.ask, ts: ev.ts };
        s.site = ev.ask.origin; s.lastTs = Math.max(s.lastTs, ev.ts); rev.value++;
        return;
    }
    if (ev.kind === "agent-start-decided") {
        if (!s?.startAsk || s.startAsk.ask.requestId !== ev.requestId) return;
        // A refused start that made its own session leaves nothing behind; an expired one says so until dismissed.
        if (ev.outcome === "denied" && s.startAsk.askOnly) { sessionMap.delete(key); rev.value++; return; }
        s.startAsk = { ...s.startAsk, outcome: ev.outcome };
        if (s.startAsk.askOnly && ev.outcome === "expired") { s.status = "err"; s.ended = true; s.cancelled = true; s.summary = ""; }
        s.lastTs = Math.max(s.lastTs, ev.ts); rev.value++;
        return;
    }
    if (!s) { queueOrphan(key, ev as unknown as MlDebugEvent); return; }
    if (ev.kind === "agent-site") s.site = ev.site;
    else if (ev.kind === "agent-person") s.person = true;
    else if (ev.kind === "agent-site-say") {
        const seen = !!(ev.sayId && steerSeen.has(ev.sayId));
        s.says = [...(s.says || []), { text: ev.text, ts: ev.ts, atStep: maxSessionStep(s), id: ev.sayId, seen, site: ev.site }];
        s.status = "pending"; s.ended = false; s.siteWait = undefined;
    } else if (ev.kind === "agent-task-say") {
        // A detached call's result, as the model read it: on the turn's list of says so it is drawn in order, as the
        // task's. It starts nothing: the run was already running when the inbox carried it.
        s.says = [...(s.says || []), { text: ev.text, ts: ev.ts, atStep: maxSessionStep(s), seen: true, task: ev.task, taskEnd: { status: ev.status, ms: ev.ms, code: ev.code ?? null } }];
    } else if (ev.kind === "agent-tasks") {
        // A live notice of the run's task counts: replaces what was held, and null clears it. Not part of the history.
        const b = ev.background;
        const held = backgroundOf(b ? { running: b.running, waiting: b.waiting } : null);   // the card holds counts only
        if (held) s.background = held; else delete s.background;
        rev.value++;
        return;
    } else if (ev.kind === "agent-wait") s.siteWait = { prompt: ev.prompt, site: ev.site, ts: ev.ts };
    else if (ev.kind === "agent-note") s.notes = [...(s.notes || []), { text: ev.text, ts: ev.ts, atStep: maxSessionStep(s) }];
    s.lastTs = Math.max(s.lastTs, ev.ts); rev.value++;
}

/** THE REDUCER: one `__mlDebug` event → the session model the whole panel reads. Must CONVERGE whatever
 *  the order — a cross-page run's replay and its live fan arrive interleaved — so it patches by `seq`
 *  rather than appending, and never recreates or re-seals a session it has already seen. */
export function onDebug(input: MlDebugEvent | SiteRunEvent, runtime?: string): void {
    // WHICH SESSION. The sidebar reduces one browser's sessions, so a session is its bare hash. A client that
    // reduces several RUNTIMES' events (the chat page, docs/spec/SESSION_CONTRACT.md) passes the runtime, and the
    // session's key becomes `runtime:hash`: hashes are unique only within a runtime, and every map keyed by a
    // session (steps, asides, decided gates, summaries) then keeps two runtimes apart without knowing about them.
    const key = runtime ? `${runtime}:${input.session.hash}` : input.session.hash;
    if (WORKER_ONLY_KINDS.has(input.kind as SiteRunEvent["kind"])) { onSiteRunEvent(input as SiteRunEvent, key, runtime); return; }
    const ev = input as MlDebugEvent;
    // --- ml.agent runs (own session kind) ---
    if (ev.kind === "agent") {
        const prev = sessionMap.get(key);
        if (prev?.startAsk?.askOnly) prev.startAsk = { ...prev.startAsk, askOnly: false };
        // A cross-page re-adopt REPLAYS this start event. If the session already exists — from the run's first
        // life, OR because a live agent-step/agent-result raced ahead of the replay onto the fresh document —
        // do NOT recreate it: that would wipe the steps/answer/ended state the live events populated, leaving a
        // finished run stuck "running" with no answer (the cross-DOMAIN "completed but still running" bug).
        // Refresh identity fields only; never clear steps/answers/status.
        if (prev && prev.kind === "agent") {
            prev.model = ev.model ?? prev.model;
            prev.task = prev.task ?? ev.task;
            prev.taskImages = prev.taskImages ?? ev.images;
            prev.taskDisplay = prev.taskDisplay ?? ev.display;
            prev.maxSteps = ev.maxSteps ?? prev.maxSteps;
            prev.agentConfig = ev.config ?? prev.agentConfig;
            if (ev.resumed) prev.resumed = true;
            prev.lastTs = Math.max(prev.lastTs, ev.ts);
            drainOrphans(key, runtime);
            rev.value++; return;
        }
        sessionMap.set(key, {
            hash: key, ...(runtime ? { runtime } : {}), model: ev.model, tag: "session", kind: "agent",
            createdTs: ev.ts, lastTs: ev.ts, status: "pending", turns: [], steps: [], task: ev.task, taskImages: ev.images, ...(ev.display ? { taskDisplay: ev.display } : {}), pageUrl: ev.pageUrl, pageTitle: ev.pageTitle, maxSteps: ev.maxSteps, agentConfig: ev.config, resumed: ev.resumed,
            config: { system: null, model: ev.model, think: null, schema: false, toolIds: null, maxTokens: null, save: false },
        });
        drainOrphans(key, runtime);   // apply any step/result that raced ahead of this start (cross-page replay)
        rev.value++; return;
    }
    if (ev.kind === "agent-step") {
        const s = sessionMap.get(key);
        if (!s) { queueOrphan(key, ev); return; }   // no start yet → hold it, don't manufacture a phantom
        // A chat turn's tool call waits for ITS turn: drawn under another, it would sit beside an answer it did not feed.
        if (ev.turn != null && !s.turns.some((x) => x.id === ev.turn)) { queueOrphan(key, ev); return; }
        // LIVE tool-output delta (ctx.stream): carries ONLY { step, seq, streamOutput } (no tool) — patch it
        // ADDITIVELY onto the pending row (never rebuild the step, which would wipe tool/args). The DONE (with
        // a result + tool) supersedes it below. Ignore a delta whose START hasn't landed yet.
        if (ev.streamOutput != null && ev.tool == null && ev.seq != null) {
            const steps0 = s.steps || [];
            const j = steps0.findIndex(x => x.seq === ev.seq);
            // An EMPTY output is the fan's discard (a refused read-only try): the row goes back to having streamed nothing.
            if (j >= 0) { s.steps = steps0.map((x, k) => k === j ? { ...x, streamOutput: ev.streamOutput || undefined, streamMarks: ev.streamOutput ? ev.streamMarks : undefined } : x); s.lastTs = ev.ts; rev.value++; }
            return;
        }
        // `ts` is kept because a step is a point on the machine's TIMELINE as well as a row in a transcript: the
        // resource panel's event lane places it against what memory was doing at that moment.
        const step = { step: ev.step, localStep: ev.localStep, seq: ev.seq, ...(ev.turn != null ? { turn: ev.turn } : {}), toolMs: ev.toolMs, approveMs: ev.approveMs, remoteMs: ev.remoteMs, shCalls: ev.shCalls, redactions: ev.redactions, strippedInside: ev.strippedInside, cell: ev.cell, ts: ev.ts, pending: ev.pending, awaitingApproval: ev.awaitingApproval, thought: ev.thought, reasoning: ev.reasoning, tool: ev.tool, arguments: ev.arguments, result: ev.result, modelResult: ev.modelResult, streamMarks: ev.streamMarks, token: ev.token, elements: ev.elements, renderIn: ev.renderIn, renderOut: ev.renderOut, feedback: ev.feedback, argIssues: ev.argIssues, approval: ev.approval, usage: ev.usage, subUsage: ev.subUsage, grants: ev.grants, askWhy: ev.askWhy, reused: ev.reused, asks: ev.asks, ...(ev.resumeResult ? { resumeResult: true as const } : {}), ...(ev.neverStarted?.length ? { neverStarted: ev.neverStarted } : {}) };
        const steps = s.steps || [];
        // A step with no `seq` (a thought) cannot be patched, so the same one delivered twice (a replay into an app that
        // already has it, which a page can trigger at will) would show twice. It is the same row if it is the same step at
        // the same instant saying the same thing.
        if (ev.seq == null && (batching ? batchSteps(s) : steps).some(x => x.seq == null && x.step === ev.step && x.ts === ev.ts && x.thought === ev.thought && x.tool === ev.tool)) return;
        // In-flight: a tool step arrives twice — a pending START then the DONE, sharing a `seq`.
        // Patch the existing row in place (immutably) so it fills in; otherwise append. Thoughts
        // and single-emit steps have no seq → always append.
        const i = ev.seq == null ? -1 : batching ? batchStepAt(s, ev.seq) : steps.findIndex(x => x.seq === ev.seq);
        // When patching the pending START with its DONE, COALESCE the render slots: a DENIED call's
        // DONE carries no renderIn/renderOut (the tool never ran → no envelope), which would blank
        // out the In preview the awaiting-approval START already showed. A render only ever appears,
        // never legitimately vanishes, so keep the existing one when the DONE doesn't supply a newer.
        // Keep the stream MARKS across the DONE (like the render slots): the settled Out renders the SAME
        // captured text the stream produced — both keep the head under one cap — so the executor's per-line
        // timestamps stay valid for it. `streamOutput` itself is still superseded by the real result.
        const merged = i >= 0
            ? { ...step, renderIn: step.renderIn ?? steps[i].renderIn, renderOut: step.renderOut ?? steps[i].renderOut,
                streamMarks: step.streamMarks ?? steps[i].streamMarks,
                // A step's nested asks only grow: an event that does not carry them (one from before the first ask, or
                // from a surface that does not know them) keeps what the row has.
                asks: step.asks ?? steps[i].asks,
                // Why the call asked is said once, on the pending START; the DONE keeps it.
                askWhy: step.askWhy ?? steps[i].askWhy,
                // The resume's result for a cut call carries no call of its own: the row keeps the START's.
                ...(ev.resumeResult ? { arguments: step.arguments ?? steps[i].arguments, thought: step.thought ?? steps[i].thought, reasoning: step.reasoning ?? steps[i].reasoning } : {}) }
            : step;
        if (batching) {
            // Into the batch's own copy, so the array a reader is holding is never the one being grown.
            const arr = batchSteps(s);
            if (i >= 0) arr[i] = merged;
            else { arr.push(step); if (ev.seq != null) batchSeq.get(s)?.set(ev.seq, arr.length - 1); }
            s.steps = arr;
        } else s.steps = i >= 0 ? steps.map((x, k) => k === i ? merged : x) : [...steps, step];
        // A step means the agent is actively working — flip to pending so a follow-up turn on an already-
        // "done" session (whose prior summary still sits in s.summary) reads as WORKING, not terminal. This
        // covers the off/card path where the page-side agent-say bridge is dormant, so a step is the first
        // signal the run resumed. The next agent-result flips it back to ok/err. BUT skip a STRAGGLER: a
        // background-hosted run (design A / DevTools) keeps fanning the in-flight tool's late DONE after a
        // cancel, and it lands AFTER the page's cancelled result — which would wrongly re-show "running"
        // with no result ever coming to clear it. A straggler's step is ≤ the sealed turn's last step; a
        // real new/continuing turn always advances past it (and unseals).
        // Unseal (re-show "running") only for a NON-pending step past the sealed turn — a resumed off-mode
        // turn's thought/DONE, which agent-say can't announce there (the page-side bridge is dormant). A bare
        // PENDING START must NOT unseal a sealed, answered run: after a nav (or a cancel), the background loop's
        // in-flight tool can fan a late START for the NEXT step (step > endedStep) whose DONE never arrives (the
        // run already ended), which used to flip the finished run back to "running" forever — the "task's done
        // but the sidebar still says running" bug. A real resumed turn always follows with a DONE that unseals.
        if (!s.ended || (!ev.pending && (ev.step || 0) > (s.endedStep ?? -1))) { s.status = "pending"; s.ended = false; }
        s.liveStream = undefined; s.liveTurn = undefined;   // a real step landed → the live preview + in-flight turn are superseded by it
        s.lastTs = ev.ts; rev.value++; return;
    }
    if (ev.kind === "agent-result") {
        // On a re-adopted page the result can land BEFORE the replayed `agent` start; queue it (don't drop —
        // that was half of the "completed but stuck running, no answer" bug) and apply it when the start drains.
        const s = sessionMap.get(key);
        if (!s) { queueOrphan(key, ev); return; }
        const status: Status = (ev.error || ev.hitCap || ev.cancelled) ? "err" : "ok";
        // Seal against the run's OWN final step count (ev.steps), not just the steps that have ARRIVED. On a
        // re-adopted page the result can beat the replayed steps here, so maxSessionStep is 0 — sealing at that
        // would let the later steps (step > 0) re-open "running". ev.steps is the authoritative end (turn 1's
        // step numbers run 1..N with no base offset; a multi-turn handle's live order already has the steps in
        // hand, so maxSessionStep dominates there). Also positions the answer AFTER the steps in the chat log.
        const endStep = Math.max(maxSessionStep(s), ev.steps || 0);
        // Append this turn's answer (chat log) — do NOT overwrite prior turns. `summary`/`status` still
        // track the LATEST for the title + row dot.
        s.answers = [...(s.answers || []), { text: ev.summary, ts: ev.ts, atStep: endStep, status, hitCap: ev.hitCap, cancelled: !!ev.cancelled, error: ev.error || undefined }];
        s.summary = ev.summary; s.hitCap = ev.hitCap; s.error = ev.error || undefined; s.cancelled = !!ev.cancelled;
        // Backend health: a run that couldn't reach the box flags the offline banner/card; any run that
        // finished (or failed for another reason) means the box answered → clear it.
        // Through the shared gate, never straight from the message: a request can fail with the network-level
        // shape while the box is answering `/api/ps` in under a millisecond, which is what a large model
        // loading cold looks like from here (the request produces no bytes at all for a minute).
        if (ev.error) backendError.value = unreachableIfNothingSaysOtherwise(ev.error);
        else backendError.value = "";
        // REPLACE (not merge): each turn's result carries THIS turn's answer media, so a new round that
        // designates nothing CLEARS the old answer (resets to 0) — the card never shows a stale prior answer.
        s.answerMedia = (ev.answerMedia && ev.answerMedia.length) ? ev.answerMedia : undefined;   // HUD card only
        s.answer = ev.answer || undefined;   // the curated answer-set markdown → the card renders it when it cites a @tool
        s.status = status; s.lastTs = ev.ts;
        // A finished run has no in-flight step: clear any lingering pending/awaiting flags so a straggler START
        // that arrived BEFORE this result (a background run's late tool fan) doesn't render a phantom "running…"
        // row under a completed run. (The after-result ordering is handled by the seal in agent-step.)
        if ((s.steps || []).some(st => st.pending)) s.steps = (s.steps || []).map(st => st.pending ? { ...st, pending: false, awaitingApproval: false } : st);
        // Seal the turn (see agent-step): a later straggler/replayed step ≤ endStep can't re-open "running".
        s.ended = true; s.endedStep = endStep; s.liveStream = undefined; s.liveTurn = undefined;
        rev.value++; return;
    }
    // A handle raised the step cap mid-run (a.maxSteps = N) → the "STEP x/N" display re-renders live.
    //
    // KEPT AS A LIST, not only as the latest number. `maxSteps` answers "what is the budget now", which is what the
    // step pill and the Continue button need. It cannot answer "what was granted HERE", and a run continued twice
    // asks that twice: the first seam would be labelled with the second grant. The seams are what a reader is
    // reconciling when they find a "stopped at its step cap" with more steps under it.
    // What the worker sent the model, after its rewrite of a page-built run's tools and prompt: it replaces the page's.
    // No source reaches the reducer, so it cannot tell a page's copy: the trust line is the session index's. A page that
    // forges one only restates its own run, whose `agent` start it already writes with any config it likes.
    if (ev.kind === "agent-config") {
        const s = sessionMap.get(key);
        if (!s) { queueOrphan(key, ev); return; }
        s.agentConfig = s.agentConfig ? { ...s.agentConfig, ...ev.config } : s.agentConfig;
        if (ev.task !== undefined && ev.task !== s.task) { s.taskDisplay = s.taskDisplay ?? { typed: s.task || "", context: [] }; s.task = ev.task; }
        s.lastTs = Math.max(s.lastTs, ev.ts); rev.value++;
        return;
    }
    if (ev.kind === "agent-cap") {
        const s = sessionMap.get(key);
        if (s) {
            s.maxSteps = ev.maxSteps; s.lastTs = ev.ts;
            s.capRaises = [...(s.capRaises || []), { ts: ev.ts, maxSteps: ev.maxSteps }];
            rev.value++;
        }
        return;
    }
    // A user message mid-conversation: a follow-up run()'s task OR a mid-run say(). Both render as "you"
    // bubbles, interleaved with the turns by step position (atStep = the step count when they arrived).
    if (ev.kind === "agent-say") {
        const s = sessionMap.get(key);
        if (!s) { queueOrphan(key, ev); return; }   // start not here yet → hold, don't drop the bubble
        // A new user message means the agent is (about to be) working → back to pending, so the live footer
        // shows during a follow-up run (harmless for a mid-run steer, which is already pending). `seen` starts
        // from the drained-id set, so a "seen" event that raced ahead of this bubble already counts.
        const seen = !!(ev.sayId && steerSeen.has(ev.sayId));
        s.says = [...(s.says || []), { text: ev.text, ts: ev.ts, atStep: maxSessionStep(s), images: ev.images, id: ev.sayId, seen, ...(ev.display ? { display: ev.display } : {}) }];
        s.siteWait = undefined;
        s.status = "pending"; s.ended = false; s.lastTs = ev.ts; rev.value++;
        return;
    }
    // The agent drained a queued steer at a step boundary → flip its bubble's "seen" indicator. Keyed by
    // sayId, and order-independent: if the bubble isn't here yet (replay reorder), remember the id so the
    // bubble renders pre-marked when it lands.
    if (ev.kind === "agent-say-seen") {
        markSteerSeen(ev.sayId);
        const s = sessionMap.get(key);
        if (s && s.says?.some(x => x.id === ev.sayId && !x.seen)) {
            s.says = s.says.map(x => x.id === ev.sayId ? { ...x, seen: true } : x);
            s.lastTs = Math.max(s.lastTs, ev.ts); rev.value++;
        }
        return;
    }
    // Live model output DURING a step (opt-in stream:true): show the accumulated thinking/reply as it
    // generates, so a long reasoning phase isn't a frozen token count. Superseded when the step's real
    // events land (agent-step / agent-result clear liveStream). Transient — no start yet → just drop it.
    if (ev.kind === "agent-stream") {
        const s = sessionMap.get(key);
        if (!s) return;
        s.liveStream = { step: ev.step, localStep: ev.localStep, reasoning: ev.reasoning, content: ev.content, ...(ev.tokens != null ? { tokens: ev.tokens } : {}), ...(ev.reasoningTokens != null ? { reasoningTokens: ev.reasoningTokens } : {}), ...(ev.elided ? { elided: ev.elided } : {}), ...(ev.calls?.length ? { calls: ev.calls } : {}) };
        s.status = "pending"; s.ended = false; s.lastTs = ev.ts; rev.value++;
        return;
    }
    // A model call is UNDERWAY (and, on a streamed run, which channel it is emitting). This is what lets the
    // resource panel draw a generation WHILE it happens; without it the first thing any surface hears about a
    // 40-second turn is the finished block, back-dated over memory it already drew.
    if (ev.kind === "agent-turn") {
        const s = sessionMap.get(key);
        // Ignore it for a session that has already ENDED. Events can arrive in any order (a cross-page replay
        // interleaves with the live fan), and a turn-start landing after the run's result would otherwise
        // strand a live bar that never clears.
        if (!s || s.ended) return;
        s.liveTurn = { step: ev.step, localStep: ev.localStep, startedTs: ev.ts, phases: ev.phases };
        s.status = "pending"; s.lastTs = Math.max(s.lastTs, ev.ts); rev.value++;
        return;
    }
    // Picked up again on a different page. A session-level fact, so it belongs to the session rather than to a turn,
    // and it is kept in arrival order: a session resumed twice has two of them. It never CREATES a session — a note
    // about a session this client does not hold is not a session, and inventing one would put an empty row in the
    // list with a divider and nothing else in it.
    if (ev.kind === "session-resumed") {
        const s = sessionMap.get(key);
        if (!s) return;
        // Both sides can report one resume, and events repeat around a reconnect: a second note for the same id is
        // the same resume, and two would be two dividers.
        if ((s.resumes ?? []).some((r) => r.id === ev.id)) return;
        s.resumes = [...(s.resumes ?? []), { id: ev.id, ts: ev.ts, ...(ev.url ? { url: ev.url } : {}), ...(ev.fromUrl ? { fromUrl: ev.fromUrl } : {}), afterMs: ev.afterMs, dropped: ev.dropped, ...(ev.kept?.length ? { kept: ev.kept } : {}), ...(ev.python ? { python: ev.python } : {}) }];
        s.lastTs = Math.max(s.lastTs, ev.ts);
        // `pageUrl` is the page the run STARTED on, which is what the export's schema promises and what the index's
        // row says (both first-wins). Moving it here made the JSON say the resume page with the original page's
        // title, and made a diff of two runs report a resume as a different experiment. Where it resumed is
        // `resumes[].url`, which is the field that means that.
        rev.value++;
        return;
    }
    // A chat turn's reply SO FAR (a worker-hosted chat streams it). Replaces the turn's live preview, never appends,
    // and is ignored once the turn has ended: previews can land after the result, and one must not reopen it.
    if (ev.kind === "chat-stream") {
        const s = sessionMap.get(key);
        const i = s ? s.turns.findIndex(x => x.id === ev.id) : -1;
        if (!s || i < 0 || s.turns[i].status !== "pending") return;
        const live = { ...(ev.content ? { content: ev.content } : {}), ...(ev.reasoning ? { reasoning: ev.reasoning } : {}), ...(ev.elided ? { elided: ev.elided } : {}) };
        s.turns = s.turns.map((x, idx) => idx === i ? { ...x, live } : x);   // a new object, for the same reason as below
        s.lastTs = Math.max(s.lastTs, ev.ts); rev.value++;
        return;
    }
    if (ev.kind === "chat") {
        let s = sessionMap.get(key);
        if (!s) {
            s = {
                hash: key, ...(runtime ? { runtime } : {}), model: ev.request.model, tag: ev.save ? "saved" : "session",
                // What this session IS, when it is not an ordinary chat — `ml.embed()` reports through the
                // chat events but is not a chat, and every surface that names it should say so.
                ...(ev.sessionKind ? { kind: ev.sessionKind } : {}),
                createdTs: ev.ts, lastTs: ev.ts, status: "pending", config: ev.config, turns: [],
            };
            sessionMap.set(key, s);
        }
        if (ev.save) s.tag = "saved";
        // Immutable: new turn object + new array. Preact/@preact/signals skips
        // re-rendering a child whose props are referentially unchanged, so a
        // turn we later update MUST become a new object or its (stateful)
        // AssistantBody won't re-render — the "stale …thinking" bug.
        const turn: Turn = { id: ev.id, ts: ev.ts, user: lastUser(ev.request.messages), images: ev.request.images, ...(ev.display ? { display: ev.display } : {}), status: "pending", reqModel: ev.request.model, extend: ev.request.extend };
        s.turns = [...s.turns, turn];
        s.lastTs = ev.ts; s.status = "pending";
        drainOrphans(key, runtime);   // a tool call of this turn that a reconnect delivered ahead of it
    } else {
        const s = sessionMap.get(key);
        const i = s ? s.turns.findIndex(x => x.id === ev.id) : -1;
        if (!s || i < 0) return;
        const prev = s.turns[i];
        // Replace the turn with a NEW object (see note above) so the open detail
        // view re-renders it live instead of only after a re-navigation/reload.
        const updated: Turn = ev.kind === "chat-result"
            ? { ...prev, assistant: ev.content, sources: ev.sources, structured: ev.structured, status: "ok", ts: ev.ts, model: ev.model, extend: ev.extend, reasoning: ev.reasoning, usage: ev.usage, live: undefined }
            : { ...prev, error: ev.error, status: "err", ts: ev.ts, live: undefined };
        // Backend health (mirror the agent-result path): a chat that couldn't reach the box flags offline; a
        // successful chat-result clears it.
        if (ev.kind === "chat-error") backendError.value = unreachableIfNothingSaysOtherwise(ev.error || "");
        else if (ev.kind === "chat-result") backendError.value = "";
        s.turns = s.turns.map((x, idx) => idx === i ? updated : x);
        s.lastTs = ev.ts; s.status = rollupStatus(s);
    }
    rev.value++;   // notify Preact
}

/* --------------------------- session titles ------------------------------
 * Claude-Code-style short titles, generated by the *utility* model. This is
 * done entirely sidebar-side (the iframe can call the background's FETCH_LLM
 * directly, same as "Test models") — no page-`ml` round-trip. It's lazy: we
 * only summarise a session while the panel is actually open (gated on
 * sidebarOpen), and only its first completed turn. Until a title lands the row
 * falls back to the truncated first prompt. `titleTried` bounds retries to once
 * per open (cleared on a fresh open, so a failure backfills next time).
 */
export const titleTried = new Set<string>();

/** Ask the utility model for a short session title, once per session, best-effort. */
export function genTitle(hash: string, prompt: string): void {
    const started = Date.now();
    const messages = titleMessages(prompt);
    // A side task about this session: the host tags the request with its id.
    void services().sideCall({ purpose: "title", session: hash, messages, maxTokens: 32 }).then((r) => {
        const s = sessionMap.get(hash);
        if (!s || !r.ok) return;   // leave unset → retried next open
        // Drawn on the lane as this session's side task, joined to the server's record of it by request id.
        // Unrecorded, it was the one bar in the run nothing claimed: the utility model woken mid-run by nobody.
        noteAside(hash, { t: started, ms: Date.now() - started, label: "titling the session",
                          model: config.value.utilityModel || undefined, requestId: r.requestId });
        const title = cleanTitle(r.content);
        if (title) { s.title = title; rev.value++; }
    });
}

// ---- Run-block segmentation + lazy per-block summaries (HUD "Show work" ONLY) ----
// A multi-turn HUD run is a chain of TASKS, each ending when the agent answers. In Show-work we group the
// trace into per-task BLOCKS, collapse the priors, and — lazily, once Show-work is opened — summarise each
// with the UTILITY model (cached). The user's own prompt is the instant fallback until/unless a summary lands.
export const blockSummaries = new Map<string, string>();   // `${hash}:${blockIndex}` → the one-line summary
const blockSummaryTried = new Set<string>();
/** One turn-block's identity within a run — `<hash>:<index>`. */
export const blockKey = (hash: string, i: number): string => `${hash}:${i}`;
/** A one-line gloss of what a whole turn did, via the utility model — the folded label on a turn block. */
export function ensureBlockSummary(hash: string, i: number, prompt: string, result: string): void {
    if (!services().sideCalls(hash)) return;   // no side calls here → the prompt fallback simply stays
    const key = blockKey(hash, i);
    if (blockSummaries.has(key) || blockSummaryTried.has(key)) return;
    blockSummaryTried.add(key);
    const started = Date.now();
    const messages = [
        { role: "system", content: "You write a terse one-line summary (≤ 16 words) of one task within an agent session — what the user asked and what the agent did/produced. Reply with ONLY the summary: no quotes, no preamble." },
        { role: "user", content: `Request:\n${truncate(prompt || "(none)", 400)}\n\nResult:\n${truncate(result || "(no result)", 400)}` },
    ];
    void services().sideCall({ purpose: "summary", session: hash, messages, maxTokens: 48 }).then((r) => {
        if (!r.ok) { blockSummaryTried.delete(key); return; }   // retry next open
        noteAside(hash, { t: started, ms: Date.now() - started, label: "summarising a task",
                          model: config.value.utilityModel || undefined, requestId: r.requestId });
        const line = r.content.trim().split("\n").map(x => x.trim()).filter(Boolean)[0] || "";
        // Strip surrounding quotes/marks AND a leading "Summary:"/"Task -" label the model adds despite
        // the "no preamble" instruction (it was showing literally as "Summary: …" in the block header).
        const s = truncate(line.replace(/^["'`*]+|["'`*.]+$/g, "").trim().replace(/^(summary|task)\s*[:\-–]\s*/i, "").trim(), 120);
        if (s) { blockSummaries.set(key, s); rev.value++; }
    });
}
export type SayItem = NonNullable<Session["says"]>[number];
/** One TASK of a multi-task run, as Show work segments it: the prompt (with its images and display), its turns, its steers and its answer. */
export interface RunTaskBlock { prompt: string; promptImages?: string[]; promptDisplay?: import("../contract/contract-run").PromptDisplay; turns: AgentTurnGroup[]; steers: SayItem[]; answer: NonNullable<Session["answers"]>[number] | null; }
// Segment a run into per-task blocks (a prompt → its turns → its answer). null when there's ≤1 task — nothing
// to segment, so Show-work renders its flat trace as before.
export function buildRunBlocks(run: Session): RunTaskBlock[] | null {
    const answers = run.answers || [];
    if (answers.length <= 1) return null;
    const says = run.says || [];
    // `run.says` is OVERLOADED: a new-turn follow-up (a continuation — NO sayId) AND a mid-run STEER (has a
    // sayId, injected into the running turn, no answer of its own). Only continuations map 1:1 to answers, so
    // the block PROMPT must index the CONTINUATIONS — indexing all says shifts every message into the wrong
    // (previous) block the moment a steer exists. Steers render INLINE with the turns, at their step.
    const continuations = says.filter(s => !s.id);
    const turns = groupTurns(run.steps || []).filter(t => t.thought || t.reasoning || t.tools.length || t.neverStarted?.length);
    const blocks: RunTaskBlock[] = [];
    let prev = -Infinity;
    for (let i = 0; i < answers.length; i++) {
        const boundary = answers[i].atStep;
        blocks.push({
            prompt: i === 0 ? (run.task || "") : (continuations[i - 1]?.text || ""),
            promptImages: i === 0 ? run.taskImages : continuations[i - 1]?.images,
            promptDisplay: i === 0 ? run.taskDisplay : continuations[i - 1]?.display,
            turns: turns.filter(t => t.step > prev && t.step <= boundary),
            steers: says.filter(s => s.id && s.atStep > prev && s.atStep <= boundary),   // mid-run messages IN this block
            answer: answers[i],
        });
        prev = boundary;
    }
    return blocks;
}

// Scan for sessions still needing a title and kick off generation. Called from
// App's effect on every session change / open transition.
export function maybeGenerateTitles(): void {
    // Opt-in: only when a utility model is configured AND auto-titles is on.
    // Without a utility model, extend:"utility" would fall back to the (expensive)
    // main model — a user who hasn't set one hasn't asked for auto-titles.
    if (!sidebarOpen.value || !config.value.autoTitles || !config.value.utilityModel.trim()) return;
    for (const s of sessionMap.values()) {
        // An EMBED session is named by its invocation (`ml.embed() · N calls`), not summarised: its "prompt"
        // is a description WE wrote, so a model asked to summarise it would be summarising our own text.
        if (s.title || titleTried.has(s.hash) || s.kind === "embed") continue;
        // A CHAT session titles off its first completed turn; an AGENT run has no chat turns, so it titles off
        // its `task` (known from agent-start) — same utility-model summariser, so both surfaces read alike.
        const first = s.turns[0];
        const prompt = first
            ? (first.status === "ok" && first.user.trim() ? first.user : "")
            : (s.task?.trim() ? s.task : "");
        if (!prompt) continue;
        titleTried.add(s.hash);
        genTitle(s.hash, prompt);
    }
}

// A step of one ml.agent TURN (one LLM call): the assistant's prose (thought) + its separate
// reasoning/thinking + its batched tool calls.
// `step` is the SESSION-cumulative step (the grouping key, so turn N's steps don't merge with turn 1's);
// `localStep` is the PER-TURN step shown in the pill — maxSteps is a per-turn budget, so a follow-up run
// counts 1/N again, not 18/20. (Falls back to `step` for a pre-localStep event.)
export interface AgentTurnGroup { step: number; localStep: number; thought?: string; /** when the thought was said (its step's stamp) */ thoughtTs?: number; reasoning?: string | null; /** COUNTED thinking tokens, from the turn's usage */ reasoningTokens?: number; tools: AgentStep[];
    /** Calls of a cut reply that never started, from a step of its own (no `tool`); the ones on a call's step ride that step. */ neverStarted?: string[];
    /** Set only by `foldStreaks`, which splits a turn that said something from the calls it made: "prose" is what it said (and its thinking), "tools" the calls. */
    half?: "prose" | "tools"; }
/** Split a run's steps into TURNS — one model call and the tool calls it decided on all share a `step`.
 *  `steps.length` over-counts turns, which is why the count comes from here and not from the array. */
export function groupTurns(steps: AgentStep[]): AgentTurnGroup[] {
    const byStep = new Map<number, AgentTurnGroup>();
    const order: number[] = [];
    for (const st of steps) {
        let t = byStep.get(st.step);
        if (!t) { t = { step: st.step, localStep: st.localStep ?? st.step, tools: [] }; byStep.set(st.step, t); order.push(st.step); }
        if (st.thought != null) { t.thought = st.thought; if (st.ts) t.thoughtTs = st.ts; }
        if (st.reasoning != null) t.reasoning = st.reasoning;
        if (st.usage?.reasoningTokens != null) t.reasoningTokens = st.usage.reasoningTokens;
        if (st.tool) t.tools.push(st);
        else if (st.neverStarted?.length) t.neverStarted = [...(t.neverStarted ?? []), ...st.neverStarted];
    }
    return order.map(s => byStep.get(s)!);
}
