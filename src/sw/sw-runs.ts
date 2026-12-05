// sw-runs.ts — WHAT THE WORKER KNOWS ABOUT A RUN: the lifecycle state behind every background-hosted run, and the
// pointer store that outlives each of its turns.
//
// Extracted from background.ts, which is the message ROUTER. This is the state that router mutates: which runs exist,
// which tab hosts each, what a fresh document needs to re-adopt one after a navigation, what a late-loading page
// replays to rebuild its corner card, and which pointers a session still answers for.
//
// The thing to hold in mind is that NONE of it survives the worker being evicted, which MV3 does without warning. So
// a live run is also SNAPSHOT to chrome.storage.local (`persistRun`) before its first step and after each one, and
// `hydratePersistedRuns` rebuilds the maps when the worker starts again. In-memory state is the fast path; the
// snapshot is what makes an interrupted run resumable rather than lost.
//
// Two lifetimes that are easy to conflate, and the bugs came from conflating them: a TURN ends with `untrackRun`,
// while the SESSION — its pointer store, its claimed values — lives until its `bgRuns` entry is purged or the
// token-store LRU drops it. Dropping the pointers in the turn's finally emptied them between turns, which is the
// exact failure the session-scoped store was introduced to fix.

import type { InFlightCall } from "../agent/cut-call";
import { dropLocalTools } from "./sw-local-tools";
import { bgRunResumable, pushReplay } from "../contract/contract-run";
import { moveTabKey } from "./tab-replaced";
import { recordRunLog } from "./sw-run-log";
import { type DerefRead } from "../contract/contract-pointers";
import { type NeutralMessage } from "../contract/contract-chat";
import { type StartRunPayload } from "../contract/contract-messages";
import { createNavBarrier } from "./nav-barrier";
import { releaseSessionValues } from "./sw-values";
import { TokenStore } from "../pointers/token-pipe";
import type { FilePointer } from "../pointers/file-pointer";
import { defineState } from "../state-registry";
import { type CurrentSnapshot } from "../agent/current-context";
import { contextTextOf, messageRow, pointerRow } from "../agent/state-rows";
import { releaseShOutputs } from "./sw-shell-call";
import { forgetArrivalRun } from "./nav-arrival";
import { isExtensionSender } from "./sw-site-access";
import { isNoTab, NO_TAB } from "./no-tab";

// Design A: the AbortController for each live background run, keyed by runId, so a CANCEL_RUN message
// (the HUD's "Cancel agent run") stops the loop at the next boundary AND kills a slow in-flight model
// call. Deleted when the run settles. Aborting resolves the loop as { cancelled: true } (partial transcript).
export const runControllers = new Map<string, AbortController>();

/** A run whose START_RUN/RESUME_RUN is still in its pre-`hostRun` awaits (the worker's restore, the config
 *  read, the start card). `runControllers` has nothing for it yet, so a CANCEL_RUN in that window would be
 *  dropped and the run would start anyway — the person's Stop lost, including across a worker restart's
 *  hydration. Aborting these makes each start refuse before `hostRun`. One entry per start message: two
 *  starts under one id both wait on a stuck restore (and both report it), and only one hosts a turn
 *  (`hostTurn` claims `runControllers`). `tabId` is each sender's, so a page's own PAGE_CANCEL_RUN can still
 *  find its start and no other tab's. */
export const startingControllers = new Map<string, Set<{ ctl: AbortController; tabId: number }>>();   // state: plumbing

/**
 * Begin a start that has not reached `hostRun` yet: from here a CANCEL_RUN can abort it through
 * {@link startingControllers}. Never refused here — two starts under one id both wait, and `hostTurn`
 * claims the live controller so only one runs — so a start still held by the restore still answers the
 * restore's own bound rather than "already running".
 * @param runId the run
 * @param tabId the tab the start came from
 * @returns the starting abort
 */
export function beginStart(runId: string, tabId: number): AbortController {
    const ctl = new AbortController();
    const set = startingControllers.get(runId) ?? new Set();
    set.add({ ctl, tabId });
    startingControllers.set(runId, set);
    return ctl;
}

/**
 * Drop a start's registration once it has been refused, or once `hostRun` has the real controller.
 * @param runId the run
 * @param ctl the start's own abort (only that one is dropped: another start under the same id is kept)
 */
export function endStart(runId: string, ctl: AbortController): void {
    const set = startingControllers.get(runId);
    if (!set) return;
    for (const e of [...set]) if (e.ctl === ctl) set.delete(e);
    if (!set.size) startingControllers.delete(runId);
}

/**
 * Abort every start of a run that has not hosted yet, as a CANCEL_RUN does for a live one.
 * @param runId the run
 * @returns whether there was a start to stop
 */
export function abortStart(runId: string): boolean {
    const set = startingControllers.get(runId);
    if (!set?.size) return false;
    for (const e of set) e.ctl.abort();
    startingControllers.delete(runId);
    return true;
}

/**
 * Whether a tab owns a start of this run that has not hosted yet (the PAGE_CANCEL_RUN ownership rule).
 * @param runId the run
 * @param tabId the tab asking
 */
export function startingOwnedBy(runId: unknown, tabId: number | undefined): boolean {
    if (typeof runId !== "string" || tabId == null) return false;
    return [...(startingControllers.get(runId) ?? [])].some((e) => e.tabId === tabId);
}

// Design A resume (Phase 2): after a background-hosted run settles, keep enough to CONTINUE it — the
// full message history + the original StartRunPayload (deps are rebuilt from it) + the owning tab. A
// RESUME_RUN {runId, task} re-enters the loop from this history. In-memory only, so it's subject to
// MV3 service-worker eviction (~30s idle) — resume works while the SW is warm (the common
// finish-then-follow-up flow); an evicted run reports an actionable error and the caller starts fresh.
// `moved`: the note a move between turns left for the model (move-run.ts), taken by the next turn's first call;
// `leftTabs`: the tabs the person moved it off, so a message from one is told where the session went.
export const bgRuns = new Map<string, { p: StartRunPayload; tabId: number; messages: NeutralMessage[]; sub?: import("../contract").SubcallUsage; moved?: string; leftTabs?: number[]; inFlight?: InFlightCall }>();
/**
 * Whether a run offers a tool by name, as its payload lists it: the settled run's, or during its first turn the live one's.
 * @param runId the run
 * @param name the tool
 */
export const runOffersTool = (runId: string, name: string): boolean =>
    !!(bgRuns.get(runId)?.p ?? turnByRun.get(runId)?.().payload)?.tools.some((t) => t.name === name);
/**
 * What a rebuilt `bgRuns` entry keeps of the one it replaces: the tabs the person moved the run off (move-run.ts), which
 * a turn's snapshot, a durable checkpoint and a resume onto the run's own tab would otherwise drop.
 * @param runId the run
 * @returns `{ leftTabs }`, or nothing when the run never moved
 */
export const keptOnRebuild = (runId: string): { leftTabs?: number[] } => {
    const left = bgRuns.get(runId)?.leftTabs ?? firstTurnLeftTabs.get(runId);
    return left?.length ? { leftTabs: left } : {};
};
defineState({
    id: "run.init", scope: "session", realm: "worker", audience: "model", lostOn: ["worker-eviction"],
    describe: "What the run was started with: the task, model, step budget, tool names and what it may do without asking.",
    read: ({ runId }) => {
        // `bgRuns` holds a run once a turn has settled; during the FIRST turn the payload is only the live turn's.
        const p = runId ? bgRuns.get(runId)?.p ?? turnByRun.get(runId)?.().payload : undefined;
        return p && {
            task: p.task, model: p.model, think: p.think, maxSteps: p.maxSteps, tools: p.tools.map((t) => t.name),
            images: p.images?.length ?? 0, surface: p.surface, unattended: !!p.unattended, toolTokens: !!p.toolTokens,
            autoApprove: { readonly: p.autoApproveReadonly, python: p.autoApprovePython, selfSource: !!p.autoApproveSelfSource },
        };
    },
});
defineState({
    id: "run.sub", scope: "session", realm: "worker", audience: "model", lostOn: ["worker-eviction"],
    describe: "What the run's delegated sub-calls (vision, grounding) have spent.",
    read: ({ runId }) => (runId ? bgRuns.get(runId)?.sub : undefined),
});

/** Runs the WORKER assembled (sw-run-start.ts) whose first turn has not settled yet: `bgRuns` holds a run only once a
 *  turn has, and a page must not be able to drive one in that window either. */
export const workerRunsStarting = new Set<string>();

/**
 * Hand a stored run to the WORKER: from now on it is driven from the worker only, fans its own lifecycle events, asks
 * the page for its curated answer when a turn ends, and its page registers tools without a page-side resume handle.
 * For a run whose builder page is gone (a durable resume after an eviction always meets a fresh document; a saved
 * session adopted onto a tab), where nothing page-side is left to own it.
 * @param runId the run
 */
export function makeWorkerRun(runId: string): void {
    markWorkerRun(runId);
    // Stored at once, under its own key: the run's snapshot is rewritten only at its next checkpoint, and a worker
    // evicted before it would restore the run as its page's (`hydratePersistedRuns` reads this back).
    if (!handedToWorker.has(runId)) { handedToWorker.add(runId); saveHandedToWorker(); }
}

/**
 * Whether a run is one the worker started for the person, with an id the worker minted (sw-run-start.ts `shortHash`):
 * its stored payload's `startedBy`, written once where the id was minted and carried as stored by every hand-over,
 * resume, adoption and restore. Neither `builtBy` (a hand-over rewrites it) nor the hand-over list (a resume adds to it,
 * and an entry can be lost) says who started a run. Read after the restore (`hydrationDone`), so an evicted worker's
 * runs are back in `bgRuns` first.
 * @param runId the run
 * @returns `"person"` for such a run, `"page"` for every other id: a page's run, a run stored before `startedBy`
 *   existed, a run still starting, and a run this worker does not hold
 */
export async function runStartedBy(runId: string): Promise<"person" | "page"> {
    await hydrationDone;
    return isWorkerRun(runId) && bgRuns.get(runId)?.p.startedBy === "person" ? "person" : "page";
}
defineState({
    id: "run.started-by", scope: "run", realm: "worker", audience: "human", lostOn: [],
    describe: "Who started the run: \"person\" when the worker minted its id for the person, written once then; absent for a page's run, a hand-over from one, and a run stored before the field existed. Kept on the run's snapshot and the saved session's payload.",
    read: ({ runId }) => (runId ? bgRuns.get(runId)?.p.startedBy : undefined),
});

/** TEST-ONLY (`__mlEvictForTest`): forget the hand-overs held in memory, as an eviction does; storage keeps them. */
export function dropHandedMemoryForTest(): void { handedToWorker.clear(); }

/** The tools only a run the worker built offers: they ask the person to store or change something the model drafted
 *  (a policy, a program manifest, a hiding rule, a Python package, a setting change), so a page's run never becomes a way to ask for one. */
export const WORKER_ONLY_TOOLS: ReadonlySet<unknown> = new Set(["propose_policy", "propose_manifest", "propose_files_rule", "python_install", "change_setting"]);

/** A run's tools without the {@link WORKER_ONLY_TOOLS}: what a page-built run keeps when it is handed to the worker, in
 *  every copy of it that is stored (here, and `storedP` in sw-run-host.ts). */
export function withoutWorkerOnly<T extends { name?: unknown }>(tools: T[]): T[] {
    return Array.isArray(tools) ? tools.filter((t) => !WORKER_ONLY_TOOLS.has(t?.name)) : tools;
}

/** Set a run's in-memory record to the worker's (its settled snapshot and its rebuild). */
function markWorkerRun(runId: string): void {
    const stored = bgRuns.get(runId);
    // A page-built run never offers propose_policy (`pageStartPayload` drops it); the hand-over must not make one that does.
    if (stored) stored.p = { ...stored.p, builtBy: "worker", tools: withoutWorkerOnly(stored.p.tools), ...(stored.p.rebuild ? { rebuild: { ...stored.p.rebuild, builtBy: "worker" } } : {}) };
    const rb = runRebuilds.get(runId);
    if (rb) runRebuilds.set(runId, { ...rb, builtBy: "worker" });
}

/** The runs handed to the worker whose storage snapshot may still say otherwise: kept until the run's snapshot is
 *  dropped (`deleteRun`), and applied over the snapshots when a restarted worker restores them. One way: nothing removes
 *  a run from it but the end of its snapshot. */
const handedToWorker = new Set<string>();
const HANDED_KEY = "ml_handed_to_worker";
/** Past this many, the entries of runs the worker no longer holds are pruned. A run it still holds is never dropped: its
 *  entry is all that keeps a restarted worker from giving it back to its page. */
const HANDED_MAX = 200;
defineState({
    id: "run.handed-to-worker", scope: "run", realm: "worker", audience: "human", lostOn: ["turn-end"],
    describe: "Whether the run was handed to the worker (its page's site was revoked, or it navigated onto a site that may not use window.ml), kept so a worker restart cannot give it back to the page.",
    read: ({ runId }) => (runId && handedToWorker.has(runId) ? true : undefined),
});

/** Whether the worker still holds a run: a snapshot (settled or restored), a live loop, or a live cross-page record. */
function heldRun(runId: string): boolean {
    return bgRuns.has(runId) || runControllers.has(runId) || runRebuilds.has(runId);
}

function saveHandedToWorker(): void {
    if (handedToWorker.size > HANDED_MAX) for (const runId of [...handedToWorker]) if (!heldRun(runId)) handedToWorker.delete(runId);
    // After the restore, which reads the stored list first: a write before it would drop the runs it holds.
    void hydrationDone.then(() => {
        try { void chrome.storage?.local?.set({ [HANDED_KEY]: [...handedToWorker] })?.catch?.(() => {}); } catch { /* storage unavailable */ }
    });
}

/**
 * Whether the worker assembled this run (a run the user started from a surface, or a saved session adopted onto a
 * tab) or was handed it (`makeWorkerRun`). Such a run is driven only from the worker: a PAGE may not start a turn in
 * it, continue it or steer it, since that would let the page decide what the person's run does
 * (docs/spec/SITE_ACCESS.md, slice 0). `runRebuilds` is read too: a run handed over during its FIRST turn is not in
 * `bgRuns` until that turn settles, and is the worker's from the hand-over on.
 * @param runId the run
 * @returns true for a worker-built run
 */
export function isWorkerRun(runId: unknown): boolean {
    return typeof runId === "string" && (workerRunsStarting.has(runId) || bgRuns.get(runId)?.p.builtBy === "worker"
        || runRebuilds.get(runId)?.builtBy === "worker");
}

/**
 * A page's model-call payload without a `hint.session` naming a run the worker built: the resource panel files a
 * generation under the session its hint names, and a page's own call is not that run's. Any other session (the page's
 * own run, a chat) passes as it came.
 * @param payload what the page sent
 * @returns the payload, its hint's session dropped when it names a worker-built run
 */
export function withoutWorkerSession<T extends { hint?: { session?: unknown } | null }>(payload: T): T {
    // Read the session as `wireHint` will send it (trimmed, capped), so padding cannot slip a run's session past this.
    const raw = payload?.hint?.session;
    const s = typeof raw === "string" ? raw.trim().slice(0, 128) : undefined;
    if (!s || !s.startsWith("wml-") || !isWorkerRun(s.slice(4))) return payload;
    const { session: _dropped, ...hint } = payload.hint!;
    return { ...payload, hint };
}

// ---- Durable resume ----
// A LIVE run's resumable snapshot is also mirrored to chrome.storage.local, so a re-spawned SW (MV3 evicts
// ~30s idle) can rehydrate an in-flight run instead of losing it. Storage holds ONLY running runs — deleted
// the moment a run settles; the in-memory bgRuns above additionally keeps COMPLETED runs for a follow-up
// RESUME (still eviction-bound, as before). Snapshot shape == a bgRuns entry.
// `inFlight`: the call the run was on when this snapshot was written (cut-call.ts), set at its START and gone from the next
// write, which comes once its result is in `messages`. Read once, by the resume that repairs the history after a cut.
type BgRunSnap = { p: StartRunPayload; tabId: number; messages: NeutralMessage[]; sub?: import("../contract").SubcallUsage; leftTabs?: number[]; version?: string; ts?: number; inFlight?: InFlightCall };

const BGRUN_KEY = (runId: string): string => `ml_bgrun_${runId}`;
defineState({
    id: "run.in-flight", scope: "run", realm: "worker", audience: "model", lostOn: ["turn-end"],
    describe: "The tool call the run was on when its snapshot was last written (the tool's name only), so a resume after the worker stopped mid-call tells the model that call may or may not have taken effect.",
    read: ({ runId }) => (runId ? bgRuns.get(runId)?.inFlight?.tool : undefined),
});

// This extension build's version — stamped on every snapshot so a snapshot written by a PREVIOUS version
// (a reload/update happened) is recognised and invalidated on hydrate rather than silently resumed.
const EXT_VERSION: string = (() => { try { return chrome.runtime?.getManifest?.().version || ""; } catch { return ""; } })();

/** Snapshot a live run to storage so a worker evicted mid-run can resume it: called before the first step and
 *  after each one. The in-memory maps are the fast path; this is what makes an interrupted run resumable. */
export const persistRun = (runId: string, snap: BgRunSnap): void => {
    // Stamp version + a fresh timestamp on every write so hydrate can tell a live (evicted-seconds-ago) run
    // from a zombie (bgRunResumable), and reject a cross-version snapshot outright.
    try { void chrome.storage?.local?.set({ [BGRUN_KEY(runId)]: { ...snap, version: EXT_VERSION, ts: Date.now() } }); } catch { /* storage unavailable */ }
};

/**
 * The model a person switched a run to (`session.model`), by run. Read at every model call, so a running loop takes it
 * at its next step, and applied when a finished run is resumed or a handle starts its next turn with the model it was
 * built with. Kept in storage, since the switch has to outlive the worker the way the run does.
 */
const runModels = new Map<string, string>();
const RUN_MODELS_KEY = "ml_run_models";
/** More would be sessions nobody switches back to; the oldest go first. */
const RUN_MODELS_MAX = 200;
defineState({
    id: "run.model", scope: "session", realm: "worker", audience: "model", lostOn: [],
    describe: "The model a person switched the run to, which its next model call uses.",
    read: ({ runId }) => (runId ? runModels.get(runId) : undefined),
});
try {
    void chrome.storage?.local?.get(RUN_MODELS_KEY).then((got) => {
        const saved = (got?.[RUN_MODELS_KEY] ?? {}) as Record<string, string>;
        for (const [runId, model] of Object.entries(saved)) if (!runModels.has(runId) && typeof model === "string") runModels.set(runId, model);
    }).catch(() => { /* storage unavailable: switches made before the restart are lost */ });
} catch { /* no storage (a test harness) */ }

function saveRunModels(): void {
    while (runModels.size > RUN_MODELS_MAX) runModels.delete(runModels.keys().next().value!);
    try { void chrome.storage?.local?.set({ [RUN_MODELS_KEY]: Object.fromEntries(runModels) }).catch(() => {}); } catch { /* storage unavailable */ }
}

/** The model a run was switched to, or undefined when nobody switched it. */
export const runModelFor = (runId: string): string | undefined => runModels.get(runId);

/** Switch a run's model from its next model call, and its resumable snapshot with it. */
export function switchRunModel(runId: string, model: string): void {
    runModels.delete(runId);   // re-inserted last, so the cap drops the oldest switch rather than this one
    runModels.set(runId, model);
    const held = bgRuns.get(runId);
    if (held) held.p = { ...held.p, model };
    saveRunModels();
}

/** Forget a run's switch: the session was deleted. */
export function forgetRunModel(runId: string): void {
    if (runModels.delete(runId)) saveRunModels();
}

/** Drop a settled run's storage snapshot — it is only there to survive an eviction, and the run no longer can. */
export const deleteRun = (runId: string): void => {
    try { void chrome.storage?.local?.remove(BGRUN_KEY(runId)); } catch { /* storage unavailable */ }
    if (handedToWorker.delete(runId)) saveHandedToWorker();
};

// Purge EVERY persisted background run (storage + any already-hydrated in-memory state). Called on an
// extension install/update (a deliberate reload / a version bump): in-flight runs must NOT survive it — their
// snapshot may be from old code, and a reload is often exactly how you try to kill a runaway.
export async function purgeAllBgRuns(): Promise<void> {
    try {
        const all = await chrome.storage.local.get(null);
        const keys = Object.keys(all || {}).filter(k => k.startsWith("ml_bgrun_"));
        if (keys.length) await chrome.storage.local.remove(keys);
    } catch { /* storage unavailable */ }
    if (handedToWorker.size) { handedToWorker.clear(); saveHandedToWorker(); }
    // Drop anything hydrate already loaded this spawn so a page load can't re-adopt + resume it.
    for (const runId of [...hydratedRuns]) {
        const snap = bgRuns.get(runId);
        if (snap) untrackRun(snap.tabId, runId);
        bgRuns.delete(runId); hydratedRuns.delete(runId); releaseSessionTokens(runId);
    }
    resurrectedRuns.clear();
}

// On SW startup: rehydrate any in-flight runs from storage into bgRuns + re-track them against their tab
// (activeRuns/runRebuilds) so the nav sensor + re-adopt find them. A run then continues via the existing
// resume path (page-driven today; auto-resume-on-readopt is the next slice). No-op on a first, clean spawn.
// Runs loaded from storage on THIS SW spawn = INTERRUPTED (evicted mid-flight, never settled — their storage
// snapshot outlived them). A fresh page re-adopt AUTO-RESUMES these (part 2); a run that merely COMPLETED
// (its snapshot was deleted in the finally) is not here, so it's never re-driven.
export const hydratedRuns = new Set<string>();

// Runs RESURRECTED from storage after an SW respawn (hydrated → auto-resumed). CONTENT_READY moves a runId
// here as it marks the adopt `resume:true` (and clears it from hydratedRuns). RESUME_RUN reads it to know
// the surface LOST this run's session (the respawn wiped in-memory + the replay buffer), so it must RE-EMIT
// the `agent` start — a visible, Stoppable row — instead of silently resuming into a ghost.
export const resurrectedRuns = new Set<string>();
defineState({
    id: "run.interrupted", scope: "run", realm: "worker", audience: "human", lostOn: ["worker-eviction"],
    describe: "Whether a worker restart interrupted the run, and whether it was resumed afterwards.",
    read: ({ runId }) => (runId && (hydratedRuns.has(runId) || resurrectedRuns.has(runId))
        ? { resumed: resurrectedRuns.has(runId) } : undefined),
});

/** Rebuild the run maps from storage when the worker starts again, so a run the eviction interrupted is resumable
 *  rather than lost. Awaited through `hydrationDone` by anything that would otherwise read an empty map. */
export async function hydratePersistedRuns(): Promise<void> {
    try {
        const all = await chrome.storage.local.get(null);
        for (const [k, v] of Object.entries(all)) {
            if (!k.startsWith("ml_bgrun_") || !v) continue;
            const snap = v as BgRunSnap;
            const runId = snap.p?.runId;
            if (!runId || typeof snap.tabId !== "number" || bgRuns.has(runId)) continue;
            // Invalidate a snapshot from a different extension version (reload/update) or a stale one (zombie):
            // delete the storage key and never resume it. Un-stamped legacy snapshots fail the version check
            // here too — the self-heal for zombies written before this guard existed.
            if (!bgRunResumable(snap, EXT_VERSION, Date.now())) { deleteRun(runId); continue; }
            bgRuns.set(runId, snap);
            hydratedRuns.add(runId);
            if (snap.p.crossPage !== false) trackRun(snap.tabId, runId, snap.p.rebuild);
        }
        // A run handed to the worker after its last checkpoint: its snapshot still says the page built it.
        const handed = all[HANDED_KEY];
        if (Array.isArray(handed)) for (const runId of handed) {
            // Only a run restored here: one whose snapshot is gone has nothing left to hand back.
            if (typeof runId !== "string" || !bgRuns.has(runId)) continue;
            handedToWorker.add(runId);
            markWorkerRun(runId);
        }
        // Stored again without the ids whose snapshot is gone (dropped above as stale, or deleted before the hand-over
        // was stored, as a settled run's is): a page may start a new run under such an id, and an entry left behind
        // would hand that run to the worker at the next restart.
        if (handed !== undefined && (!Array.isArray(handed) || handed.length !== handedToWorker.size)) saveHandedToWorker();
    } catch { /* storage unavailable / empty */ }
}

/** Resolves once the persisted runs are back in the maps. Await it before answering a question about which runs
 *  exist: on a fresh worker the maps are empty until this settles, which reads as "the run is gone". */
export const hydrationDone: Promise<void> = (typeof chrome !== "undefined" && chrome.storage?.local) ? hydratePersistedRuns() : Promise.resolve();

// Per-run steering inbox (a.say() mid-run): the SW-side twin of the page loop's control.inbox. INJECT_MESSAGE
// pushes here (only the owning tab may); the run's loop drains it at each step boundary (deps.drainInbox).
// Present only while a run is live (set at start, deleted in finally).
export const runInboxes = new Map<string, { tabId: number; queue: { id?: string; text: string; origin?: import("../contract/contract-run").PromptOrigin; images?: string[]; /** A detached call's result (sw-tasks.ts), not a person's message: only sw-tasks.ts sets it. */ task?: string; /** That result's stored whole, cut from its text, and its length. */ value?: string; chars?: number }[] }>();
defineState({
    id: "run.mailbox", scope: "run", realm: "worker", audience: "human", lostOn: ["worker-eviction", "turn-end"],
    describe: "Messages sent to the run that it has not read yet; it reads them at its next step.",
    read: ({ runId }) => runId ? runInboxes.get(runId)?.queue.map((m) => ({ text: m.text, origin: m.origin ?? null })) : undefined,
});

// ---- Cross-page persistence (Variant A; design tmp/cross-page-agent.md) ----
// A background-hosted run delegates each DOM tool to its tab by tabId. When the page NAVIGATES the old
// document — and the toolset it registered — is destroyed and the new document loads a fresh, EMPTY toolset;
// firing the next delegated tool into that gap hits "no active agent run on this page". The barrier holds a
// delegated send while the tab is mid-navigation and releases when the new document RE-ADOPTS the run
// (rebuilds + re-registers its toolset — the CONTENT_READY → adopt round-trip). `activeRuns` maps a tab to
// the run ids it hosts so the webNavigation sensor knows which tabs to watch. See nav-barrier.ts.
export const navBarrier = createNavBarrier();

export const activeRuns = new Map<number, Set<string>>();   // tabId → runIds hosted in that tab

/** Records a mechanic for whichever run(s) this TAB is hosting — the shape every tab-keyed emitter needs, since
 *  the machinery that reloads a discarded tab or attaches a debugger is addressed to a tab and the log is read
 *  per run. Silent when no run is on the tab: this log is a run's, and there is no run to tell. */
export const noteRunMechanic = (tabId: number, report: Parameters<typeof recordRunLog>[1]): void => {
    for (const runId of activeRuns.get(tabId) ?? []) recordRunLog(runId, report);
};

// A PAGE-HOSTED run's loop lives in the page, so there is no runId the worker can vouch for: `derefByRun` is empty and
// `activeRuns` holds only runs WE host. Its values are therefore held for the TAB, under this session name. Nothing the
// page sends names it — the worker claims a value at the moment it DISCLOSES that value's key to the tab (the only way
// a key ever reaches a page), so a claim is a record of what this worker handed over rather than an assertion by the
// page, and a key from anywhere else reads nothing. Released when the document that was handed it goes: a page-hosted
// loop dies with its document, so a main-frame navigation ends the entitlement along with the run that held it.
export const pageValueSession = (tabId: number): string => `page:${tabId}`;

// The rebuild-config for each LIVE cross-page run (runId → RebuildConfig), set at START and cleared in the
// run's finally. bgRuns only stores a snapshot at run COMPLETION, so a MID-run navigation reads this instead.
export const runRebuilds = new Map<string, import("../contract").RebuildConfig>();

// Overlay/off REPLAY buffer (cross-page): a background-hosted, cross-page-capable run's FULL debug-event
// stream per tab, so a FRESH page after a same-site navigation can rebuild the run's card MID-run (with its
// history) instead of only catching the tail. Kept separate from the DevTools debugBuffer (further below) so
// the two surfaces' replay don't entangle. Bounded ring; cleared when the tab's runs end (untrackRun).
export const runReplayBuffer = new Map<number, unknown[]>();
// The same ring for a run with NO tab (no-tab.ts), by RUN: one ring under the sentinel would mix every such run. Filled by
// `bufferReplay` and by a tab's ring when it closes (`detachTabRuns`), taken whole by a move onto a tab (move-run.ts).
export const noTabReplay = new Map<string, unknown[]>();   // state: cache — a card rebuilt late loses its history, nothing else

const REPLAY_CAP = 400;   // drop-oldest (screenshots are big)

// The document each tab's replay was last sent to. A page sends CONTENT_READY whenever it likes (PAGE_ADOPT_HELLO), and
// each one replayed the whole history into the card again, which repeats every unsequenced row the person reads.
export const replayedTo = new Map<number, string>();   // state: plumbing

// The destination page's pageInfo, captured on re-adopt (RUN_READOPTED) and consumed ONCE by the navigate
// tool call awaiting it — so a nav's result carries the new page's context (orient-on-nav). Keyed by tab, with the
// document that sent it, so a caller can refuse the one its navigation left.
export const readoptPageInfo = new Map<number, { info: string; doc?: string }>();

/** Keep one event in a tab's replay ring, so a page that loads LATE can rebuild the run's corner card. */
export const bufferReplay = (tabId: number, event: unknown): void => {
    if (isNoTab(tabId)) {
        const runId = (event as { id?: unknown })?.id;
        if (typeof runId !== "string") return;
        let ring = noTabReplay.get(runId);
        if (!ring) { ring = []; noTabReplay.set(runId, ring); }
        pushReplay(ring, event, REPLAY_CAP);
        return;
    }
    let buf = runReplayBuffer.get(tabId);
    if (!buf) { buf = []; runReplayBuffer.set(tabId, buf); }
    pushReplay(buf, event, REPLAY_CAP);
};

// KEEPING A RUN'S TAB. The browser discards a background tab under memory pressure (and, with Memory Saver on,
// just for being in the background a while), which takes the document — and with it the toolset the run delegates
// to — without any navigation to notice. `autoDiscardable: false` is the one hint Chrome offers, and a tab hosting
// a run is the clearest case there is for it: the person is waiting on work happening in there.
//
// The pin has to be UNDONE, including when this worker never gets the chance. The ids are kept in
// storage.session, which outlives an eviction and does not outlive the browser — the same life as the flag
// itself — so `reconcileTabPins` on the next worker can release a tab whose run did not come back with it.
const PINNED_TABS = "ml_pinned_tabs";

const setPinned = async (tabId: number, on: boolean): Promise<void> => {
    try {
        await chrome.tabs.update(tabId, { autoDiscardable: !on });
        const held = new Set<number>(((await chrome.storage.session.get(PINNED_TABS))[PINNED_TABS] as number[] | undefined) || []);
        if (on) held.add(tabId); else held.delete(tabId);
        await chrome.storage.session.set({ [PINNED_TABS]: [...held] });
    } catch { /* the tab went: nothing to pin, and nothing to release */ }
};

/** Ask the browser not to discard a tab while we are hosting a run in it (and to stop asking once we are not). */
export const keepTabAwake = (tabId: number, on: boolean): void => { if (!isNoTab(tabId)) void setPinned(tabId, on); };

/** Release every tab this worker's PREDECESSOR pinned and did not get to release — an eviction mid-run leaves the
 *  flag set with nobody left who knows why. Run after the rehydrate, so a run that came back keeps its tab. */
export const reconcileTabPins = async (): Promise<void> => {
    try {
        const held: number[] = ((await chrome.storage.session.get(PINNED_TABS))[PINNED_TABS] as number[] | undefined) || [];
        const keep = held.filter((id) => activeRuns.has(id));
        for (const id of held) if (!activeRuns.has(id)) await chrome.tabs.update(id, { autoDiscardable: true }).catch(() => { /* gone */ });
        if (keep.length !== held.length) await chrome.storage.session.set({ [PINNED_TABS]: keep });
    } catch { /* no session storage, or no tabs: nothing to reconcile */ }
};

/** Register a run against its tab so the navigation sensor watches it, and decide what that tab's replay buffer
 *  keeps: a fresh run wipes it, a RESUME of the same run must not (a resume never re-emits the `agent` start). */
export const trackRun = (tabId: number, runId: string, rebuild?: import("../contract").RebuildConfig): void => {
    // A run with no tab keeps its rebuild (a move onto a tab adopts from it) and registers on no tab: nothing to watch or pin.
    if (isNoTab(tabId)) { if (rebuild) runRebuilds.set(runId, rebuild); return; }
    const s = activeRuns.get(tabId) ?? new Set<string>();
    // A fresh run on an IDLE tab starts a clean replay buffer — drop a prior COMPLETED run's retained history
    // (see untrackRun) so a new run's replay isn't polluted by the last one's. But a RESUME of a run still in
    // bgRuns (a follow-up turn under the SAME hash) MUST keep the buffer: a resume never re-emits the `agent`
    // start, so if the turn then navigates, the destination page's card has NO session to rebuild from and
    // shows blank (the reported "HUD gone after a resume that navigates"). Same run resuming → keep; a
    // different new run → wipe.
    if (!s.size && !bgRuns.has(runId)) runReplayBuffer.delete(tabId);
    s.add(runId); activeRuns.set(tabId, s);
    if (rebuild) runRebuilds.set(runId, rebuild);
    keepTabAwake(tabId, true);
    recordRunLog(runId, { subsystem: "tab", kind: "pinned", reason: "hosting", detail: { tab: tabId } });
};

// True if a COMPLETED-but-resumable run still lives on this tab (bgRuns keeps a snapshot at completion for a
// follow-up resume). Such a run's HUD replay buffer must survive untrackRun so a page that loads LATE (on-click
// site access, or a reload after the run finished) can still rebuild its corner card. Dropped on tab close /
// after a one-time completed replay / when a fresh run starts.
export const tabHasBgRun = (tabId: number): boolean => { for (const r of bgRuns.values()) if (r.tabId === tabId) return true; return false; };

/** End a TURN: drop its per-turn resolver and its tab registration. Deliberately NOT the session's pointer store,
 *  whose life is the run's — see the header. */
export const untrackRun = (tabId: number, runId: string): void => {
    runRebuilds.delete(runId);
    derefByRun.delete(runId);   // the resolver is a per-TURN closure over that turn's loop — it must not outlive it
    contextByRun.delete(runId);
    turnByRun.delete(runId);
    // NOT tokensByRun: this runs in each TURN's finally (the run stays resumable in bgRuns), so dropping the
    // pointer store here emptied it between turns — the exact bug the session-scoped store was meant to fix.
    // Its life is the SESSION's, so it is released with the bgRuns entry instead (see releaseSessionTokens).
    releaseRunTab(tabId, runId);
};

/** Take a run off a tab's registration, and when it was the tab's last, let the tab go (its pin, its barrier, its
 *  replay unless a resumable run is still on it). The tab half of {@link untrackRun}; a move (move-run.ts) calls it
 *  alone, since the run's own per-turn state is not the tab's to drop. */
export const releaseRunTab = (tabId: number, runId: string): void => {
    const s = activeRuns.get(tabId);
    if (!s) return;
    s.delete(runId);
    if (!s.size) {
        activeRuns.delete(tabId); navBarrier.forget(tabId); readoptPageInfo.delete(tabId);
        keepTabAwake(tabId, false);   // nothing of ours is waiting on this tab any more
        recordRunLog(runId, { subsystem: "tab", kind: "released", detail: { tab: tabId } });
        // Keep the replay buffer if a just-completed run is still resumable on this tab (bgRuns.set ran in the
        // run's .then, before this .finally) — a late/reloaded page replays it once (CONTENT_READY). Else drop it.
        if (!tabHasBgRun(tabId)) runReplayBuffer.delete(tabId);
    }
};

// Pointer resolvers for background-hosted runs, keyed by runId — handed over by the loop at start (tokenSink)
// so a page-side tool's `ml.dereference` can read THIS run's captured outputs. Deleted when the run ends.
export const derefByRun = new Map<string, import("./worker-readonly-ml").RunDeref>();
/** The pointer reads sent with a run's in-flight approved `exec` (named-reads.ts): a stored table's columns are read
 *  for that call only when its key is among them (VALUE_COLUMNS). Set and cleared around the one call. */
export const execReads = new Map<string, import("../pointers/named-reads").PreRead[]>();   // state: plumbing

/** The live turn's context snapshot per background-hosted run (the loop's `contextSink`): what `ml.current` and the
 *  state inspector read while a turn runs. A per-TURN closure like `derefByRun`, dropped with it in `untrackRun`;
 *  between turns `run.messages` reads the history `bgRuns` kept instead. */
export const contextByRun = new Map<string, (extra?: { model?: string | null; log?: readonly import("../log/run-log").RunLogEvent[] }) => CurrentSnapshot>();

/** What the live TURN holds that lives only in `hostRun`'s closure: what it was asked, and what it was allowed this
 *  turn without asking again. Set at the turn's start and dropped with it in `untrackRun`, like `contextByRun`. */
export const turnByRun = new Map<string, () => {
    task: string; images: number; origin: import("../contract/contract-run").PromptOrigin | null; startedTs: number; origins: string[]; sheets: string[];
    /** The payload the turn was hosted with: on a first turn, the only copy of the start payload (`bgRuns` has none yet). */
    payload: StartRunPayload;
}>();
defineState({
    id: "run.input", scope: "run", realm: "worker", audience: "model", lostOn: ["worker-eviction", "turn-end"],
    describe: "What the turn now running was asked: the prompt, how many images came with it, and where it was typed.",
    read: ({ runId }) => {
        const t = runId ? turnByRun.get(runId)?.() : undefined;
        return t && { task: t.task, images: t.images, origin: t.origin, startedTs: t.startedTs };
    },
});
defineState({
    id: "grants.turn", scope: "run", realm: "worker", audience: "human", lostOn: ["worker-eviction", "turn-end"],
    describe: "What this turn may do without asking again: the origins it may navigate to (and fetch from), and the spreadsheets approved for python_exec.",
    read: ({ runId }) => {
        const t = runId ? turnByRun.get(runId)?.() : undefined;
        return t && { origins: t.origins, sheets: t.sheets };
    },
});

defineState({
    id: "run.messages", scope: "session", realm: "worker", audience: "model", lostOn: ["worker-eviction"], exposedAs: "ml.current.messages",
    describe: "The context the run's next model call gets, one row per message, each cut to a preview. Between turns, the history the run kept for a follow-up.",
    read: ({ runId }) => {
        if (!runId) return undefined;
        const live = contextByRun.get(runId)?.();
        return (live?.messages ?? bgRuns.get(runId)?.messages)?.map(messageRow);
    },
});
defineState({
    id: "run.meta", scope: "run", realm: "worker", audience: "model", lostOn: ["worker-eviction", "turn-end"], exposedAs: "ml.current.meta",
    describe: "What is known about each message of the live context, in the same order: its id, size in tokens, when it arrived, from which step and tool.",
    read: ({ runId }) => (runId ? contextByRun.get(runId)?.().meta : undefined),
});
defineState({
    id: "run.current", scope: "run", realm: "worker", audience: "model", lostOn: ["worker-eviction", "turn-end"], exposedAs: "ml.current.run",
    describe: "The live turn as the model sees it: the run's id, its model, the step it is on, its step budget, and when it started.",
    read: ({ runId }) => (runId ? contextByRun.get(runId)?.().run : undefined),
});

// The `@tool:` pointer store per background-hosted run, kept ACROSS the turns of one session so a follow-up
// ("how did you compute that?") can still dereference the previous turn's output. Deliberately NOT a field on
// the bgRuns record: that record is JSON-checkpointed to storage for MV3 eviction, and a Map serializes to
// `{}` — it would rehydrate as a plain object and blow up on the first read. Bounded by TokenStore.CAP, and
// dropped with the run in untrackRun. An SW eviction loses it, like the rest of the run's in-memory state.
const tokensByRun = new Map<string, TokenStore>();

/** How many SESSIONS' pointer stores to keep. Each is itself capped (TokenStore.CAP); this bounds the number
 *  of them, so a service worker that outlives many runs can't accumulate without limit. */
const MAX_TOKEN_SESSIONS = 24;
defineState({
    id: "run.pointers", scope: "session", realm: "worker", audience: "model", lostOn: ["worker-eviction"],
    describe: "The run's `@tool:` values: what each tool call returned, addressable by id, label or tool name.",
    read: ({ runId }) => {
        const all = runId ? tokensByRun.get(runId)?.all() : undefined;
        if (!all) return undefined;
        const text = contextText(runId!);
        return all.map((v) => pointerRow(v, text));
    },
});

/** The text of the run's context (the live turn's, or the history kept between turns), for finding which pointers it
 *  still mentions. Null when neither is held. */
function contextText(runId: string): string | null {
    const msgs = contextByRun.get(runId)?.().messages ?? bgRuns.get(runId)?.messages;
    return msgs ? contextTextOf(msgs) : null;
}

defineState({
    id: "run.files", scope: "session", realm: "worker", audience: "model", lostOn: [],
    describe: "The files the person attached to the run, and its long pastes, as `@file:` pointers: name, type, pages (a PDF) or lines (text), the turn each came in. Kept in the run's payload, so the pointers come back after the worker is evicted.",
    read: ({ runId }) => {
        const files = runId ? workerFiles(runId) : [];
        return files.length ? files.map((f) => ({ id: f.id, name: f.name, type: f.type, ...(typeof f.lines === "number" ? { lines: f.lines } : { pages: f.pages, read: f.read }), turn: f.turn })) : undefined;
    },
});

/** The files a run the worker built holds, from its payload (a page's payload never carries them, `pageStartPayload`). */
function workerFiles(runId: string): FilePointer[] {
    const p = bgRuns.get(runId)?.p;
    return p?.builtBy === "worker" && Array.isArray(p.files) ? p.files : [];
}

/**
 * The files attached to a session, read without making a pointer store for it: its live store's shelf, else the run's
 * payload (a worker evicted since). Empty for a session this worker does not know.
 * @param runId the session's run id
 * @returns its attached files
 */
export function attachedFilesOf(runId: string): FilePointer[] {
    const live = tokensByRun.get(runId);
    return live ? live.files.all() : workerFiles(runId);
}

/** This run's pointer store, created on the first turn and REUSED by every later turn of the same session. A store
 *  made after the worker was evicted puts the run's attached files back on its shelf. */
export const sessionTokens = (runId: string): TokenStore => {
    const existing = tokensByRun.get(runId);
    if (existing) { tokensByRun.delete(runId); tokensByRun.set(runId, existing); return existing; }   // keep it fresh
    const fresh = new TokenStore();
    for (const f of workerFiles(runId)) fresh.files.note(f);
    tokensByRun.set(runId, fresh);
    while (tokensByRun.size > MAX_TOKEN_SESSIONS) dropTokenStore(tokensByRun.keys().next().value as string);
    return fresh;
};

/** A store pushed out by newer sessions: its `@tool:` values go, but a live session's attached files stay, since their
 *  pointers come back from the payload with the next store ({@link sessionTokens}). */
function dropTokenStore(runId: string): void {
    const keep = workerFiles(runId).flatMap((f) => [f.doc, f.data]);
    if (!keep.length) { releaseSessionTokens(runId); return; }
    tokensByRun.delete(runId); releaseSessionValues(runId, keep); dropLocalTools(runId); releaseShOutputs(runId); forgetArrivalRun(runId);
}

/** What else is released with a session, registered by modules that cannot be imported here (sw-python's Python namespace).
 *  A `var` with no initializer: sw-python registers while this module is still loading (an import cycle through the router), and a `const` would be unreachable then. */
var sessionReleaseHooks: ((runId: string, reason?: ReleaseReason) => void)[] | undefined;   // state: fixed — registered at module load
/** Why a run was released while its session lives on (docs/spec/ASYNC_CALLS.md, "A run whose tab closed: the release"):
 *  its tab closed and the grace ran out, or the person pressed Stop. A release that ends the session carries none. */
export type ReleaseReason = "tab-closed" | "person";

/** Register something to release with every session ({@link releaseSessionTokens}). @param hook called with the session's run id, and the reason when the run is released but its session stays */
export function onSessionRelease(hook: (runId: string, reason?: ReleaseReason) => void): void { (sessionReleaseHooks ??= []).push(hook); }

/** Release a SESSION's pointers — only when the session itself is gone (its bgRuns entry dropped, or its store pushed
 *  out by newer sessions), never at the end of a turn. Paired with every `bgRuns.delete` so the two lifetimes cannot
 *  drift apart again. The stored values those pointers named go with them: nothing can address them any more. `reason` is
 *  given only by a release that leaves the session in place (the closed tab's deadline, the person's Stop): the hooks read
 *  it, and a task's result no turn has read is kept through it. */
export function releaseSessionTokens(runId: string, reason?: ReleaseReason): void { for (const hook of sessionReleaseHooks ?? []) hook(runId, reason); tokensByRun.delete(runId); noTabReplay.delete(runId); releaseSessionValues(runId); dropLocalTools(runId); releaseShOutputs(runId); forgetArrivalRun(runId); }

// The navigation SENSOR: a committed MAIN-frame navigation on a tab that hosts a live run means its document
// (and registered toolset) is going away → engage the barrier so the next delegated tool waits for re-adopt.
// Sub-frame navigations (frameId != 0) don't replace the run's document, so they're ignored.
/** Each tab's current main-frame URL, as navigation reports it — so a background-hosted run can tell a fetch
 *  of the page it is ON from a fetch of the page it STARTED on (see `fetchIsCurrentPage`). History-API
 *  changes count too: an SPA moves between URLs without committing a navigation. */
export const tabPageUrl = new Map<number, string>();
defineState({
    id: "run.page", scope: "run", realm: "worker", audience: "human", lostOn: ["worker-eviction"],
    describe: "The tab the run is on and the page that tab shows now, which can differ from the page it started on.",
    read: ({ runId }) => {
        const tabId = runId ? bgRuns.get(runId)?.tabId : undefined;
        return tabId == null ? undefined : { tabId, url: tabPageUrl.get(tabId) ?? null };
    },
});

/** The tabs a run was moved off during its FIRST turn, before it has a `bgRuns` entry to keep them in (move-run.ts): read by
 *  {@link keptOnRebuild}, so the turn's checkpoint and its end carry them, and dropped once the turn's end has. */
export const firstTurnLeftTabs = new Map<string, number[]>();   // state: plumbing — handed to the run's bgRuns entry at its first turn's end

/** Each live turn's TAB CELL (MOVE_RUN.md, shape (b)): the setter `hostTurn` registers for the length of the turn,
 *  through which every page send the turn makes from then on goes to the tab given. */
export const turnTabCells = new Map<string, (to: number) => void>();   // state: plumbing

/**
 * Move a live run to another tab mid-turn: its inbox, so a runtime-bound task's result reaches the run where it is now
 * and the inbox's owner check (`senderOwnsRun`) answers for the new tab only, and its turn's tab cell, so the turn's next
 * page send goes there. The tasks are keyed by run id and follow on their own. A same-tab navigation needs no re-key.
 * What is filed BY TAB (the tracking entry, the replay ring, the grants) is the caller's to move: `retabRuns` moves it
 * for a replaced tab.
 * @param runId the run
 * @param to the tab the run is on now
 * @returns false when the run has no inbox (between turns: nothing to move)
 */
export const rekeyRunInbox = (runId: string, to: number): boolean => {
    const inbox = runInboxes.get(runId);
    if (!inbox) return false;
    inbox.tabId = to;
    turnTabCells.get(runId)?.(to);
    return true;
};

/**
 * Whether a message's sender may answer for a run: this extension's own page may, proved by what the sender IS (its URL
 * under the extension's, and its extension id where the browser gives one), never by having no tab; a tab only if it is
 * the one the run's inbox is on. A run with no tab (no-tab.ts) is answered by the extension's pages alone.
 * @param sender the message's sender
 * @param runId the run the message names
 */
export const senderOwnsRun = (sender: chrome.runtime.MessageSender, runId: string): boolean => sender.tab
    ? sender.tab.id === runInboxes.get(runId)?.tabId
    : isExtensionSender(sender) && (chrome.runtime.id == null || sender.id === chrome.runtime.id);

/** A tab Chrome has handed a NEW id (`chrome.tabs.onReplaced` — a discard restored, a prerender swapped in):
 *  move everything this module files under the old one, or the run it is hosting is orphaned under an id nothing
 *  will ever send again, and the restored page's CONTENT_READY finds nothing to re-adopt. The barrier is not
 *  moved: its state belongs to the document that went away. */
export const retabRuns = (from: number, to: number): number => {
    // Read before the move: afterwards nothing is filed under the old id, which is the whole problem being fixed.
    const hosted = [...(activeRuns.get(from) ?? [])];
    const moved = moveTabKey([activeRuns, runReplayBuffer, readoptPageInfo, tabPageUrl] as Array<Map<number, unknown>>, from, to);
    for (const runId of hosted) recordRunLog(runId, { subsystem: "tab", kind: "replaced", detail: { tab: to, wasTab: from } });
    for (const snap of bgRuns.values()) if (snap.tabId === from) snap.tabId = to;
    // A live turn too: the person's answer to a gate and their steer are checked against its inbox's tab, and come from
    // the new id now; the turn's own page sends follow through its tab cell.
    for (const [runId, inbox] of runInboxes) if (inbox.tabId === from) rekeyRunInbox(runId, to);
    navBarrier.forget(from);
    return moved;
};

/**
 * A tab CLOSED: every run the worker drives on it goes on with no tab (TABLESS_RUN.md, "When a detached run ends"),
 * filed under {@link NO_TAB}, rather than ending with the tab or pointing at an id the browser may hand to another. A
 * live turn moves through its tab cell (`rekeyRunInbox`), so its next page tool is answered with how it gets a page;
 * a settled one's next turn starts with no tab. A run a page built is not moved: its loop died with the page.
 * @param tabId the tab that closed
 * @returns the runs now with no tab
 */
export const detachTabRuns = (tabId: number): string[] => {
    if (isNoTab(tabId)) return [];
    const moved = new Set<string>();
    for (const [runId, snap] of bgRuns) if (snap.tabId === tabId && isWorkerRun(runId)) { snap.tabId = NO_TAB; moved.add(runId); }
    for (const [runId, inbox] of runInboxes) if (inbox.tabId === tabId && isWorkerRun(runId)) { rekeyRunInbox(runId, NO_TAB); moved.add(runId); }
    // Its card's history, out of the closed tab's ring (dropped with the tab), so a move onto a tab rebuilds the card.
    const ring = runReplayBuffer.get(tabId) ?? [];
    for (const runId of moved) {
        const mine = ring.filter((e) => (e as { id?: unknown })?.id === runId);
        if (mine.length) noTabReplay.set(runId, [...(noTabReplay.get(runId) ?? []), ...mine].slice(-REPLAY_CAP));
    }
    for (const runId of moved) recordRunLog(runId, { subsystem: "tab", kind: "no-tab", reason: "tab-closed", detail: { wasTab: tabId } });
    return [...moved];
};

/**
 * Whether a run is still HELD with no tab: the worker keeps it (settled and resumable, or a turn running) and it is
 * filed under {@link NO_TAB}. False for a finished session whose tab closed and that this worker no longer holds, so
 * the session list never marks those (`background.noTab`, sw-task-rows.ts's reader).
 * @param runId the run
 * @returns true for a held run with no tab
 */
export const runHasNoTab = (runId: string): boolean => isNoTab(runInboxes.get(runId)?.tabId ?? bgRuns.get(runId)?.tabId);

/** The key a state read for one run needs: the run, and the tab it is on (the grants are filed by tab). */
export const stateKeyFor = (runId: string): { runId: string; tabId?: number } => {
    // The tab HOSTING it now first: `bgRuns` holds a run only once a turn has settled, so a first turn has no entry yet.
    for (const [tabId, ids] of activeRuns) if (ids.has(runId)) return { runId, tabId };
    return { runId, tabId: bgRuns.get(runId)?.tabId };
};
