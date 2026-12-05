// Background service worker: owns config, builds per-format request bodies,
// extracts replies, and makes the privileged (host-permissioned) fetches. All
// server JSON is genuinely opaque, so it's typed `any`; our own data uses the
// shared contract types.
import { PageGone, forgetPageBuilt, forgetPageBuiltTab, movePageBuiltTab, notePageBuilt } from "./sw/page-route";
import { dropAllLocalTools, localToolTexts } from "./sw/sw-local-tools";
import { invocationInfo } from "./sw/sw-invocation";
import { onIsolatedMessage, pageApproved } from "./sw/sw-isolated-exec";
import { onMlCall } from "./sw/sw-ml-wire";
import { forgetHandOverTab, handOverOnCommit, handOverOnRevoke } from "./sw/nav-handover";
import { changesSiteAccess, grantableOrigin, originOf, type SiteEdit } from "./site-access";
import { requestAccess, decideRequest, waitingRequests } from "./sw/sw-access-requests";
import { ASK_REFUSED, isRequestDecision, type RequestDecision } from "./site-requests";
import { arrivalHold, arrivalSettled, forgetArrivalTab, judgeArrival } from "./sw/nav-arrival";
import { dropAllAnswerMemory } from "./sw/worker-answer";
import { LOAD_RECORDS_KEY } from "./resource/load-records";
import type { ApprovalDecision } from "./contract/contract-agent";
import type { StartRunPayload, SetApprovalPayload, CancelRunPayload, InjectMessagePayload } from "./contract/contract-messages";
import { modelFilterAllows, publicConfig } from "./contract/contract-config";
import { googleSheetId } from "./dom/dom";
import { browserInfo, cropDataUrl } from "./util";   // the fork's settings scheme (page-context Browser line); cropDataUrl for the test-only __mlWorkerCropForTest
import { workerRaster } from "./raster";
import { ensureDebuggerAttached, releaseDebugger, cdpClick, cdpScreenshot, cdpShadowResolve } from "./sw/sw-cdp";   // CDP/debugger layer (strict-CSP exec, trusted click/type, host-grant-free screenshot)
import { CAPTURE_RETRIES, CAPTURE_RETRY_MS, captureOwnTab, captureShowingTab, NOT_SHOWING } from "./sw/sw-capture";
import { placementRefusal, placementText, PrivacyRefused, sessionCovered } from "./sw/sw-privacy";
import { PlacementRefused } from "./privacy-placement";
import { buildWorkerTools, workerSpend, runChat } from "./sw/worker-tools";
import { captureRunTab, workerShot, workerVisionChat, dropAllVisionMemory } from "./sw/worker-vision";   // the worker's vision pieces, test-only until a tool uses them
import { workerVisionHost, onWorkerHost, useRasterForTest } from "./sw/worker-vision-host";   // the worker's vision host: the verify uses it; the hook below drives it directly
import { workerAnswerMedia, workerMint, workerPythonImage } from "./sw/worker-media";   // the answer's media and python's image in the worker: the hook below drives them
import { checkVerifyRequest } from "./sw/worker-verify";
import { workerLook } from "./sw/worker-look";
import { workerLocate } from "./sw/worker-locate";
import { fetchSheetCsv, SHEET_URL_OK, sheetNameFromDisposition } from "./sw/sw-fetch";   // outbound fetch layer (ml.fetch, rendered fetch, credentialed Google Sheets CSV)
import { executeServerTool, serverToolResult } from "./sw/sw-tools";   // run ONE OpenWebUI-configured tool ourselves (privileged fetch)
import { fetchOllamaInfo, getConfig, fetchLLM, streamLLM, prepareRequest, observeRequests, modelCapabilities, listAvailableModels, listServerTools, setModel, listLoadedModels, unloadModels, modelCapabilitiesBatch, embedTexts } from "./sw/sw-llm";   // LLM request/response layer (config, per-format request build, chat calls, model plumbing)
import { subscribeResourceEvents, recentFrames, resourceStreamStatus } from "./sw/sw-events";
import { energyRequest, cutOpenStretches, watchPower } from "./sw/sw-energy";
import { pythonNamespaceDropped, configureSessionCommands, filesCommitted, handleSessionTitle, ingestSessionEvent, sessionPageMoved, sessionPageGone, keepSession, liveHeldSessions, saveChatSession, senderPage, serveSessionsPort, sessionServer, sessionStorageStats, sessionStore, storageReport } from "./sw/sw-sessions";   // the cross-tab session index the chat page reads
import { backupAction, backupFailure } from "./sw/sw-backup";   // backup and restore, for Settings
import { folderAction } from "./sw/sw-archive";   // the session archive's folder, for Settings
import { ensureHubRuntime, hubDevices, hubLog, hubState, revokeHubDevice, stopHubRuntime } from "./sw/sw-hub";   // this browser as a runtime on a hub
import { housekeeping, handleHousekeepingReport, handleHousekeepingDump, handleJobsDump, senderOrigin } from "./sw/sw-housekeeping";
import { handleRunLogDump } from "./sw/sw-run-log";
import { handleRunStateDump } from "./sw/sw-run-state";
import { releaseSessionValues, startValueSweeps, valueHolders, readStoredColumns } from "./sw/sw-values";   // where a table larger than its preview lives (docs/spec/POINTER_VALUES.md)   // what the system decided on its own (docs/dev/housekeeping.md)
import { costCalls } from "./sw/sw-prices";
import { sessionFakeForms } from "./sw/sw-fake-key";   // code reads a stored table faked (ruling 133)
import { PendingApprovalDescriptor, pendingApprovals, externallyResolvable, externalApprovals, resolveApproval, fetchConsent, credFetchGrants, senderTrust, serverToolKey, tabGrants } from "./sw/sw-consent";
import { syncPresence, isVisible, presence, injectRunTools, injectPageScripts, SITE_REQUESTS_KEY } from "./sw/sw-presence";
import { isExtensionSender, senderFacts, editSiteAccess, pageRefusal, agentRefusal, readSiteLists, selfApprovalFacts, senderSelfApproves, siteLevels, siteSchemaReady, upgradeNotice, dismissUpgradeNotice } from "./sw/sw-site-access";
import { policiesReady, forgetRunPolicies, addGlobalPolicy, editPolicy, removePolicy, policyView, sessionPolicies, removeFromSession, isFilesRule } from "./sw/sw-policies";
import { POLICY_LABEL_MAX, POLICY_SOURCE_MAX } from "./sw/policy-valid";
import { addManifest, manifestView, removeManifest } from "./sw/sw-manifests";
import { librariesReady, removeLibrary, storedLibraries } from "./sw/sw-libraries";
import { checkDraft } from "./sw/sw-manifest-proposal";

import { bringableSessions, bringHere } from "./sw/bring-here";
import { detachRun } from "./sw/move-run";
import { isWorkerRun, withoutWorkerSession, makeWorkerRun, runStartedBy, dropHandedMemoryForTest, runControllers, runInboxes, bgRuns, activeRuns, runRebuilds, runReplayBuffer, replayedTo, hydratedRuns, resurrectedRuns, readoptPageInfo, hydratePersistedRuns, navBarrier, pageValueSession, hydrationDone, purgeAllBgRuns, bufferReplay, derefByRun, contextByRun, turnByRun, workerRunsStarting, execReads, deleteRun, releaseSessionTokens, tabPageUrl, switchRunModel, forgetRunModel, retabRuns, detachTabRuns, runHasNoTab, senderOwnsRun, reconcileTabPins, startingControllers, abortStart, startingOwnedBy } from "./sw/sw-runs";
import { cancelPageTasks, detachTask, dropAllTaskMemory, resetTaskChain, taskAction, type TaskOutcome } from "./sw/sw-tasks";
import { refreshTaskRow, setNoTabReader, setReleaseAtReader, syncTaskRows } from "./sw/sw-task-rows";
import { onTabClosed, releaseAtOf, restoreReleases } from "./sw/sw-release";
import { moveTabKey } from "./sw/tab-replaced";
import { relayDebugEvent, resetDebug, debugBuffer, serveDevtoolsPort } from "./sw/sw-debug";   // the DevTools panel's copy of the page debug stream
import { startBackgroundRun, delegateStreams, hostRun, WORKER_RUN_REFUSED } from "./sw/sw-run-host";
import { pageInject } from "./sw/sw-page-turn";
import { navigationSettled, configureStartApproval, dropRevoked, openedByRun, claimPersonTurn, personClaimed, recordNotStarted, resolveStart, cancelStarts, cancelAllStarts, waitingStarts } from "./sw/sw-start-approval";
import { panelWaits } from "./sw/sw-badge";   // the toolbar badge: what is waiting for the person, per tab
import { AGENT_LEVEL_TYPES, PAGE_STARTED_TYPES, PAGE_UNGATED_TYPES, RUN_CONTROL_TYPES } from "./page-relay";
import type { SiteRunEvent } from "./contract/contract-debug";
import { START_REFUSED } from "./agent-start";
import { startUserRun, userRunAction, steerRun, noteRefusedTurn, noteRunLine } from "./sw/sw-run-start";
import { ImagesRefused } from "./image-gate";
import { FilesRefused, cleanFiles, isPdfFile, pdfToPageRun, textFiles } from "./attached-files";
import { adoptOnTab } from "./sw/adopt-run";
import { pageRebuild } from "./agent/run-assembly";
import { runControlPayloadError } from "./sw/run-payload-check";
import { asIsTokens, forBackendFromPage, forPage, forTurn, scanTurn, withAsIs } from "./sw/sw-scrub";   // error text bound for a page, without the config's secrets; a page's model request, without a registered secret
import { TurnUnreadable } from "./secret-registry";
import { secretRegistryOp } from "./sw/sw-secret-registry";
import { addFilesRule, filesHideList, removeFilesRule, signalFilesHideChanges } from "./sw/sw-files-hide";
import { pythonPrewarm, pythonExec, pythonInterrupt, relayPyStdout, deletePythonRun, dropPythonLibraries, pythonReaped, filesAttached, filesSecretForms, filesSpliced, filesQuota, filesLost, pythonStarted, pythonDone } from "./sw/sw-python";
import { focusLineFor } from "./sw/sw-focus";
import { chatHashFor, openChatPage } from "./sw/sw-open-chat";
import { eventSession, pageMayWrite, withoutPageWhy, WORKER_ONLY_KINDS, type WorkerClaim } from "./event-admission";   // what a page may add to a session the worker speaks for
import { fetchUrlFor, pageFetchCaller } from "./sw/sw-fetch-url";
import { watchRedirects } from "./sw/sw-redirects";
import { fetchImageDataUrl } from "./sw/sw-image-fetch";
import { approvalKey } from "./approval-key";
import { raiseAsk } from "./sw/sw-asks";
import { probeShell, refreshShell, shellStatus, shellStatusRead } from "./sw/sw-shell";
import { toPageUi, notePage, forgetTab, syncAllPanels, servePanelPort, startGesture, tabHidden, cuePanel, panelOpen, HL_POSITIONS } from "./sw/sw-side-panel";
import { checkReadPlan } from "./table/table-plan";


// In-flight FETCH_LLM AbortControllers, keyed by the page's requestId, so an ABORT_TASK message
// (ml.agent's signal fired) can cancel the actual fetch. Deleted when the request settles.
const inflight = new Map<string, AbortController>();

// The EXTERNAL approval channel (idea #2). Reachable ONLY from the service-worker realm — Playwright's
// `serviceWorker.evaluate(...)` today, a desktop orchestrator via onMessageExternal / native messaging
// later — NEVER from the page main world (a web page has no chrome.runtime and can't reach this realm), so
// it grants no new power to a hostile page: it's the same unforgeable gate, opened by an automated driver
// instead of a human click. `list()` enumerates the pending gates (with what each is approving); `resolve()`
// approves/denies one by key. A driver can therefore run the whole agent HEADLESS while the browser gate
// still blocks until the driver decides. See docs / tests/e2e for the harness wiring.
(globalThis as unknown as { __mlApprovals?: unknown }).__mlApprovals = {
    // Only OPTED-IN gates (approvalRouting "both"/"external") are visible/resolvable here — a default "ui"
    // run stays human-only, so an orchestrator can't approve a run that never asked to be driven externally.
    list: (): PendingApprovalDescriptor[] => externalApprovals(),
    resolve: (key: string, decision: boolean | ApprovalDecision): boolean => {
        const entry = pendingApprovals.get(key);
        if (!entry || !externallyResolvable(entry.descriptor)) return false;   // unknown, or a UI-only gate
        const norm: ApprovalDecision = (decision === true || (typeof decision === "object" && !!decision && (decision as { approved?: boolean }).approved))
            ? { approved: true, source: "external" }
            : { approved: false, feedback: (typeof decision === "object" && decision && (decision as { feedback?: string }).feedback) || undefined, source: "external" };
        return resolveApproval(key, norm);
    },
};

// Resolves once the startup rehydrate is done — CONTENT_READY awaits it so a page loading right after an SW
// respawn doesn't miss the in-flight run (the respawn race).
// Logs this worker's start, and infers the previous one's eviction from a heartbeat it left in storage.session.
void housekeeping.start();
// The energy hold (sw-energy.ts): a record a dead worker left open is marked cut first, then every session's model
// call is heard, so a local runtime's draw is watched while it generates; every stream says whether its box reports power.
void cutOpenStretches();
watchPower();
observeRequests(energyRequest);
// A worker evicted mid-run leaves its tabs pinned against discard with nobody left who knows why. After the
// rehydrate — so a run that came back keeps its own tab — release the ones that did not.
void hydrationDone.then(() => reconcileTabPins());
// A run whose tab closed while no worker ran (or whose deadline fell then) is released now; the session row shows a deadline that is set.
setReleaseAtReader(releaseAtOf);
void hydrationDone.then(() => restoreReleases());
// The value store's idle sweep: now, and on an alarm, since a worker evicted mid-run never releases what its session held.
startValueSweeps(liveHeldSessions);   // its first pass releases held rows no session can end any more

// TEST-ONLY (reachable only from the SW realm via serviceWorker.evaluate, like __mlApprovals — no page can
// reach it, and nothing in prod calls it): simulate an MV3 eviction by dropping all in-memory run state, then
// re-hydrating from storage as a respawn would. An orphaned (gate-suspended) loop is left dangling exactly as
// a real eviction leaves it — its finally never runs, so the storage snapshot survives. Lets an e2e exercise
// durable resume without waiting ~30s for a real eviction.
(globalThis as unknown as { __mlEvictForTest?: unknown }).__mlEvictForTest = async (): Promise<void> => {
    runControllers.clear(); runInboxes.clear(); bgRuns.clear(); activeRuns.clear();
    runRebuilds.clear(); runReplayBuffer.clear(); pendingApprovals.clear(); hydratedRuns.clear(); resurrectedRuns.clear(); readoptPageInfo.clear();
    dropAllLocalTools();
    dropAllAnswerMemory();
    dropAllVisionMemory();
    dropHandedMemoryForTest();
    dropAllTaskMemory();
    await hydratePersistedRuns();
    await syncTaskRows();
    await restoreReleases();
};
// TEST-ONLY: seed a minimal resumable bgRun for a tab, so a unit test can exercise the "don't wipe a tab that
// still has a recoverable run" guard (resetDebug / tabHasBgRun) without driving a whole run to completion.
(globalThis as unknown as { __mlSeedBgRunForTest?: unknown }).__mlSeedBgRunForTest = (tabId: number, runId: string): void => {
    bgRuns.set(runId, { p: { runId } as unknown as StartRunPayload, tabId, messages: [] });
};

// TEST-ONLY: mark a tab as hosting a live run, so a unit test can check what a page's tools may send while a run is
// on it (sw-site-access.ts) without driving a run to a standstill.
(globalThis as unknown as { __mlSeedActiveRunForTest?: unknown }).__mlSeedActiveRunForTest = (tabId: number, runId: string): void => {
    const s = activeRuns.get(tabId) ?? new Set<string>();
    s.add(runId); activeRuns.set(tabId, s);
};
// TEST-ONLY (SW realm only, like the ones above): what the worker holds for runs, store by store, so a test can assert a
// refused or failed START_RUN/RESUME_RUN left nothing behind (tests/redteam-run-payload.test.mjs).
(globalThis as unknown as { __mlRunStateForTest?: unknown }).__mlRunStateForTest = () => ({
    controllers: [...runControllers.keys()], inboxes: [...runInboxes.keys()], bgRuns: [...bgRuns.keys()],
    activeRuns: [...activeRuns.entries()].map(([tab, ids]) => [tab, [...ids]]), rebuilds: [...runRebuilds.keys()],
    replayTabs: [...runReplayBuffer.keys()], deref: [...derefByRun.keys()], context: [...contextByRun.keys()], turns: [...turnByRun.keys()],
    starting: [...new Set([...workerRunsStarting, ...startingControllers.keys()])], sessions: sessionServer.index.list().map((s) => s.id.hash),
});
// TEST-ONLY (SW realm only, like the ones above): the worker's own answer to who started a run (`runStartedBy`), so a
// red-team row can ask it after a REAL flow — a start, a hand-over, an eviction, a resume — with no message type that
// would give a page the same answer (tests/redteam-run-origin.test.mjs).
(globalThis as unknown as { __mlRunStartedByForTest?: unknown }).__mlRunStartedByForTest = (runId: string) => runStartedBy(runId);
// TEST-ONLY (SW realm only): the payloads a run's next message is recorded on (the live turn's and the stored one), as
// the files' ids and the message count each carries (tests/task-starts-turn.test.mjs: a message taken back leaves neither).
(globalThis as unknown as { __mlRunPayloadsForTest?: unknown }).__mlRunPayloadsForTest = (hash: string): Array<{ files: string[]; sends: number | undefined }> =>
    [turnByRun.get(hash)?.().payload, bgRuns.get(hash)?.p].filter((p): p is StartRunPayload => !!p).map((p) => ({ files: (p.files ?? []).map((f) => f.id), sends: p.sends }));
// TEST-ONLY (SW realm only, like the two above): keep a session past the worker's life, as a run the user started with
// `persistUiRuns` on is kept, without starting one through a surface.
// A nested ask raised from inside a running step, as a consumer (ml.sh) raises one: what the surfaces, SET_APPROVAL and
// the cancel path are tested against before any consumer exists.
(globalThis as unknown as { __mlRaiseAskForTest?: unknown }).__mlRaiseAskForTest = (runId: string, seq: number, kind: string, facts: Record<string, unknown>) => raiseAsk(runId, seq, { kind, facts });
(globalThis as unknown as { __mlKeepSessionForTest?: unknown }).__mlKeepSessionForTest = (hash: string): void => keepSession(hash);
// The texts of the tools a worker-built run registered to run in the worker: what the model must read of them.
(globalThis as unknown as { __mlLocalToolTextsForTest?: unknown }).__mlLocalToolTextsForTest = (runId: string) => localToolTexts(runId);
// TEST-ONLY (SW realm only): start a run as the HUD Commander's Send does (sw-run-start.ts). The real route is the
// extension's own frame through the content-script shell, which a spec cannot click without driving the whole
// composer; a page cannot reach this, so it is no way in for one.
(globalThis as unknown as { __mlStartUserRunForTest?: unknown }).__mlStartUserRunForTest = (tabId: number, req: import("./agent/run-assembly").UserRunRequest, opts?: { keep?: boolean; approvalRouting?: "both"; answer?: true; agentFiles?: Record<string, string> }) => startUserRun(tabId, req, opts);
// TEST-ONLY (SW realm only): send a person's message into, or Continue, a run the worker built, as the sidebar and the
// HUD do (`userRunAction`). The harness's conversations with a UI-started run (converse.mjs, SURFACE=…) go through it.
(globalThis as unknown as { __mlUserRunActionForTest?: unknown }).__mlUserRunActionForTest = (hash: string, action: "send" | "continue", body: { text?: string; surface?: string }, origin?: import("./contract/contract-run").PromptOrigin) => userRunAction(hash, action, body, undefined, origin);

// TEST-ONLY (SW realm only): plug a reader into the session row's `noTab` / `releaseAt` (sw-task-rows.ts) and refresh a row, as the
// move-run lane and the release build will. A page cannot reach this.
// A run with no tasks is marked as held with no tab only by this lane's word (sw-task-rows.ts asks it for a 0/0 run).
setNoTabReader(runHasNoTab);
(globalThis as unknown as { __mlTaskRowReadersForTest?: unknown }).__mlTaskRowReadersForTest = { setNoTabReader, setReleaseAtReader, refreshTaskRow };

// TEST-ONLY (SW realm only): detach a task of a run by hand, as an executor does, and get its id and a function that ends
// it with an outcome. A test of what a FINISHED task does (starts a turn, parks, shows on the session's row) needs one without driving ml.sh or Python.
// `output`, when given, is what its `task tail` reads as the program's output so far (a cited snapshot); absent, it has no tail.
(globalThis as unknown as { __mlDetachTaskForTest?: unknown }).__mlDetachTaskForTest = (runId: string, tool = "ml.sh", output?: string): { id: string; finish: (o: Partial<TaskOutcome>) => void; read: () => Promise<unknown> } => {
    let end!: (o: TaskOutcome) => void;
    const settled = new Promise<TaskOutcome>((res) => { end = res; });
    const id = detachTask(runId, { tool, startedMs: Date.now(), leaseMs: 15_000, expectMs: null,
        exec: { cancel: async () => ({ confirmed: true, text: "cancelled" }), tail: () => (output === undefined ? null : { text: output }), tailAbsent: "no tail", settled } });
    return { id, finish: (o) => end({ status: "done", text: "finished", result: null, ...o }), read: () => taskAction(runId, { op: "await", id }) };
};
// TEST-ONLY (SW realm only): the popup's "Stop all agent runs" (CANCEL_ALL_RUNS), plus every in-flight page-made model
// call, as one call: the bench cancels a cell's run when its deadline passes (tests/e2e/run-once.mjs). Resolves how many
// runs it stopped.
(globalThis as unknown as { __mlCancelAllRunsForTest?: unknown }).__mlCancelAllRunsForTest = (): Promise<number> => new Promise((resolve) => {
    for (const [, ctl] of [...inflight]) { try { ctl.abort(); } catch { /* already gone */ } }
    inflight.clear();
    route({ type: "CANCEL_ALL_RUNS" }, {}, (r?: { data?: { cancelled?: number } }) => resolve(r?.data?.cancelled ?? 0));
});

// TEST-ONLY (SW realm only): crop a data URL with the worker's raster, so tests/e2e/raster.spec.mjs can hold the real
// worker's OffscreenCanvas to the page's canvas pixel for pixel.
(globalThis as unknown as { __mlWorkerCropForTest?: unknown }).__mlWorkerCropForTest = (dataUrl: string, rect: { left: number; top: number; width: number; height: number }, dpr: number) => cropDataUrl(dataUrl, rect, dpr, workerRaster);

// TEST-ONLY (SW realm only): the worker's vision pieces (worker-vision.ts, worker-vision-host.ts, worker-verify.ts, worker-look.ts, worker-locate.ts, worker-media.ts), so tests/worker-vision.test.mjs, tests/worker-vision-host.test.mjs and tests/e2e/worker-shot.spec.mjs can drive them. `seedRun` gives a run the worker-tool
// state its sub-call spend is counted in; `spend` reads it back.
(globalThis as unknown as { __mlWorkerVisionForTest?: unknown }).__mlWorkerVisionForTest = {
    captureRunTab, workerShot, workerVisionChat, workerVisionHost, onWorkerHost, spend: workerSpend, checkVerifyRequest, workerLook, workerLocate,
    workerAnswerMedia, workerPythonImage, workerMint, runChat,
    // A vm has no OffscreenCanvas: a test draws the worker's crops with a recorder of its own.
    useRaster: useRasterForTest,
    seedRun: (runId: string, tabId: number) => { buildWorkerTools(runId, tabId, () => "", ["fetch_url"]); },
};

if (typeof chrome !== "undefined" && chrome.webNavigation?.onCommitted) {
    chrome.webNavigation.onCommitted.addListener((d) => {
        if (d.frameId === 0) tabPageUrl.set(d.tabId, d.url);
        // A worker-hosted run on the tab is on this page now (SessionSummary.currentPage).
        if (d.frameId === 0) sessionPageMoved(d.tabId, d.url);
        // Its side panel follows the new document's presence (sw-side-panel.ts), and so does where a run's UI goes.
        if (d.frameId === 0) void notePage(d.tabId, d.url);
        // The old document is gone and any page-hosted run in it with it: drop what that tab was entitled to read.
        // A BACKGROUND run survives the navigation and keeps its own per-run claim, so this never cuts one short.
        if (d.frameId === 0) releaseSessionValues(pageValueSession(d.tabId));
        // A page-built run on the tab is the worker's from here when the new document's site may not use window.ml
        // (nav-handover.ts). Started now, at the browser's report; the re-adopt and every tool send wait for it.
        if (d.frameId === 0) void handOverOnCommit(d.tabId, d.url);
        // And every live run on the tab judges the page it arrived on (nav-arrival.ts); the re-adopt waits for that too.
        if (d.frameId === 0) void judgeArrival(d.tabId, d.url);
        if (d.frameId === 0 && activeRuns.has(d.tabId)) navBarrier.noteNavigating(d.tabId);
        // A worker-hosted run's page changed: the tasks that ran in the old page end, the runtime's go on (ASYNC_CALLS.md 4a).
        if (d.frameId === 0) for (const runId of activeRuns.get(d.tabId) ?? []) void cancelPageTasks(runId);
        // After noteNavigating, which takes the document being left from the barrier: a re-adopt from it is refused.
        if (d.frameId === 0 && typeof d.documentId === "string") navBarrier.noteDocument(d.tabId, d.documentId);
    });
    chrome.webNavigation.onHistoryStateUpdated?.addListener((d) => { if (d.frameId === 0) { tabPageUrl.set(d.tabId, d.url); sessionPageMoved(d.tabId, d.url); } });
}
// A site taken off the approved set while a run its own page built is going (owner's decision 2026-10-12): the run is the
// worker's from here, as when it navigates onto a site that may not use window.ml (nav-handover.ts). Every path that
// changes the lists or the whitelist writes storage, so this one listener hears the popup, DevTools Settings, a denial,
// another surface and a sync alike; `SITE_ACCESS` also decides before it answers.
// The site lists in this build's layout before anything reads them: the self-approval whitelist moved from sync hosts to
// local origins, and the agent level, in slice 3 (sw-site-access.ts `migrateSiteAccess`). Every reader waits for it too.
void siteSchemaReady();
if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
        // Each tab's side panel follows its document's presence too (sw-side-panel.ts): read again after the lists change.
        if (changesSiteAccess(changes, area)) { void syncPresence().finally(syncAllPanels); void handOverOnRevoke(); void dropRevoked(); }
        else if (area === "sync" && SITE_REQUESTS_KEY in changes) void syncPresence().finally(syncAllPanels);   // "Let sites ask for access"
    });
    // Which pages get the main-world scripts follows the lists (sw-presence.ts): once at startup too, for a change made
    // while this worker was evicted, and for a session grant the browser forgot on restart along with its registration.
    void syncPresence().catch(() => undefined);
    // The side panel of every hidden tab, rebuilt from the open tabs: a start gesture finds it enabled in the browser.
    void syncAllPanels().catch(() => undefined);
    // And once at startup, for a change this worker never heard: made while it was evicted, its runs then restored.
    void handOverOnRevoke().catch(() => []);
}
if (typeof chrome !== "undefined" && chrome.tabs?.onRemoved) {
    chrome.tabs.onRemoved.addListener((tabId) => {
        // The release's deadline FIRST (sw-release.ts): it finds the runs held on this tab by their tabId, which the detach
        // sets to NO_TAB, so after it no held run gets a release deadline. It reads them before its first await.
        void onTabClosed(tabId);
        // Then, while the runs still name the tab: a run the worker drives goes on with no tab (no-tab.ts), so its row is
        // not marked interrupted and the list says it is held with no tab.
        const noTab = detachTabRuns(tabId);
        for (const hash of noTab) void refreshTaskRow(hash);
        tabPageUrl.delete(tabId); forgetHandOverTab(tabId); forgetArrivalTab(tabId); activeRuns.delete(tabId); navBarrier.forget(tabId); readoptPageInfo.delete(tabId); replayedTo.delete(tabId); forgetTab(tabId); fetchConsent.delete(tabId); credFetchGrants.delete(tabId); runReplayBuffer.delete(tabId); releaseSessionValues(pageValueSession(tabId)); releaseDebugger(tabId); sessionPageGone(tabId, { closed: true, noTab }); void forgetPageBuiltTab(tabId); });
}
// THE THIRD THING A TAB CAN DO, besides navigate and close: come back under a new id. A discard the browser
// restores, or a prerender swapped in, fires only this — so without it a run's tab state is left filed under an
// id nothing will ever send again, and the restored page re-adopts nothing. The same list as onRemoved, moved
// rather than dropped, because the tab is still there and the person is still waiting on what is running in it.
if (typeof chrome !== "undefined" && chrome.tabs?.onReplaced) {
    chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
        retabRuns(removedTabId, addedTabId);
        moveTabKey([fetchConsent, credFetchGrants, debugBuffer] as Array<Map<number, unknown>>, removedTabId, addedTabId);
        void movePageBuiltTab(removedTabId, addedTabId);
        sessionPageGone(removedTabId, { closed: true });
    });
}

/** A page's session the index just took from `sender`: its builder is recorded, once, from the browser's stamp of the
 *  tab's top frame (page-route.ts), so the person's later message reaches a page only there. */
function notePageChat(hash: string | undefined, sender: chrome.runtime.MessageSender): void {
    if (hash && sender.frameId === 0) void notePageBuilt(hash, sender.tab?.id, sender.tab?.url, "chat");
}

// PDF-export docs awaiting their print.html tab (key → rendered HTML + its TTL timer). Kept out of the URL
// because a session doc with inlined screenshots is large; the tab fetches it by key, and it's deleted on
// read (the timer cleared then) or after a TTL so a dismissed export never leaks.
const pendingPrints = new Map<string, { html: string; timer: ReturnType<typeof setTimeout> }>();

// The same, for a server tool's frames: streamId (the page's requestId) → tabId, so a frame reaches the
// page that asked for it and no other.
const serverToolTabs = new Map<string, number>();

const PRINT_DOC_TTL_MS = 60_000;
function dropPrintDoc(key: string): void {
    const e = pendingPrints.get(key);
    if (e) { clearTimeout(e.timer); pendingPrints.delete(key); }
}


// THE ORIGIN GATE (docs/spec/SITE_ACCESS.md). Every message a PAGE can start (page-relay.ts) is checked against the
// sender's origin before any handler runs: the browser sets `sender`, a page cannot. A refused request is answered
// with the refusal; a fire-and-forget one is simply dropped. Everything else goes straight to the router.
// A user-script world's live console lines and pointer reads for an isolated exec (sw-isolated-exec.ts, iso-channel.ts).
// Only worlds this extension configured can send here; the page's cannot.
(chrome.runtime as unknown as { onUserScriptMessage?: chrome.events.Event<(m: unknown, s: chrome.runtime.MessageSender, r: (x: unknown) => void) => boolean> }).onUserScriptMessage?.addListener((m, s, r) => onIsolatedMessage(m, s, r));

chrome.runtime.onMessage.addListener((message: any, sender, sendResponse) => {
    housekeeping.beat();   // a message is the worker being alive: the heartbeat an eviction is inferred from (throttled)
    // An ungated type (page-relay.ts PAGE_UNGATED_TYPES) skips the gate, never the scrub: its handler judges the sender.
    const ungated = PAGE_UNGATED_TYPES.has(message?.type);
    if ((!PAGE_STARTED_TYPES.has(message?.type) && !ungated) || isExtensionSender(sender) || sender.tab == null) return route(message, sender, sendResponse);
    void (ungated ? Promise.resolve(null) : pageRefusal(message.type, sender)).then(async (refusal) => refusal ?? (AGENT_LEVEL_TYPES.has(message.type) ? await navigationRefusal(message, sender) ?? await agentRefusal(message.type, sender) : null)).then((refusal) => {
        if (refusal) { sendResponse({ error: refusal }); return; }
        // Every answer to a page goes through `forPage`: an error's text never carries the server's URL, the key or the
        // model filter (sw-scrub.ts). The person's own surfaces are extension pages and take the branch above.
        let answered = false;
        const toPage = (r?: unknown): void => { answered = true; void forPage(r).then(sendResponse); };
        // An async handler keeps the channel itself; a fire-and-forget one never answers, so close it here.
        // A handler that throws still answers: the page's promise settles, and the throw is not left unhandled.
        let kept: boolean | undefined;
        try { kept = route(message, sender, toPage); } catch (e) { if (!answered) toPage({ error: (e as Error)?.message || String(e) }); return; }
        if (kept !== true && !answered) sendResponse(undefined);
    });
    return true;
});

/**
 * The navigation rule for the agent level (docs/spec/SITE_ACCESS_SLICE3.md, Q17): a page a running agent's navigation
 * reached never starts, continues or steers an agent. Its START_RUN is recorded and shown in that run's step list as one
 * quiet line; nothing reaches the driver model and no card is raised. Reads only `sender`.
 * @param message the page's message
 * @param sender the browser's facts about who sent it
 * @returns the refusal, or null
 */
async function navigationRefusal(message: { type?: unknown; payload?: { runId?: unknown; task?: unknown; text?: unknown; images?: unknown } }, sender: chrome.runtime.MessageSender): Promise<string | null> {
    const tabId = sender.tab?.id;
    if (tabId == null) return null;
    // What a run opened before an eviction is read back first, and a run's end recorded: a message that wakes the worker,
    // or that comes the moment a run ends, is judged on it.
    await navigationSettled(tabId);
    // The person's own message for a run, relayed by the page that run opened (the run's handle lives in the page): theirs,
    // not the page's. Only exactly the text the person sent through the extension (sw-start-approval.ts `notePersonTurn`).
    const p = message.payload;
    const runId = openedByRun(tabId, typeof sender.documentId === "string" ? sender.documentId : undefined, p?.runId);
    if (runId == null) return null;
    // Spent here, once: a page that sends the person's text twice gets one person's turn and one refusal.
    if (await claimPersonTurn(message)) return null;
    if (message.type === "START_RUN") recordNotStarted(tabId, runId, originOf(sender.origin ?? sender.url ?? sender.tab?.url) ?? "");
    return START_REFUSED.openedByAgent;
}

/**
 * What the worker knows about its part in a page-sent event's session, for `pageMayWrite` (event-admission.ts). A run
 * the worker built is its alone; a run it hosts for a page that built it takes the page's lifecycle events and nothing
 * else; a background session the worker no longer holds the run of (it ended, or the worker restarted) is treated as
 * its alone, since the page that built it, if one did, has nothing left to report.
 * @param ev the event a page sent
 * @returns the worker's claim on its session
 */
function workerClaimOf(ev: unknown): WorkerClaim {
    const h = eventSession(ev);
    if (!h) return "none";
    if (isWorkerRun(h)) return "owns";
    if (bgRuns.has(h) || runControllers.has(h)) return "hosts";
    return sessionServer.index.binding(h)?.hostedBy === "background" ? "owns" : "none";
}

/** The message router: every handler, behind the origin gate above. */
function route(message: any, sender: chrome.runtime.MessageSender, sendResponse: (response?: any) => void): boolean | undefined {
    // A run-control payload is checked whole before any handler reads it: the run host registers a run's controller, inbox,
    // tab and snapshot before it reads the toolset, so a malformed one would leave a run that never starts registered.
    if (RUN_CONTROL_TYPES.has(message?.type)) {
        const bad = runControlPayloadError(message.type, message.payload);
        if (bad) { sendResponse({ error: bad }); return; }
    }
    // The content-script shell forwards each __mlDebug event here so a DevTools panel
    // (which can't see page window-messages) can mirror the overlay's stream. Fire-and-
    // forget — no response. RESET clears a tab's buffer on navigation (fresh page).
    // Both are the PAGE's events, so neither may write into a run the worker hosts beyond what `pageMayWrite` allows: a
    // page that could would draw steps the run never took, or end a run that is waiting (docs/spec/SITE_ACCESS.md,
    // attack 16).
    if (message.type === "ML_DEBUG_EVENT") {
        if (sender.tab?.id != null && pageMayWrite(message.event?.kind, workerClaimOf(message.event))) {
            const ev = withoutPageWhy(message.event);
            relayDebugEvent(sender.tab.id, ev);
            notePageChat(ingestSessionEvent(ev, { tabId: sender.tab.id, trusted: false, page: senderPage(sender.tab) }), sender);
        }
        return;
    }
    // A page's own session events, forwarded by the shell for the session index only (overlay mode, whose events
    // otherwise never leave the page, and off mode with `listPageSessions`). Bound to the sending tab: the index
    // refuses a page writing into a session another tab owns.
    if (message.type === "ML_SESSION_EVENT") {
        if (sender.tab?.id != null && pageMayWrite(message.event?.kind, workerClaimOf(message.event))) notePageChat(ingestSessionEvent(withoutPageWhy(message.event), { tabId: sender.tab.id, trusted: false, page: senderPage(sender.tab) }), sender);
        return;
    }
    // Await the startup rehydrate before deciding whether to wipe: right after an SW respawn (e.g. a site-access
    // grant cycled the worker), a fresh page's ML_DEBUG_RESET can RACE hydratePersistedRuns — if it wins,
    // activeRuns/bgRuns are still empty and it wipes an interrupted run's session before it's re-tracked.
    if (message.type === "ML_DEBUG_RESET") {
        const tid = sender.tab?.id;
        if (tid != null) {
            // A new document in the tab: the runs the old one hosted cannot finish. Synchronous, so the new document's
            // first events (which follow this message) are not caught by it.
            sessionPageGone(tid, { closed: false });
            void hydrationDone.then(() => resetDebug(tid));
        }
        return;
    }
    // DevTools-panel hover-highlight reverse channel: the panel (a devtools page) can't reach the
    // inspected page, so it asks us to relay its highlight request to that tab's content-script shell,
    // which draws the box. Only the extension can call a typed background message like this — a web page
    // has no chrome.runtime path to it — and drawing is a read-only pointer-events:none overlay anyway.
    // The side panel's too: a hidden page's approval is in the panel whatever the tab's debug surface, so its highlight
    // is drawn in every mode (`anyMode`), as the chat page's is.
    if (message.type === "ML_HL_REMOTE" && typeof message.tabId === "number") {
        const fromSidePanel = isExtensionSender(sender) && !sender.tab && typeof sender.url === "string" && sender.url.startsWith(chrome.runtime.getURL("sidepanel.html"));
        try { void chrome.tabs.sendMessage(message.tabId, { type: "ML_HL_REMOTE", ref: message.ref, ...(fromSidePanel ? { anyMode: true } : {}) }).catch(() => {}); } catch { /* tab gone */ }
        return;
    }
    // Where on the page an approval's target sits, from the tab's shell, for the card in its open side panel (the
    // in-page card hears it from the shell directly). One of the nine labels or nothing; never queued for a closed panel.
    if (message.type === "ML_HL_POS") {
        const tid = sender.tab?.id;
        if (tid != null && sender.frameId === 0 && HL_POSITIONS.has(message.pos) && panelOpen(tid)) cuePanel(tid, { __mlHighlightPos: message.pos });
        return;
    }
    // DevTools session composer → the inspected tab's shell → the page's handle registry (say/run/cancel).
    // The panel is an extension page (can chrome.runtime.sendMessage); the inspected page has no such path,
    // so it can't forge this. Same relay shape as ML_HL_REMOTE.
    if (message.type === "ML_SESSION_REMOTE" && typeof message.tabId === "number") {
        // NAMED fields, not a spread: this forwards a message from an extension page to a content script, and
        // copying the whole thing would carry anything the panel happened to put on it. The cost is that a new
        // field must be added HERE too — a step budget added everywhere else still arrived undefined until it was.
        /** Hand the message to the page-hosted loop; resolves to the sentence the person was told when it was refused. */
        const toPage = async (): Promise<string | undefined> => {
            // A run the worker holds is never a page's to drive, and the person's message for it goes to no page: not to
            // the panel's tab when the run is on another (userRunAction answers null there), and not when that failed.
            if (typeof message.hash === "string" && isWorkerRun(message.hash)) return undefined;
            // A page frames text files only: a PDF's bytes never go to one, and a message carrying one is refused, not
            // sent without it.
            const pdf = (sentFiles ?? []).find(isPdfFile);
            if (pdf) { if (typeof message.hash === "string") noteRefusedTurn(message.hash, pdfToPageRun(pdf.name)); return pdfToPageRun(pdf.name); }
            const files = textFiles(sentFiles);
            // Privacy mode (gate 9): a page-hosted loop on a covered tab is not handed the person's message, which would
            // set it reading the page again.
            const relay = (): void => {
                try { void chrome.tabs.sendMessage(message.tabId, { type: "ML_SESSION_TO_PAGE", action: message.action, hash: message.hash, text: message.text, images: message.images, ...(files ? { files } : {}), ...(message.surface ? { surface: message.surface } : {}), ...(typeof message.maxSteps === "number" ? { maxSteps: message.maxSteps } : {}) }).catch(() => {}); } catch { /* tab gone */ }
            };
            // A cancel still goes, at once: stopping the loop is the safe direction.
            if (message.action === "cancel") { relay(); return undefined; }
            const why = await placementRefusal(message.tabId);
            if (!why) { relay(); return undefined; }
            // Not relayed, and said: the person's message does not vanish (F1, PRIVACY_MODE.md gate 9).
            if (typeof message.hash === "string") noteRefusedTurn(message.hash, why, message.tabId);
            return why;
        };
        const sentFiles = cleanFiles(message.files);
        // A run the worker built is driven from here: the page never carries the person's message (sw-run-start.ts).
        if ((message.action === "send" || message.action === "continue") && typeof message.hash === "string") {
            // The person's exemption tokens ("send as is", ruling 39) only from an extension page's sender; never to a page.
            const asIs = isExtensionSender(sender) ? asIsTokens(message.asIs) : undefined;
            // Answered on every outcome: the composer is told what became of the message, and `refused` carries only the
            // person's sentence (a PDF to a page run, privacy mode's placement), never the model's fixed text.
            const answer = (data: unknown, refused?: string): void => { try { sendResponse({ data: data ?? null, ...(refused ? { refused } : {}) }); } catch { /* the asker is gone */ } };
            void userRunAction(message.hash, message.action, { text: message.text, images: message.images, ...(message.files != null ? { files: message.files } : {}), surface: message.surface, maxSteps: message.maxSteps, ...(asIs ? { asIs } : {}) }, message.tabId)
                .then(async (mine) => { if (mine) return answer(mine); answer(null, await toPage()); }, async (e) => {
                    // As on USER_RUN_ACTION: a refused turn is said in the run's step list, never handed to the page.
                    // A store that cannot be read holds the message (ruling 44): said, never handed to the page unscrubbed.
                    if (e instanceof ImagesRefused || e instanceof FilesRefused || e instanceof PageGone || e instanceof TurnUnreadable) { noteRefusedTurn(message.hash as string, e.message, typeof message.tabId === "number" ? message.tabId : undefined); return answer(null, e.message); }
                    // Privacy mode covers the tab (gates 1, 7): the person reads their own switch as the reason, never the
                    // model's fixed text, and nothing goes to the page.
                    if (e instanceof PrivacyRefused || e instanceof PlacementRefused) { const why = await placementText(message.tabId); noteRefusedTurn(message.hash as string, why, message.tabId); return answer(null, why); }
                    answer(null, await toPage());
                });
            return true;   // async: answered above
        }
        void toPage();
        return;
    }
    // PDF export prints from a REAL browser tab, not the sidebar app's own frame: window.print() is
    // suppressed for a frame inside DOCKED DevTools (the panel surface), so PDF export there silently did
    // nothing (markdown export worked — it downloads via <a download>). The app (either surface) posts its
    // rendered doc here; we stash it and open a bundled print.html tab keyed to it, which renders + prints +
    // closes itself. A page can't usefully abuse this — it prints an extension-rendered doc into its OWN tab.
    if (message.type === "PRINT_SESSION" && typeof message.payload?.html === "string") {
        const key = Math.random().toString(36).slice(2, 10);
        const timer = setTimeout(() => pendingPrints.delete(key), PRINT_DOC_TTL_MS);   // never leak a doc whose tab never fetched it
        pendingPrints.set(key, { html: message.payload.html, timer });
        chrome.tabs.create({ url: chrome.runtime.getURL(`print.html?k=${key}`), active: true }).catch(() => dropPrintDoc(key));
        return;
    }
    // print.html fetches its doc ONCE, by key (deleted on read, TTL timer cleared — one tab, one fetch).
    if (message.type === "GET_PRINT_DOC" && typeof message.k === "string") {
        const entry = pendingPrints.get(message.k);
        dropPrintDoc(message.k);
        sendResponse({ html: entry ? entry.html : null });
        return;   // synchronous response
    }
    // print.html closes its own tab after printing (belt-and-suspenders to its window.close()).
    if (message.type === "CLOSE_PRINT_TAB") {
        if (sender.tab?.id != null) chrome.tabs.remove(sender.tab.id).catch(() => {});
        return;
    }
    if (message.type === "SET_APPROVAL") {
        // The surface's approve/deny for a pending background-run gate. Reaches here only from a TRUSTED
        // extension context: the content-script shell (overlay) or panel.ts (devtools) — each forwards it
        // ONLY for a message from the real extension-iframe app (e.source === frame). A web page can't
        // forge it: it's not an extension context (can't chrome.runtime.sendMessage), and SET_APPROVAL is
        // not a content-relayed HANDLE_MAP type — so a page-set window.confirm / hostile approve() can't
        // reach here even though the page knows its own runId. Design A's crux.
        const p = message.payload as SetApprovalPayload;
        // A content script answers only for the run ITS tab hosts. The overlay on another tab can be shown a run's id
        // by that tab's page (an event under a session the worker never spoke for there), and a person's click on it
        // must not reach the real gate elsewhere. The DevTools panel is an extension page (no `sender.tab`).
        if (!senderOwnsRun(sender, p?.runId)) return;
        // A nested ask is named by its id beside the seq; a malformed one names no gate, not even the step's own.
        const key = approvalKey(p.runId, p.seq, p.ask);
        if (key) resolveApproval(key, p.decision ? { approved: true, source: "user", persist: p.persist, ...(p.files !== undefined ? { files: p.files } : {}) } : { approved: false, feedback: p.feedback, source: "user" });
        return;   // fire-and-forget
    }
    // The person's answer to a start card (sw-start-approval.ts). Like SET_APPROVAL it reaches here only from the
    // extension's own surfaces: the content-script shell forwards it for a message from the card's frame over its private
    // port, the DevTools panel sends it itself. It is in neither HANDLE_MAP nor PAGE_RELAYED_EXTRA, so a page cannot
    // send it, and a shell's answer only counts for an ask on its own tab.
    if (message.type === "SET_START_APPROVAL") {
        const p = (message.payload || {}) as { requestId?: unknown; decision?: unknown };
        // Answered, so the surface can say "expired" for an ask this worker no longer holds (an eviction, a timeout).
        sendResponse({ data: resolveStart(p.requestId, p.decision, isExtensionSender(sender) ? undefined : sender.tab?.id ?? -1) });
        return;
    }
    // "Bring a session here" from the HUD (MOVE_RUN.md, shape (a)): a settled run moves to the tab the HUD sits in (a saved
    // one this worker no longer holds is resumed there, as `session.resume` does). Only
    // the person's own surface sends it, proved by the sender (an extension frame), and the destination is the sender's
    // tab, never one the message names. Never in HANDLE_MAP, so no page's message is relayed here.
    if (message.type === "MOVE_RUN") {
        const runId = (message.payload as { runId?: unknown } | undefined)?.runId;
        const toTabId = sender.tab?.id;
        if (!isExtensionSender(sender) || toTabId == null || typeof runId !== "string") { sendResponse({ error: "Refused: a session is moved only from the extension's own surface in the tab it moves to." }); return; }
        // A run with a turn running is not moved yet: the answer says it moves when its current step ends (move-run.ts).
        void bringHere(runId, toTabId).then((r) => sendResponse("refused" in r ? { error: r.refused } : "queued" in r ? { data: { queued: r.queued } } : { data: true }), (e) => sendResponse({ error: (e as Error)?.message || String(e) }));
        return true;
    }
    // "Detach from this tab" from the HUD (TABLESS_RUN.md, "As built, part 5"): the run on the card's OWN tab goes on with no
    // tab, the tab left open. The same sender rule as MOVE_RUN, and the run must be on the sender's tab: a card detaches
    // the run it shows, never one the message names elsewhere. Never in HANDLE_MAP, so no page's message is relayed here.
    if (message.type === "DETACH_RUN") {
        const runId = (message.payload as { runId?: unknown } | undefined)?.runId;
        const tabId = sender.tab?.id;
        const on = typeof runId === "string" ? (runInboxes.get(runId)?.tabId ?? bgRuns.get(runId)?.tabId) : undefined;
        if (!isExtensionSender(sender) || tabId == null || typeof runId !== "string" || on !== tabId) { sendResponse({ error: "Refused: a session is detached only from the extension's own surface in the tab it is on." }); return; }
        void detachRun(runId).then((r) => sendResponse("refused" in r ? { error: r.refused } : "queued" in r ? { data: { queued: r.queued } } : { data: true }), (e) => sendResponse({ error: (e as Error)?.message || String(e) }));
        return true;
    }
    // The sessions "bring a session here" offers in the HUD on this tab: the same sender rule as MOVE_RUN.
    if (message.type === "LIST_BRINGABLE") {
        const tabId = sender.tab?.id;
        if (!isExtensionSender(sender) || tabId == null) { sendResponse({ error: "Refused: only the extension's own surface lists sessions." }); return; }
        void Promise.resolve(chrome.tabs.get(tabId)).then((t) => sendResponse({ data: bringableSessions(tabId, t?.url || "") }), () => sendResponse({ data: [] }));
        return true;
    }
    // A document answered open that has heard no page script (content.ts): it loaded between its origin turning visible and
    // the registration covering it (SITE_PRESENCE.md step 2). Put the scripts in when the SENDER's origin is visible now;
    // nothing in the message is read, and a hidden origin gets nothing, as at CONTENT_READY.
    if (message.type === "PAGE_SCRIPT_MISSING") {
        const tabId = sender.tab?.id;
        // The sender's own document only: with none named, the scripts would go to whatever the tab shows when they run.
        const doc = typeof sender.documentId === "string" ? sender.documentId : undefined;
        if (tabId == null || (sender.frameId ?? 0) !== 0 || !doc) { sendResponse({ data: false }); return; }
        void presence(sender.url ?? sender.tab?.url).catch(() => "hidden" as const).then(async (shown) => {
            if (shown !== "full") return sendResponse({ data: false });
            try { await injectPageScripts(tabId, doc); sendResponse({ data: true }); } catch { sendResponse({ data: false }); }
        });
        return true;
    }
    if (message.type === "CONTENT_READY") {
        // Cross-page persistence: a fresh document loaded in a tab. If it still hosts live cross-page run(s),
        // reply with each run's rebuild-config so the new page re-adopts (rebuilds + re-registers its
        // toolset). A fresh content script on a tab with active runs MEANS the document was replaced (the old
        // page is gone), so this fires the re-adopt regardless of the barrier's exact state. Empty otherwise.
        const tabId = sender.tab?.id;
        // Await the startup rehydrate first — a page loading right after an SW respawn must see the in-flight
        // runs storage restored, or it would miss the re-adopt + auto-resume.
        // And the hand-over of a page-built run whose tab is now on a site that may not use window.ml (nav-handover.ts):
        // the commit started it; asked again here from the sender's own URL, in case this worker never saw the commit.
        const handOver = tabId != null && (sender.frameId ?? 0) === 0 ? handOverOnCommit(tabId, sender.url ?? sender.tab?.url) : Promise.resolve([]);
        // The arrival judgement too (nav-arrival.ts): a run its page holds is not re-adopted there. Judged again from the
        // sender's URL only if this worker never judged it (a worker woken by this message saw no commit).
        const arrival = tabId != null && (sender.frameId ?? 0) === 0 ? arrivalSettled(tabId).then(() => judgeArrival(tabId, sender.url ?? sender.tab?.url, false)) : Promise.resolve();
        void Promise.all([hydrationDone, handOver.catch(() => []), arrival.catch(() => {})]).then(async () => {
            const ids = tabId != null ? activeRuns.get(tabId) : undefined;
            // An INTERRUPTED (evicted) run is continued by the WORKER once the page has re-registered its tools, never by
            // the page. It always meets a fresh document, so nothing page-side is left to own it: it becomes the worker's.
            const adopt: { runId: string; rebuild: import("./contract").RebuildConfig }[] = [];
            const resumeIds: string[] = [];
            const seen = new Set<string>();
            const live = new Set<string>();   // still going: running here, or resumed from storage just now
            let held = false;   // a run here is held on this page by its arrival judgement: nothing of it is sent to the page
            const addAdopt = (runId: string, rebuild: import("./contract").RebuildConfig): void => {
                if (seen.has(runId)) return;
                seen.add(runId);
                if (arrivalHold(runId)) { held = true; return; }
                const resume = hydratedRuns.has(runId) && !runControllers.has(runId);   // evicted & not running → re-drive
                if (resume) {
                    hydratedRuns.delete(runId); resurrectedRuns.add(runId);   // auto-resume ONCE; RESUME_RUN re-emits its `agent` start
                    makeWorkerRun(runId);
                    resumeIds.push(runId);
                }
                if (resume || runControllers.has(runId) || ids?.has(runId)) live.add(runId);
                // content.ts posts this to the page's window: a worker's run sends only what the page still needs.
                adopt.push({ runId, rebuild: pageRebuild(resume ? { ...rebuild, builtBy: "worker" } : rebuild) });
            };
            if (ids) for (const runId of ids) { const rebuild = runRebuilds.get(runId); if (rebuild) addAdopt(runId, rebuild); }
            // ALSO re-adopt recently-COMPLETED-but-resumable runs on this tab (bgRuns): a HUD run that navigated
            // and then FINISHED (its fast final answer needs no delegation, so the loop never waits for the new
            // page) would otherwise leave the destination page with no resume handle — and a composer follow-up
            // would be dropped. Re-adopting registers the toolset + the by-hash resume handle. (Not `resume`:
            // a completed run isn't in hydratedRuns, so it re-adopts but doesn't auto-re-drive.)
            if (tabId != null) for (const [runId, snap] of bgRuns) {
                if (snap.tabId === tabId && snap.p.rebuild) addAdopt(runId, snap.p.rebuild);
            }
            // Presence (SITE_PRESENCE.md step 2): a visible origin's page has its page script already and may hear from us.
            // A hidden one gets it only for a run still going on this tab, put in now, before the answer; a finished run
            // is not reason enough, so its page stays hidden.
            const doc = typeof sender.documentId === "string" ? sender.documentId : undefined;
            const shown = await presence(sender.url ?? sender.tab?.url).catch(() => "hidden" as const);
            let open = shown === "full";
            if (!open) {
                adopt.splice(0, adopt.length, ...adopt.filter((a) => live.has(a.runId)));
                if (adopt.length && tabId != null && (sender.frameId ?? 0) === 0) {
                    try { await injectRunTools(tabId, doc); open = true; } catch { adopt.length = 0; }
                } else adopt.length = 0;
            }
            // A page that has the stub may ask for access across its closed gate, and nothing more (page-gate.ts).
            sendResponse({ adopt, open, ...(!open && shown === "ask" ? { ask: true } : {}) });
            // A held run re-adopts once the person lets it act here (sw-run-host.ts); until then its calls are answered by
            // the hold, not left waiting on a re-adopt that is not coming.
            if (held && !adopt.length && tabId != null) navBarrier.noteReadopted(tabId, doc);
            // Durable resume, driven from here. The barrier holds the run's first tool call until the page answers the
            // adopt (RUN_READOPTED), so the call cannot reach a page whose toolset is not registered yet.
            if (tabId != null && resumeIds.length) {
                navBarrier.noteNavigating(tabId, null);   // the sender is the document about to re-adopt, not one being left
                for (const runId of resumeIds) hostRun({ type: "RESUME_RUN", payload: { runId, task: "" } }, tabId, () => { /* reported through its events */ });
            }
            // The run's history for the card is streamed when the shell says it is listening (SHELL_LISTENING, below): this
            // content script runs at document_start, before the shell exists to hear it.
        });
        return true;   // async: sendResponse fires after hydration resolves
    }
    if (message.type === "SHELL_LISTENING") {
        // Overlay/off HUD replay-across-nav: the shell (sidebar/shell.ts, loaded at document_idle) is listening, so stream
        // the tab's run history and the fresh card/overlay rebuilds MID-run (start + every step so far), not just
        // post-nav events. For a LIVE run (every nav) AND for a page that loads AFTER the run finished: a completed run
        // replays its history ONCE so the destination page still gets its card + final answer. A hidden origin
        // (SITE_PRESENCE.md step 2) gets it for a live run only, as CONTENT_READY decided; a finished one leaves it hidden.
        const tabId = sender.tab?.id;
        if (tabId == null || (sender.frameId ?? 0) !== 0) return;
        const doc = typeof sender.documentId === "string" ? sender.documentId : undefined;
        void hydrationDone.then(async () => {
            const ids = activeRuns.get(tabId);
            const hasActive = !!(ids && ids.size);
            const hasDone = [...bgRuns.values()].some((snap) => snap.tabId === tabId && !!snap.p.rebuild);
            if (!hasActive && !(hasDone && await isVisible(sender.url ?? sender.tab?.url).catch(() => false))) return;
            if (doc !== undefined && replayedTo.get(tabId) === doc) return;
            const history = runReplayBuffer.get(tabId) || [];
            if (doc !== undefined) replayedTo.set(tabId, doc);   // once per document: a page can ask again at will
            if (!history.length) return;
            for (const event of history) toPageUi(tabId, { type: "ML_DEBUG_TO_PAGE", event }, { frameId: 0 });
            // A COMPLETED-only replay (no live run) has served its purpose: drop the buffer so a later reload doesn't
            // re-show a finished card. A live run keeps its buffer for the next nav.
            if (!hasActive) runReplayBuffer.delete(tabId);
        });
        return;
    }
    if (message.type === "RUN_READOPTED") {
        // The fresh document re-registered a run's toolset → release the navigation barrier so the held
        // delegated tool runs against the new page. Keyed by tab (the barrier is per-tab). Fire-and-forget.
        // Any document on the tab can send this, the one being left included: it still holds the run id, and its
        // pageInfo would reach the model as the destination's. So only the tab's own frame, only during a navigation,
        // and never from the document the navigation is leaving (navBarrier.accepts).
        const tabId = sender.tab?.id;
        const pageInfo = (message.payload as { pageInfo?: string })?.pageInfo;
        const doc = typeof sender.documentId === "string" ? sender.documentId : undefined;
        if (tabId != null && (sender.frameId ?? 0) === 0 && navBarrier.accepts(tabId, doc)) {
            // Stash the new page's context BEFORE releasing the barrier, so the `navigate` tool call awaiting
            // re-adoption reads it and folds it into its result (orient-on-nav — see the navigate branch below).
            if (pageInfo) readoptPageInfo.set(tabId, { info: pageInfo, doc });
            navBarrier.noteReadopted(tabId, doc);
        }
        return;
    }
    // The page's own cancel of a run it built (ml-agent-handle's cancel), relayed under its own type so the gate above
    // applies to it; the shell's Stop is CANCEL_RUN. A worker-built run is the person's: a page cannot stop it. A page-built
    // run is its own tab's, as for INJECT_MESSAGE: an approved page on another tab knows the id from the run's events.
    if (message.type === "PAGE_CANCEL_RUN") {
        const runId = (message.payload as CancelRunPayload)?.runId;
        // A start still in its pre-hostRun awaits is not in `runInboxes`/`bgRuns` yet; its registration holds the
        // sender's tab so the page's own start is still its own to stop, and no other tab's.
        const owner = runInboxes.get(runId)?.tabId ?? bgRuns.get(runId)?.tabId;
        const ownsStart = startingOwnedBy(runId, sender.tab?.id);
        if (!isWorkerRun(runId) && ((owner != null && owner === sender.tab?.id) || ownsStart)) cancelBackgroundRun(runId);
        return;
    }
    if (message.type === "CANCEL_RUN") {
        // The HUD's "Cancel agent run" (relayed by the trusted content-script shell). Abort the run's
        // controller → the loop stops at the next boundary and resolves { cancelled: true }; the model
        // call in flight is aborted too. A page can't forge this (no chrome.runtime path), and even a
        // forged cancel only aborts that page's own run — harmless.
        cancelBackgroundRun((message.payload as CancelRunPayload)?.runId);
        return;   // fire-and-forget
    }
    if (message.type === "CANCEL_ALL_RUNS") {
        // The popup's "Stop all agent runs" panic button — the guaranteed kill switch for a runaway that has
        // no visible surface (e.g. a resumed run whose card never mounted). Abort every live controller AND every
        // start still in its pre-hostRun awaits (a Stop during hydration is a Stop), resolve every open approval
        // gate, and purge all persisted snapshots so nothing re-adopts + resumes.
        const n = runControllers.size + startingControllers.size;
        for (const runId of [...startingControllers.keys()]) abortStart(runId);
        for (const [, ctl] of [...runControllers]) { try { ctl.abort(); } catch { /* already gone */ } }
        for (const [key, entry] of [...pendingApprovals]) { pendingApprovals.delete(key); try { entry.resolve(false); } catch { /* gone */ } }
        cancelAllStarts();
        void purgeAllBgRuns();
        sendResponse({ data: { cancelled: n } });
        return true;
    }
    if (message.type === "CDP_CLICK") {
        // Click a RESERVED surface (cross-origin iframe / declarative-or-native closed shadow) at a viewport
        // coordinate via CDP — the only mechanism that reaches it with a trusted, hit-tested event.
        // CHOKE-POINT: this is privileged (attaches the debugger) so it must NOT be page-forgeable. An
        // UNTRUSTED page is refused; a `surface` (internal extension page — the approval UI) or a
        // `whitelisted` origin (the user trusts it to self-gate) may initiate it, and the per-click approval
        // still governs upstream. Gated behind the `cdp` flag (on by default). A page targets only its
        // OWN tab (sender.tab.id); a surface passes the inspected tabId in the payload.
        (async () => {
            const cfg = await getConfig();
            if (!cfg.cdp) { sendResponse({ error: "Debugger-based actions (CDP) are off — enable them in window.ml Settings → Advanced." }); return; }
            if (await senderTrust(sender) === "untrusted") { sendResponse({ error: "Refused: a reserved-element (CDP) click can't be initiated by this page." }); return; }
            const p = (message.payload || {}) as { x?: number; y?: number; tabId?: number };
            const tabId = sender.tab?.id ?? p.tabId;   // a page → its own tab; a trusted surface → the payload's
            if (typeof tabId !== "number" || typeof p.x !== "number" || typeof p.y !== "number") { sendResponse({ error: "CDP_CLICK needs a tab and numeric x/y." }); return; }
            sendResponse(await cdpClick(tabId, p.x, p.y));
        })();
        return true;   // async
    }
    if (message.type === "CDP_SHADOW_RESOLVE") {
        // READ-ONLY resolve of a `>>>` selector across sealed (closed/declarative) shadow roots via CDP — the
        // discovery half of the sealed-shadow reach (describeElement inside a host the JS path can't enter).
        // Gated on the `cdp` flag (on by default; the debugger banner is the visible signal); a page targets
        // only its OWN tab. NOT senderTrust-gated: it only READS same-document, same-origin content the page's
        // own server authored (no cross-origin gain; the shell's own closed roots are skipped, sw-cdp.ts), and
        // its output (describe lines + coordinates) is not actionable on its own — CDP_CLICK stays
        // untrusted-refused, and a synthetic click on a sealed host can't reach the inner control. The privileged CLICK still flows through the trusted envelope path.
        (async () => {
            const cfg = await getConfig();
            if (!cfg.cdp) { sendResponse({ error: "Debugger-based actions (CDP) are off — enable them in window.ml Settings → Advanced to reach sealed shadow roots." }); return; }
            const p = (message.payload || {}) as { selector?: string; tabId?: number };
            const tabId = sender.tab?.id ?? p.tabId;
            if (typeof tabId !== "number" || typeof p.selector !== "string") { sendResponse({ error: "CDP_SHADOW_RESOLVE needs a tab and a selector." }); return; }
            const r = await cdpShadowResolve(tabId, p.selector);
            sendResponse("error" in r ? { error: r.error } : { data: r.matches });
        })();
        return true;   // async
    }
    // A run the WORKER built is the person's, and only the worker drives it: a page may not start a turn in it, resume
    // it or steer it, or it would decide what that run does (docs/spec/SITE_ACCESS.md, slice 0). Its id reaches the
    // page in the run's own debug events, so knowing it proves nothing. An extension page is not a page here.
    if ((message.type === "INJECT_MESSAGE" || message.type === "START_RUN" || message.type === "RESUME_RUN")
        && isWorkerRun((message.payload as { runId?: unknown } | undefined)?.runId) && !isExtensionSender(sender)) {
        sendResponse(message.type === "INJECT_MESSAGE" ? { data: false } : { error: WORKER_RUN_REFUSED });
        return;
    }
    if (message.type === "INJECT_MESSAGE") {
        // a.say() steering a RUNNING background run: push the text into that run's inbox → the loop drains it
        // at the next step boundary. Only the OWNING tab may steer; an unknown/finished run is a no-op (the
        // page's run()-flush safety net picks up anything that lands too late).
        const p = message.payload as InjectMessagePayload;
        // A page's steer, or its wait for the person, is a turn of the site's own (sw-page-turn.ts `pageInject`): gated by
        // the start card's rules, shown with the site's name, and never stamped as typed on an extension surface.
        if (sender.tab?.id != null && !isExtensionSender(sender)) { pageInject(p, sender, personClaimed(message)).then(sendResponse, () => sendResponse({ data: false })); return true; }
        // The person's own word (an extension frame's), scrubbed by registered value before it is queued (ruling 39);
        // its `scrubInput: false` sends it as it is. The inbox is read after the scrub, which a turn can end during.
        const live = (): boolean => { const inbox = runInboxes.get(p.runId); return !!(inbox && inbox.tabId === sender.tab?.id && typeof p.text === "string"); };
        if (!live()) { sendResponse({ data: false }); return true; }
        void forTurn({ off: p.scrubInput === false, asIs: asIsTokens(p.asIs) }).then((scrub) => {
            if (!live()) { sendResponse({ data: false }); return; }
            const text = `${scrub.text(p.text)}${scrub.note()}`;
            runInboxes.get(p.runId)!.queue.push({ id: p.sayId, text, ...(p.origin ? { origin: p.origin } : {}) });
            resetTaskChain(p.runId);   // the chain of task-started turns is broken
            sendResponse({ data: true });
        }, (e) => sendResponse({ error: (e as Error)?.message || String(e) }));
        return true;
    }
    // A run the USER started from the HUD Commander or right-click menu, sent by the content-script shell on behalf of
    // the extension's own frame (the card or overlay app). Assembled here, never by the page (sw-run-start.ts). The
    // page cannot send this: the content script's page relay forwards only its HANDLE_MAP types.
    // The site lists, for DevTools Settings and the toolbar popup. Extension pages only: a page could otherwise approve
    // itself, or raise its own agent level. `edit` changes the lists; `origin` asks what they say about one origin, as
    // its three levels; `dismissUpgradeNotice` drops the one-time notice about the whitelist's move to origins.
    // The policy page (DevTools Settings, docs/dev/policies.md): read every policy, add a global one, edit or remove any.
    // EXTENSION PAGES ONLY, judged by the sender the browser reports: a policy decides what runs without asking, so a page
    // (or a content script relaying for one) that could add or widen one would be approving itself.
    if (message.type === "POLICIES") {
        if (!isExtensionSender(sender)) { sendResponse({ error: "refused" }); return; }
        const p = (message.payload || {}) as { op?: unknown; id?: unknown; hash?: unknown; confirm?: unknown; effect?: unknown; source?: unknown; label?: unknown; consumer?: unknown };
        const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.trim() && v.length <= max ? v : undefined);
        const effect = p.effect === "allow" || p.effect === "deny" || p.effect === "ask" ? p.effect : undefined;
        // Awaits the store's first storage read: a page that listed policies in an earlier worker life names ids this one
        // has not loaded yet, and a list answered before the read would be partial.
        void (async () => {
            await policiesReady;
            if (p.op === "add") {
                const source = str(p.source, POLICY_SOURCE_MAX), label = str(p.label, POLICY_LABEL_MAX);
                const consumer = p.consumer === "sh" || p.consumer === "setting" ? p.consumer : p.consumer === undefined || p.consumer === "fetch" ? "fetch" : undefined;
                if (!source || !label || !effect || !consumer) { sendResponse({ error: "a policy needs an effect (allow, deny or ask), a label and its code" }); return; }
                addGlobalPolicy({ consumer, effect, source, label });
            } else if (p.op === "edit") {
                const id = str(p.id, 100);
                if (id && isFilesRule(id)) { sendResponse({ error: "a hiding rule is not edited: remove it from its session's view and add another" }); return; }
                if (!id || !editPolicy(id, { source: str(p.source, POLICY_SOURCE_MAX), label: str(p.label, POLICY_LABEL_MAX), effect })) { sendResponse({ error: "no such policy" }); return; }
            } else if (p.op === "remove") {
                const id = str(p.id, 100);
                // Removing a hide widens: only a session's view removes one, and it shows what that exposes first.
                if (id && isFilesRule(id)) { sendResponse({ error: "a hiding rule is removed from its session's view, which shows what it exposes first" }); return; }
                if (!id || !removePolicy(id)) { sendResponse({ error: "no such policy" }); return; }
            } else if (p.op === "addFiles") {
                // The policy page's own form for a hiding rule for every session: the one write path `policy.files` uses.
                const source = str(p.source, POLICY_SOURCE_MAX);
                if (!source || (p.effect !== "hide" && p.effect !== "show")) { sendResponse({ error: "a hiding rule needs hide or show and a path or a glob" }); return; }
                const r = addFilesRule("", { effect: p.effect, source, scope: "global" });
                if ("refused" in r) { sendResponse({ error: `Refused: ${r.refused}.` }); return; }
            } else if (p.op === "removeFiles") {
                // A global hiding rule's remove: a widening one needs `confirm: true`, and refuses with the ids of what would
                // then decide, as a session's view does (the global rows are every session's).
                const id = str(p.id, 100);
                if (!id || !isFilesRule(id)) { sendResponse({ error: "no such hiding rule" }); return; }
                const r = removeFilesRule("", id, p.confirm === true);
                if (!r.removed) { sendResponse(r.why === "confirm" ? { error: "confirm", data: { exposes: r.exposes ?? [] } } : { error: "no such hiding rule" }); return; }
            } else if (p.op === "session") {
                // One session's effective view (docs/spec/POLICIES.md, "The effective view"): a read, so no change to answer with.
                const hash = str(p.hash, 100);
                if (!hash) { sendResponse({ error: "a session hash is needed" }); return; }
                sendResponse({ data: sessionPolicies(hash, shellStatus().host?.platform) });
                return;
            } else if (p.op === "removeChecked") {
                // A removal from a session's view: a widening one needs `confirm: true`, and refuses with the entry and what it would expose.
                const hash = str(p.hash, 100), id = str(p.id, 100);
                if (!hash || !id) { sendResponse({ error: "a session hash and a policy id are needed" }); return; }
                const r = removeFromSession(hash, id, p.confirm === true);
                if (!r.removed) { sendResponse(r.why === "confirm" ? { error: "confirm", data: { row: r.row } } : { error: "no such policy" }); return; }
                sendResponse({ data: sessionPolicies(hash, shellStatus().host?.platform) });
                return;
            } else if (p.op !== undefined && p.op !== "list") { sendResponse({ error: "unknown op" }); return; }
            sendResponse({ data: policyView() });
        })();
        return true;   // async: sendResponse fires after the saved policies are read
    }
    // The program manifests stored beside the shipped ones (PROGRAM_MANIFEST.md, "Registering a program"): read them,
    // register one, remove one. EXTENSION PAGES ONLY, judged by the sender the browser reports: a stored manifest can make
    // a program's calls free under the sandbox, so a page that could store one would be describing its own way in. What
    // the page adds is the person's word (`origin: "person"`); a model's draft arrives only through `propose_manifest`.
    // An add is pinned by the host, as a draft is (`checkDraft`: resolved and discarded, nothing runs); a pin or a hash
    // in the payload is never read, because only the host knows the file it resolves.
    if (message.type === "MANIFESTS") {
        if (!isExtensionSender(sender)) { sendResponse({ error: "refused" }); return; }
        const p = (message.payload || {}) as { op?: unknown; id?: unknown; scope?: unknown; root?: unknown; manifest?: unknown };
        void (async () => {
            let forced: string | undefined;
            if (p.op === "add") {
                const c = await checkDraft({ manifest: p.manifest, scope: p.scope }, "person", undefined, typeof p.root === "string" ? p.root : undefined);
                if ("error" in c) { sendResponse({ error: c.error.replace(/^Error: /, "") }); return; }
                const r = await addManifest(c.request);
                if ("refused" in r) { sendResponse({ error: r.refused }); return; }
                forced = c.forced;
            } else if (p.op === "remove") {
                if (typeof p.id !== "string" || !(await removeManifest(p.id))) { sendResponse({ error: "no such manifest" }); return; }
            } else if (p.op !== undefined && p.op !== "list") { sendResponse({ error: "unknown op" }); return; }
            sendResponse({ data: { ...(await manifestView()), ...(forced ? { forced } : {}) } });
        })().catch((e) => sendResponse({ error: (e as Error)?.message || String(e) }));
        return true;
    }
    // The tier 3 libraries stored for the read-only Python dialect (READONLY_LIBRARY_MANIFEST.md, "The runtime import
    // loop"): read them, remove one. EXTENSION PAGES ONLY. There is no add here: a library is stored only from a card the
    // person approved. A remove restarts every Python worker that was handed a library (ruling D): nothing unloads a module.
    // The person's registered secrets (SECRET_HANDLES.md, "The scrub as built"): list, add, remove. EXTENSION PAGES ONLY,
    // judged by the sender the browser reports; every answer is names and a count, never a value.
    if (message.type === "SECRET_REGISTRY") {
        if (!isExtensionSender(sender)) { sendResponse({ error: "refused" }); return; }
        secretRegistryOp((message.payload || {}) as { op?: unknown; name?: unknown; value?: unknown }).then(sendResponse, (e) => sendResponse({ error: (e as Error)?.message || String(e) }));
        return true;
    }
    // A composer's draft, scanned for the registered values its send would take out (ruling 39, SECRET_HANDLES.md, "What
    // the person sees"): spans, names and the tokens "send as is" sends back, never a value. EXTENSION PAGES ONLY, judged
    // by the sender the browser reports, and refused before the payload is read, so the refusal never differs by the text.
    if (message.type === "SCAN_TURN") {
        if (!isExtensionSender(sender)) { sendResponse({ error: "refused" }); return; }
        const texts = (message.payload as { texts?: unknown } | undefined)?.texts;
        if (!Array.isArray(texts) || texts.length > 64 || texts.some((t) => typeof t !== "string")) { sendResponse({ error: "texts must be a list of strings" }); return; }
        scanTurn(texts as string[]).then((data) => sendResponse({ data }), (e) => sendResponse(e instanceof TurnUnreadable ? { error: e.message, unreadable: true } : { error: "the draft could not be scanned" }));
        return true;
    }
    if (message.type === "LIBRARIES") {
        if (!isExtensionSender(sender)) { sendResponse({ error: "refused" }); return; }
        const p = (message.payload || {}) as { op?: unknown; id?: unknown };
        void (async () => {
            let restarted: number | undefined;
            if (p.op === "remove") {
                if (typeof p.id !== "string" || !(await removeLibrary(p.id))) { sendResponse({ error: "no such library" }); return; }
                restarted = await dropPythonLibraries();
            } else if (p.op !== undefined && p.op !== "list") { sendResponse({ error: "unknown op" }); return; }
            await librariesReady;
            sendResponse({ data: { libraries: storedLibraries(), ...(restarted !== undefined ? { restarted } : {}) } });
        })().catch((e) => sendResponse({ error: (e as Error)?.message || String(e) }));
        return true;
    }
    if (message.type === "SITE_ACCESS") {
        if (!isExtensionSender(sender)) { sendResponse({ error: "refused" }); return; }
        const p = (message.payload || {}) as { edit?: SiteEdit; origin?: string; dismissUpgradeNotice?: boolean };
        (async () => {
            if (p.dismissUpgradeNotice) await dismissUpgradeNotice();
            const lists = p.edit ? await editSiteAccess(p.edit) : await readSiteLists();
            // A revoke is decided before the editor hears it is done: a page-built run on a site it took away is the
            // worker's by then (nav-handover.ts).
            if (p.edit) await handOverOnRevoke().catch(() => []);
            const notice = await upgradeNotice();
            const origin = originOf(p.origin);
            const levels = origin ? await siteLevels(origin) : undefined;
            const decision = levels?.use;
            // An approval no list holds comes from the self-approval list: revoking it here would change nothing.
            const implied = !!origin && decision === "always" && !lists.always.includes(origin);
            // What its pages get of window.ml: the popup offers "Let it ask" only to a hidden site that may be marked.
            const shown = origin ? await presence(origin) : undefined;
            sendResponse({ data: { lists, ...(notice ? { upgradeNotice: true, upgradeDropped: notice.dropped } : {}), ...(origin ? { origin, decision, levels, presence: shown, ...(implied ? { implied: true } : {}) } : {}) } });
        })().catch((e) => sendResponse({ error: (e as Error)?.message || String(e) }));
        return true;
    }
    // The popup's "Waiting for you": the start asks on a tab, and Show, which opens that ask's card on the page. Extension
    // pages only, like SITE_ACCESS: a page learns nothing of another site's asks, and cannot raise a card by naming one.
    if (message.type === "START_ASKS") {
        if (!isExtensionSender(sender)) { sendResponse({ error: "refused" }); return; }
        const p = (message.payload || {}) as { tabId?: unknown; show?: unknown };
        if (typeof p.tabId !== "number") { sendResponse({ error: "START_ASKS needs a tabId." }); return; }
        const asks = waitingStarts(p.tabId);
        const ask = typeof p.show === "string" ? asks.find((a) => a.requestId === p.show) : undefined;
        // On a hidden page the card is the side panel's: the popup opened it within its click, and the panel selects the run.
        const tabId = p.tabId;
        if (ask) void tabHidden(tabId).then((hidden) => hidden ? cuePanel(tabId, { __mlShowRun: { hash: ask.runId } })
            : void chrome.tabs.sendMessage(tabId, { type: "ML_SHOW_START_ASK", runId: ask.runId }, { frameId: 0 }).catch(() => { /* the page is gone */ }));
        sendResponse({ data: { asks: asks.map((a) => ({ requestId: a.requestId, origin: a.origin, since: a.since })), ...(typeof p.show === "string" ? { shown: !!ask } : {}) } });
        return;
    }
    // ml.requestAccess (docs/spec/SITE_ACCESS_SLICE3.md PR 4): what a page asks for is judged on `sender` and on the gesture
    // fact the content script adds beside the payload; nothing in the payload but the request's shape is read. A page a
    // running agent opened is recorded in that run's step list and never shown as a prompt (Q17). Not behind the origin
    // gate: a site that may not use window.ml asks here, and only when its presence lets it (SITE_PRESENCE.md), read
    // from `sender` like everything else. An extension page is no site and asks nothing.
    if (message.type === "REQUEST_ACCESS") {
        const tabId = sender.tab?.id;
        const g = grantableOrigin(senderFacts(sender));
        if (tabId == null || isExtensionSender(sender) || "refused" in g) { sendResponse({ data: { state: "refused", reason: ASK_REFUSED.frame } }); return; }
        const p = (message.payload || {}) as { agents?: unknown; level?: unknown; reason?: unknown };
        (async () => {
            await navigationSettled(tabId);
            const shown = await presence(g.origin);
            // A hidden origin (denied, or unknown and not asking) gets one answer, whichever it is, and nothing stored: a
            // denied site must not learn it is denied from a request that should never have crossed (a page loaded with the
            // stub before its origin was hidden still sends one).
            if (shown === "hidden") { sendResponse({ data: { state: "refused", reason: ASK_REFUSED.off } }); return; }
            const opener = openedByRun(tabId, typeof sender.documentId === "string" ? sender.documentId : undefined);
            // While a run is driving this tab, its own clicks and keys are trusted input too: none of it is the person's
            // gesture (Q11), so nothing a run's click lets the page ask counts.
            const runDriving = [...(activeRuns.get(tabId) ?? [])].some((id) => runControllers.has(id));
            const answer = await requestAccess({ agents: p.agents, level: p.level, reason: p.reason },
                { origin: g.origin, gesture: message.gesture === true && !runDriving, openedByAgent: opener != null, sitesMayAsk: true });   // hidden returned above
            if (opener != null && answer.state === "refused" && answer.reason === ASK_REFUSED.openedByAgent) recordNotStarted(tabId, opener, g.origin);
            sendResponse({ data: answer });
        })().catch((e) => sendResponse({ error: (e as Error)?.message || String(e) }));
        return true;
    }
    // The popup's and Settings' view of the sites asking for access, and the person's answer to one. Extension pages only.
    if (message.type === "ACCESS_REQUESTS") {
        if (!isExtensionSender(sender)) { sendResponse({ error: "refused" }); return; }
        const p = (message.payload || {}) as { origin?: unknown; decision?: RequestDecision };
        if (p.decision !== undefined && !isRequestDecision(p.decision)) { sendResponse({ error: "not a decision" }); return; }
        const decide = typeof p.origin === "string" && p.decision !== undefined;
        (decide ? decideRequest(p.origin as string, p.decision as RequestDecision) : waitingRequests())
            .then((requests) => sendResponse({ data: { requests } }), (e) => sendResponse({ error: (e as Error)?.message || String(e) }));
        return true;
    }
    // The panel's own composer: a hidden page's side panel is an extension page with no tab, so it names the one it shows.
    if (message.type === "PANEL_START_RUN") {
        const tabId = (message.payload as { tabId?: unknown } | undefined)?.tabId;
        if (!isExtensionSender(sender) || sender.tab || typeof tabId !== "number") { sendResponse({ error: "refused" }); return; }
        const { tabId: _named, ...req } = message.payload as import("./agent/run-assembly").UserRunRequest & { tabId: number };
        startUserRun(tabId, req, { keep: !!message.keep })
            .then(({ hash }) => sendResponse({ data: { hash } }), (e) => sendResponse({ error: (e as Error)?.message || String(e) }));
        return true;
    }
    // The popup's "Open panel" rows: the tabs whose closed side panel has something waiting (a gate of a run there, or
    // what a gesture asked of it). Extension pages only; each tab is named by the origin the browser reports.
    if (message.type === "PANEL_WAITS") {
        if (!isExtensionSender(sender)) { sendResponse({ error: "refused" }); return; }
        void panelWaits().then((tabs) => sendResponse({ data: { tabs } }), () => sendResponse({ data: { tabs: [] } }));
        return true;
    }
    if (message.type === "USER_START_RUN") {
        const tabId = sender.tab?.id;
        if (tabId == null) { sendResponse({ error: "USER_START_RUN must come from a tab." }); return; }
        startUserRun(tabId, message.payload || {}, { keep: !!message.keep })
            .then(({ hash }) => sendResponse({ data: { hash } }), (e) => sendResponse({ error: (e as Error)?.message || String(e) }));
        return true;
    }
    // The same composer's follow-up or Continue: driven from here when the run is the worker's, else `{ data: null }`
    // and the shell hands it to the page, which still owns the runs and chats it built.
    if (message.type === "USER_RUN_ACTION") {
        const p = (message.payload || {}) as { hash?: unknown; action?: unknown };
        if (sender.tab?.id == null || typeof p.hash !== "string" || (p.action !== "send" && p.action !== "continue")) { sendResponse({ data: null }); return; }
        userRunAction(p.hash, p.action, message.payload, sender.tab.id).then((outcome) => sendResponse({ data: outcome }), (e) => {
            // Images the run may not be sent (vision not known, no reader): said in the run's step list, since this
            // surface has no other place to say it, and answered as handled so the shell does not hand it to the page.
            if (e instanceof ImagesRefused || e instanceof FilesRefused || e instanceof PageGone || e instanceof TurnUnreadable) { noteRefusedTurn(p.hash as string, e.message, sender.tab?.id); sendResponse({ data: null, refused: e.message }); return; }
            // Privacy mode covers the tab: refused with the person's sentence, so the shell does not hand it to the page.
            if (e instanceof PrivacyRefused || e instanceof PlacementRefused) {
                void placementText(sender.tab?.id ?? null).then((why) => { noteRefusedTurn(p.hash as string, why, sender.tab?.id); sendResponse({ data: null, refused: why }); });
                return;
            }
            sendResponse({ data: null });
        });
        return true;
    }
    if (message.type === "START_RUN" || message.type === "RESUME_RUN") {
        startBackgroundRun(message, sender, sendResponse);
        return true;   // async: sendResponse fires when the whole run finishes
    }
    if (message.type === "PYTHON_PREWARM") { pythonPrewarm(message, sender, sendResponse); return true; }
    // The HUD Commander's prewarm, from the shell rather than the page (shell.ts), so it is not behind the origin gate. It
    // only starts Pyodide early, which a page could already cause by being where a person opens the Commander.
    if (message.type === "USER_PYTHON_PREWARM") { pythonPrewarm(message, sender, sendResponse); return true; }
    if (message.type === "PYTHON_EXEC") { pythonExec(message, sender, sendResponse); return true; }   // async
    // The Python bench's Stop: extension pages only, and never in HANDLE_MAP, so no page can start it (sw-python.ts).
    if (message.type === "PYTHON_INTERRUPT") { pythonInterrupt(sender, sendResponse); return true; }   // async
    // One `ml` call over the wire from a client the worker opened (sw-ml-wire.ts): answered by the sender and the handle,
    // never the run id. Not in HANDLE_MAP, so a page cannot start it, and a tab's sender never matches a client.
    if (message.type === "ML_CALL") return onMlCall(message, sender, sendResponse);
    // A page-side tool of a background-hosted run calling `ml.dereference`. Answered only for a run WE are
    // hosting, from that run's own pointer store — the resolver the loop handed us at start (tokenSink).
    // A stored table's columns (`t.col(…)` on a stored table's facade, POINTER_VALUES slice 7). Answered only for a run WE
    // host, running on the SENDER's tab, that holds the value: the key reaches the page with the pointer, so the key
    // alone must never be enough.
    if (message.type === "VALUE_COLUMNS") {
        (async () => {
            const runId = String(message.runId || ""), key = String(message.key || "");
            const names = Array.isArray(message.names) ? (message.names as unknown[]).map(String) : [];
            // The view's plan arrives as data: a field outside its closed shape, or a limit that is not a count, is refused.
            const plan = checkReadPlan(message as Record<string, unknown>);
            if ("refused" in plan) { sendResponse({ error: `Refused: ${plan.refused}.` }); return; }
            const tabId = sender.tab?.id;
            // A stored table's columns go only to a page whose site may use window.ml now: the run's page after a revoke
            // (or anything else on an unapproved site) is refused, though the call that named it was sent before.
            if (!isExtensionSender(sender) && !(await pageApproved(sender.url ?? sender.tab?.url ?? ""))) {
                sendResponse({ error: "Refused: this page's site may not use window.ml." }); return;
            }
            const holders = await valueHolders(key);
            // A PAGE-HOSTED run has no run id this worker can check, so its entitlement is the tab's: the value was
            // disclosed to this tab and the document it was disclosed to is still here (pageValueSession). The run id
            // in the message is then decorative, and deliberately not trusted for anything.
            const viaPage = tabId != null && !!holders?.includes(pageValueSession(tabId));
            if (!viaPage && (!derefByRun.has(runId) || tabId == null || !activeRuns.get(tabId)?.has(runId))) {
                sendResponse({ error: `No run on this page holds a stored table to read ("${runId}").` });
                return;
            }
            if (!viaPage && holders && !holders.includes(runId)) { sendResponse({ error: "That stored table is not held by this run." }); return; }
            // A run this worker hosts reads columns only for a key sent with its in-flight approved call: the page
            // shares that call's world, and a key it saw earlier in the run must not be enough (named-reads.ts).
            if (!viaPage && !(execReads.get(runId) ?? []).some((r) => r.meta?.table && r.meta.value === key)) {
                sendResponse({ error: "That stored table was not named by the running script." }); return;
            }
            try {
                // Faked as code reads it (ruling 133), with the run's session's fakes, or the tab's for a page-hosted run.
                const forms = await sessionFakeForms(viaPage ? `page:${tabId}` : runId).catch(() => null);
                const r = await readStoredColumns(key, names, { ...(typeof message.delimiter === "string" ? { delimiter: message.delimiter } : {}), ...(message.headerless ? { headerless: true } : {}) }, forms, plan);
                sendResponse(r);
            } catch (e) { sendResponse({ error: (e as Error)?.message || String(e) }); }
        })();
        return true;
    }
    if (message.type === "PAGE_TOOL_STREAM") {
        // A LIVE output chunk from a DELEGATED page tool (its ctx.stream) → hand it to the in-flight call's
        // sink, which is the loop's throttled fan → an agent-step `streamOutput` delta on every surface.
        // Keyed by runId: the loop delegates tool calls sequentially, so one is in flight per run.
        // Only from the run's own tab and frame: the run id reaches other tabs (a page-hosted run handed to the
        // worker, a session message), and a line from one would show as this tool's output.
        const onItsTab = sender.tab?.id != null && (sender.frameId ?? 0) === 0 && !!activeRuns.get(sender.tab.id)?.has(String(message.runId || ""));
        const sink = onItsTab ? delegateStreams.get(message.runId) : undefined;
        // `skipped`: characters the page's sender left out before this chunk (stream-sender.ts), which the fan counts.
        const skipped = typeof message.skipped === "number" && message.skipped > 0 ? message.skipped : undefined;
        if (sink) { try { sink(String(message.chunk ?? ""), typeof message.ts === "number" ? message.ts : undefined, skipped); } catch { /* a bad sink must not break the run */ } }
        return false;
    }
    if (message.type === "PY_STDOUT") { relayPyStdout(message); return false; }
    if (message.type === "PY_STARTED") { pythonStarted(message, sender); return false; }
    if (message.type === "PY_DONE") { void pythonDone(message, sender); return false; }
    if (message.type === "PY_REAPED") { pythonReaped(message, sender, noteRunLine); return false; }
    if (message.type === "PY_NS_DROPPED") { pythonNamespaceDropped(message, sender); return false; }
    if (message.type === "FILES_ATTACHED") { sendResponse(filesAttached(message, sender)); return false; }
    if (message.type === "FILES_SECRET_FORMS") { void filesSecretForms(message, sender).then(sendResponse); return true; }
    if (message.type === "FILES_SPLICED") { void filesSpliced(message, sender); return false; }
    if (message.type === "FILES_QUOTA") { void filesQuota(sender).then(sendResponse); return true; }
    if (message.type === "FILES_LOST") { void filesLost(message, sender); return false; }
    if (message.type === "FILES_COMMITTED") { filesCommitted(message, sender); return false; }
    if (message.type === "FILES_HIDE_LIST") { void filesHideList(message, sender).then(sendResponse); return true; }
    if (message.type === "SERVER_TOOL_EXEC") {
        // Run ONE OpenWebUI-configured tool. CHOKE POINT, and a real one: the fetch spends the user's API
        // key, and the tool it runs is caller-chosen — a hostile page reaching this handler directly could
        // invoke any tool the user has configured, which is a different capability from spending tokens on
        // a chat call. So an untrusted page may only run a call it holds a per-call grant for, minted when
        // its agent run APPROVED that exact call. Same shape as out-of-dialect Python and FETCH_SHEET.
        (async () => {
            const toolId = String(message.payload?.toolId ?? "");
            const name = String(message.payload?.name ?? "");
            const args = (message.payload?.args ?? {}) as Record<string, unknown>;
            if (await senderTrust(sender) === "untrusted") {
                const key = serverToolKey(toolId, name, args);
                if (!(sender.tab?.id != null && tabGrants(sender.tab.id)?.serverTools.has(key))) {
                    sendResponse({ error: "Refused: running a server-side tool needs approval on this page. Run it through an agent and approve it, or add this site to the list of sites that approve their own actions (DevTools Settings → Permissions)." });
                    return;
                }
            }
            // LIVE frames (opt-in), keyed by the page's requestId exactly as python's stdout is.
            const streamId: string | undefined = message.payload?.stream ? message.requestId : undefined;
            if (streamId && sender.tab?.id != null) serverToolTabs.set(streamId, sender.tab.id);
            const ctl = new AbortController();
            if (message.requestId) inflight.set(message.requestId, ctl);
            try {
                const end = await executeServerTool({
                    toolId, name, args, signal: ctl.signal,
                    onFrame: streamId ? (frame, at) => {
                        const tabId = serverToolTabs.get(streamId);
                        if (tabId != null) chrome.tabs.sendMessage(tabId, { type: "SERVER_TOOL_STREAM", requestId: streamId, frame, at }).catch(() => { /* page gone */ });
                    } : undefined,
                });
                // The ok/not-ok split is carried through verbatim rather than flattened: a tool that THREW is
                // a step outcome the model reads, and a stream that never completed is not.
                sendResponse({ data: serverToolResult(end) });
            } catch (e) {
                sendResponse({ error: String((e as Error)?.message || e) });
            } finally {
                if (streamId) serverToolTabs.delete(streamId);
                if (message.requestId) inflight.delete(message.requestId);
            }
        })();
        return true;
    }
    if (message.type === "FETCH_SHEET") {
        // Fetch a Google Sheet's CSV export CREDENTIALED (the user's own Google session), so it works on
        // private corporate sheets — the DOM path is useless (Sheets is canvas). CHOKE-POINT: the host-lock
        // stops general SSRF, but the sheet id is caller-chosen and this spends the user's cookies — so an
        // untrusted page may only read a sheet it holds a per-call grant for (minted when its agent run
        // approved it). A trusted surface / whitelisted domain is unrestricted (host-lock still applies).
        (async () => {
            const url = message.payload?.url || "";
            if (await senderTrust(sender) === "untrusted") {
                const id = googleSheetId(url);
                if (!(id && sender.tab?.id != null && tabGrants(sender.tab.id)?.sheets.has(id))) {
                    sendResponse({ error: "Refused: this sheet has not been approved for this page. Run it through an agent and approve it, or add this site to the list of sites that approve their own actions (DevTools Settings → Permissions)." });
                    return;
                }
            }
            try { sendResponse({ data: await fetchSheetCsv(url) }); }   // { csv, name } — name from Content-Disposition
            catch (err) { sendResponse({ error: (err as Error)?.message || String(err) }); }
        })();
        return true;   // async
    }
    if (message.type === "FETCH_URL") {
        // ml.fetch(url): a GET the agent uses to READ content the page can't (a raw file, a JSON API, another
        // site) — bypasses CORS via host permissions. Uncredentialed by default (no cookies); `credentials`
        // sends the user's session and `rendered` loads it in a tab so its JS runs (see the branches). CHOKE-POINT:
        // there's no URL host-lock (arbitrary URLs are the point), so the boundary IS the consent — an
        // untrusted page may fetch only a URL the user approved for THIS tab (grown in a run's approval,
        // unforgeable). A trusted surface / whitelisted domain is unrestricted. Only http(s) targets.
        void pageFetchCaller(sender).then((caller) => fetchUrlFor(message.payload, caller)).then(sendResponse);
        return true;   // async
    }
    if (message.type === "OPEN_CHAT_PAGE") {
        // The chat page, opened or focused at a view: the popup's buttons, and a `window-ml:` link on the HUD card,
        // which draws no Settings (docs/spec/LINKS.md). EXTENSION-ORIGIN ONLY, by the sender's URL (the card is our
        // iframe in a page tab, so `sender.tab` is set), and not in HANDLE_MAP, so a page cannot reach it. The URL is
        // `chat.html` and the hash of an address a link resolves (`chatHashFor`), never one the sender sends.
        const hash = isExtensionSender(sender) ? chatHashFor(message.payload?.address) : null;
        if (hash == null) { sendResponse({ error: "refused" }); return true; }
        openChatPage(hash).then(() => sendResponse({ data: true }), (e) => sendResponse({ error: (e as Error)?.message || String(e) }));
        return true;   // async
    }
    if (message.type === "OPEN_EXTENSIONS_PAGE") {
        // Deep-link to THIS extension's details page (where "Allow in Incognito" lives) — opened for the
        // Settings/popup "Incognito rendering" button. EXTENSION-ORIGIN ONLY (a page can't reach
        // chrome.runtime.onMessage, but guard anyway): the URL is derived here (browser-correct scheme +
        // chrome.runtime.id), never taken from the sender, so this can't be turned into an "open any URL".
        if (!isExtensionSender(sender)) { sendResponse({ error: "refused" }); return true; }
        let scheme = "chrome"; try { scheme = browserInfo().scheme; } catch { /* default */ }
        chrome.tabs.create({ url: `${scheme}://extensions/?id=${chrome.runtime.id}` })
            .then(() => sendResponse({ data: true }))
            .catch((e) => sendResponse({ error: (e as Error)?.message || String(e) }));
        return true;   // async
    }
    if (message.type === "FETCH_SHEET_TITLE") {
        // TITLE-ONLY, pre-approval: the approval card fetches just the sheet name so the USER sees WHICH
        // sheet they're granting (the MODEL never gets it). INTERNAL-ONLY — it's not in the content relay.
        // Gate on the sender's ORIGIN, not on sender.tab: the DevTools panel is a top-level extension page
        // (sender.tab == null), but the overlay/off-mode card is our extension-origin IFRAME embedded in a
        // page tab (sender.tab is SET, sender.url is our origin). The old `sender.tab != null` guard wrongly
        // refused that embedded card, so the HUD showed the generic "Google Sheet" instead of the real title.
        // A web page can't reach chrome.runtime.onMessage at all; a content script's sender.url is the page url.
        if (!isExtensionSender(sender)) { sendResponse({ data: null }); return true; }
        const id = String(message.payload?.id || "").trim();
        const url = `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=0`;
        if (!/^[A-Za-z0-9_-]+$/.test(id) || !SHEET_URL_OK.test(url)) { sendResponse({ data: null }); return true; }
        // Privacy mode, "all tabs" (gate 8): no read with the person's cookies, this one included; the card names no sheet.
        sessionCovered().then((covered) => covered ? null : fetch(url, { method: "HEAD", credentials: "include" }))
            .then((res) => !res ? sendResponse({ data: null }) : sendResponse({ data: res.ok ? sheetNameFromDisposition(res.headers.get("content-disposition")) : null }))
            .catch(() => sendResponse({ data: null }));
        return true;   // async
    }
    if (message.type === "ABORT_TASK") {
        // Cancel an in-flight task by its requestId (currently only FETCH_LLM registers a
        // controller). Fire-and-forget — no sendResponse, so don't keep the channel open.
        const ctl = inflight.get(message.payload?.requestId);
        if (ctl) { ctl.abort(); inflight.delete(message.payload.requestId); }
        return;
    }
    if (message.type === "FETCH_LLM") {
        // Register an AbortController keyed by requestId so an ABORT_TASK (from ml.agent's signal)
        // can kill the in-flight fetch — don't leave a slow local generation running after cancel.
        const rid: string | undefined = message.requestId;
        const ctl = new AbortController();
        if (rid) inflight.set(rid, ctl);
        const done = () => { if (rid) inflight.delete(rid); };
        // A page's call is its own: it may not file its generation under a run the worker built (sw-runs.ts).
        // A page's request leaves for the backend with no registered secret in any message, and nothing about it said back.
        const fromPage = !!sender.tab && !isExtensionSender(sender);
        // The utility profile's calls (an extension frame's HUD summary included) leave with no registered secret too.
        (fromPage || message.payload?.extend === "utility" ? forBackendFromPage(withoutWorkerSession(message.payload)) : Promise.resolve(sender.tab ? withoutWorkerSession(message.payload) : message.payload))
            .then((payload) => fetchLLM(payload, ctl.signal))
            // raw (ml.step) returns { content, tool_calls } as data; normal chat
            // returns the content string, with sources alongside only when present.
            .then((result: any) => {
                if (message.payload.raw) return sendResponse({ data: result });
                const resp: any = { data: result.content, model: result.model ?? null };
                if (result.sources && result.sources.length) resp.sources = result.sources;
                if (result.reasoning) resp.reasoning = result.reasoning;
                if (result.usage) resp.usage = result.usage;
                sendResponse(resp);
            })
            .catch(err => sendResponse({ error: err.message }))
            .finally(done);
        return true; // Keep channel open for async fetch

    } else if (message.type === "LIST_MODELS") {
        // Config overrides are only honored from the extension's own pages
        // (popup); pages relaying through the content script (sender.tab set)
        // must not be able to point the saved API key at another host.
        // Filter the returned list by the model-filter whitelist too, so a page's
        // ml.models() never even SEES an excluded (e.g. cloud) model, and the settings
        // datalists only offer allowed ones. Enforcement still lives in prepareRequest;
        // this is the "don't surface it" half.
        // `kinds: true` additionally reports each model's CAPABILITIES, so a picker can tell a chat model
        // from an embedding one. OPT-IN because it costs an /api/show per model (~60-110ms each, bounded
        // concurrency, cached for the worker's life): the settings and popup pickers want it, while the
        // composer and the VRAM panel just want names and must not pay for it. The overlay sidebar is OUR page in
        // a frame of a web page's tab, so it has `sender.tab` like a page does: `!sender.tab` alone left its
        // Settings with no capabilities and an embedding picker that said no model reports the capability.
        const wantKinds = (!sender.tab || isExtensionSender(sender)) && !!(message.payload as { kinds?: unknown })?.kinds;
        Promise.all([listAvailableModels(sender.tab ? {} : (message.payload || {})), getConfig()])
            .then(async ([{ ids, ollamaModels }, cfg]) => {
                const keep = (m: string) => modelFilterAllows(m, cfg.modelFilter);
                const data = ids.filter(keep);
                const info = wantKinds ? await modelCapabilitiesBatch(cfg, data) : undefined;
                sendResponse({ data, ollamaModels: ollamaModels ? ollamaModels.filter(keep) : null, ...(info ? { kinds: info.caps, dims: info.dims } : {}) });
            })
            .catch(err => sendResponse({ error: err.message }));
        return true;

    } else if (message.type === "OLLAMA_INFO") {
        // Read-only machine CAPACITY (per-device VRAM, system RAM). No sender gating, for the same reason as
        // OLLAMA_PS: it exposes nothing about the URL or key, only what hardware the box has. Resolves to null
        // when the route isn't served, which the page must read as "unknown", never as zero.
        fetchOllamaInfo()
            .then(info => sendResponse({ data: info }))
            .catch(e => sendResponse({ error: String((e as Error)?.message || e) }));
        return true;
    } else if (message.type === "USER_FOCUS") {
        // chat_metadata's "user focus" line, relative to the SENDER's own tab and always COARSE: it names no other
        // site, since the asking page reads the answer. What coarse reveals (another tab, the chat page, away from the
        // browser) is no more than a page can infer from its own focus and visibility, bar that the chat page is
        // open. A sender with no tab gets nothing: this is a page's question about itself.
        const tabId = sender.tab?.id;
        const hash = typeof message.payload?.hash === "string" ? message.payload.hash.slice(0, 64) : "";
        if (tabId == null) { sendResponse({ data: null }); return; }
        focusLineFor(hash, tabId, "coarse").then((line) => sendResponse({ data: line })).catch(() => sendResponse({ data: null }));
        return true;
    } else if (message.type === "LIST_SERVER_TOOLS") {
        // Read-only discovery of what `toolIds` accepts. No sender gating: the tool
        // list is scoped to the saved API key by OpenWebUI itself (its access control),
        // and names/specs are no more secret than the model list — the URL and key stay
        // behind the worker either way.
        listServerTools()
            .then(tools => sendResponse({ data: tools }))
            .catch(err => sendResponse({ error: err.message }));
        return true;

    } else if (message.type === "SET_MODEL") {
        setModel(message.payload && message.payload.model)
            .then(model => sendResponse({ data: model }))
            .catch(err => sendResponse({ error: err.message }));
        return true;

    } else if (message.type === "GET_MODEL") {
        getConfig()
            .then(config => sendResponse({ data: config.model }))
            .catch(err => sendResponse({ error: err.message }));
        return true;

    } else if (message.type === "GET_INVOCATION") {
        // How to open the HUD on THIS install (sw-invocation.ts). Non-secret, so no sender gating.
        invocationInfo().then(data => sendResponse({ data }));
        return true;

    } else if (message.type === "GET_CONFIG") {
        // Non-secret config the page may read (model/OCR model/format). The URL
        // and API key are deliberately withheld — see the security invariants.
        getConfig()
            // Whether THIS page's origin is on the self-approval list is computed from the trusted `sender` (its
            // origin, frame and URL, as the browser stamps them), NOT anything the page sends, and only that boolean crosses.
            .then(async config => sendResponse({ data: publicConfig(config, sender.tab != null && await senderSelfApproves(selfApprovalFacts(sender))) }))
            .catch(err => sendResponse({ error: err.message }));
        return true;

    } else if (message.type === "EMBED") {
        // Embedding runs on the user's own box like any other model call, so a page may ask — the same
        // reasoning that lets a page call ml.chat. The resolved model, asked or configured, passes the access whitelist, so a
        // page cannot reach a model the user excluded, and the resolved model is reported back so a caller
        // can see WHICH geometry the vectors are in (comparing across models is meaningless).
        (async () => {
            const inputs = (message.payload as { inputs?: unknown })?.inputs;
            const asked = String((message.payload as { model?: unknown })?.model || "");
            if (!Array.isArray(inputs) || inputs.some((i) => typeof i !== "string")) { sendResponse({ error: "EMBED needs `inputs`: an array of strings." }); return; }
            try {
                const cfg = await getConfig();
                const model = asked || cfg.embeddingModel;
                // The RESOLVED model, whoever chose it: the configured embedding model is as filterable as one a page names.
                if (model && !modelFilterAllows(model, cfg.modelFilter)) { sendResponse({ error: `Refused: "${model}" is excluded by the model filter.` }); return; }
                sendResponse({ data: { model, vectors: await embedTexts(cfg, model, inputs as string[]) } });
            } catch (e) { sendResponse({ error: (e as Error)?.message || String(e) }); }
        })();
        return true;

    } else if (message.type === "MODEL_CAPS") {
        getConfig()
            .then(config => modelCapabilities(config, (message.payload && message.payload.model) || config.model))
            .then(caps => sendResponse({ data: caps }))
            .catch(err => sendResponse({ error: err.message }));
        return true;

    } else if (message.type === "DUMP_EVENTS") {
        // `ml.__events()` — everything the panel derives its timeline FROM, in one object, so a lane that
        // draws something impossible can be reproduced instead of described. Deliberately the raw INPUTS
        // rather than the drawn events: the derivation (`eventsFrom` + `machineEventFrom`) is pure and
        // shared, so a fixture built from these exercises the real thing rather than a snapshot of its
        // output. The frames are machine capacity, no URL and no key. The tab's debug buffer also holds the worker's
        // events for every run on the tab, so a page gets only the ones of sessions it took part in: a run the worker
        // built may have read another site before it came here (docs/spec/SITE_ACCESS.md, attack 15).
        (async () => {
            const tabId = sender.tab?.id;
            sendResponse({ data: {
                capturedAt: Date.now(),
                tabId: tabId ?? null,
                // Nor a start card's notice: it names the ask a decision is keyed by, which is the person's to answer.
                debug: tabId != null ? (debugBuffer.get(tabId) || []).filter((ev) => workerClaimOf(ev) !== "owns" && !WORKER_ONLY_KINDS.has((ev as { kind?: string })?.kind as SiteRunEvent["kind"])) : [],
                frames: recentFrames(),
                stream: resourceStreamStatus(),
                ps: await listLoadedModels().catch(() => null),
                info: await fetchOllamaInfo().catch(() => null),
            } });
        })();
        return true;

    } else if (message.type === "HOUSEKEEPING_REPORT") {
        // Another context (the offscreen doc, a page's fetch cache) reporting what it decided. `origin` comes
        // from `sender`, never the payload; nothing reads the log to decide anything, so a page may report.
        sendResponse(handleHousekeepingReport(message.payload, sender));
        return;

    } else if (message.type === "DUMP_HOUSEKEEPING") {
        // `ml.__housekeeping()` and the DevTools panel. A page sees another tab's events without their key/detail.
        handleHousekeepingDump(message.payload, sender).then(sendResponse, (e) => sendResponse({ error: String((e as Error)?.message || e) }));
        return true;

    } else if (message.type === "DUMP_JOBS") {
        // The Background work section: what each self-acting job is doing now. Extension pages only (sw-housekeeping.ts).
        handleJobsDump(sender).then(sendResponse, (e) => sendResponse({ error: String((e as Error)?.message || e) }));
        return true;

    } else if (message.type === "SHELL_STATUS") {
        // The process host as the Settings page shows it (sw-shell.ts). Extension pages only: measuring it with
        // `refresh` starts the host process, which nothing a page sends may cause.
        if (!isExtensionSender(sender)) { sendResponse({ error: "Refused" }); return true; }
        const refresh = (message.payload as { refresh?: unknown } | undefined)?.refresh === true;
        // `probe` (the installer guide's "Check again") says hello to the host whatever the settings say; nothing more.
        const probe = (message.payload as { probe?: unknown } | undefined)?.probe === true;
        (probe ? probeShell() : refresh ? refreshShell() : shellStatusRead()).then((data) => sendResponse({ data }), (e) => sendResponse({ error: String((e as Error)?.message || e) }));
        return true;

    } else if (message.type === "SESSION_TITLE") {
        // The session's one title, owned by the worker (sw-sessions.ts titleSession). Extension pages only.
        handleSessionTitle(message.payload, sender).then(sendResponse, (e) => sendResponse({ error: String((e as Error)?.message || e) }));
        return true;
    } else if (message.type === "DUMP_RUN_LOG") {
        // The chat page's Execution log panel. Extension pages only: the ring holds every run's records, and a
        // record's key can be another tab's URL (sw-run-log.ts says why the model's own read waits for a gate).
        handleRunLogDump(message.payload, sender).then(sendResponse, (e) => sendResponse({ error: String((e as Error)?.message || e) }));
        return true;

    } else if (message.type === "DUMP_RUN_STATE") {
        // The chat page's Run state panel (the state inspector). Extension pages only: it carries the run's grants.
        handleRunStateDump(message.payload, sender).then(sendResponse, (e) => sendResponse({ error: String((e as Error)?.message || e) }));
        return true;

    } else if (message.type === "SESSION_STORAGE_STATS") {
        // Extension pages only. The answer lists session hashes, and a saved session is readable by any page that
        // knows its hash, so a page must never be able to ask for the list.
        if (senderOrigin(sender) === "page") { sendResponse({ error: "Refused: session storage stats are for extension pages." }); return; }
        sessionStorageStats().then((data) => sendResponse({ data }), (e) => sendResponse({ error: String((e as Error)?.message || e) }));
        return true;

    } else if (message.type === "STORAGE_HISTORY") {
        // The DevTools Settings Storage section. Extension pages only, like SESSION_STORAGE_STATS: it names sessions.
        if (senderOrigin(sender) === "page") { sendResponse({ error: "Refused: storage history is for extension pages." }); return; }
        if (!sessionStore) { sendResponse({ data: null }); return; }
        storageReport().then((data) => sendResponse({ data }), (e) => sendResponse({ error: String((e as Error)?.message || e) }));
        return true;

    } else if (message.type === "PRICE_CALLS") {
        // The panel's spend view: what each of a session's calls cost, priced against the snapshot it ran under.
        // Extension pages only: the snapshot bodies hold the box's raw model list, which `modelFilter` would hide.
        if (senderOrigin(sender) === "page") { sendResponse({ error: "Refused: spend is for extension pages." }); return; }
        costCalls((message.payload as { calls?: unknown } | undefined)?.calls).then((data) => sendResponse({ data }), (e) => sendResponse({ error: String((e as Error)?.message || e) }));
        return true;

    } else if (message.type === "ARCHIVE_FOLDER") {
        // Settings' archive folder section: its state, or what to do after a click. Extension pages only.
        if (senderOrigin(sender) === "page") { sendResponse({ error: "Refused: the archive folder is for extension pages." }); return; }
        const folder = (message.payload ?? {}) as { action?: unknown; form?: unknown };
        folderAction(folder.action, folder.form).then((data) => sendResponse({ data }), (e) => sendResponse({ error: String((e as Error)?.message || e) }));
        return true;

    } else if (message.type === "BACKUP") {
        // Settings' backup and restore: `create`, `offer`, `restore`. Extension pages only; a restore writes settings and the site lists.
        if (senderOrigin(sender) === "page") { sendResponse({ error: "Refused: backup is for extension pages." }); return; }
        backupAction(message.payload).then((data) => sendResponse({ data }), (e) => sendResponse(backupFailure(e)));
        return true;

    } else if (message.type === "HUB_RUNTIME") {
        // This browser as a runtime on a hub: where it stands, or what just happened in the page that paired it
        // (`paired`: read the keyring again; `left`: stop), its allowlist (`devices`, `revoke` + `principal`), and its history (`log`). Extension pages only — a page's main world must not
        // even learn whether this browser is reachable from elsewhere.
        if (senderOrigin(sender) === "page") { sendResponse({ error: "Refused: the hub connection is for extension pages." }); return; }
        const { action, principal } = (message.payload ?? {}) as { action?: unknown; principal?: unknown };
        if (action === "devices") { void ensureHubRuntime().then(() => sendResponse({ data: hubDevices() })); return true; }
        if (action === "log") { void hubLog().then((data) => sendResponse({ data })); return true; }
        if (action === "revoke") {
            revokeHubDevice(String(principal ?? "")).then((data) => sendResponse({ data }), (e) => sendResponse({ error: String((e as Error)?.message || e) }));
            return true;
        }
        if (action === "left") stopHubRuntime();
        const ready = action === "paired" ? (stopHubRuntime(), ensureHubRuntime()) : Promise.resolve();
        ready.then(() => sendResponse({ data: hubState() }), (e) => sendResponse({ error: String((e as Error)?.message || e) }));
        return true;

    } else if (message.type === "DUMP_LOADS") {
        // `ml.__loads()` — the per-load records kept for tuning the VRAM predictor (see load-records.ts). Machine
        // facts only, like DUMP_EVENTS: no URL, no key. Clearing them is harmless to anything but the collection,
        // so a page may ask; they are only ever gathered while the user has the toggle on.
        (async () => {
            const got = await chrome.storage.local.get({ [LOAD_RECORDS_KEY]: [] });
            if ((message.payload as { clear?: boolean } | undefined)?.clear) await chrome.storage.local.set({ [LOAD_RECORDS_KEY]: [] });
            sendResponse({ data: got[LOAD_RECORDS_KEY] });
        })().catch((e) => sendResponse({ error: String((e as Error)?.message || e) }));
        return true;

    } else if (message.type === "OLLAMA_PS") {
        listLoadedModels()
            .then(models => sendResponse({ data: models }))
            .catch(err => sendResponse({ error: err.message }));
        return true;

    } else if (message.type === "OLLAMA_UNLOAD") {
        unloadModels(message.payload && message.payload.model)
            .then(unloaded => sendResponse({ data: unloaded }))
            .catch(err => sendResponse({ error: err.message }));
        return true;

    } else if (message.type === "FETCH_IMAGE_B64") {
        // A public image's bytes for a page whose canvas would taint: no cookies, a public host only (the first URL
        // and the one a redirect ends on), image bytes only, capped, one failure text (sw-image-fetch.ts).
        void fetchImageDataUrl(String(message.payload?.url ?? "")).then(sendResponse);
        return true;

    } else if (message.type === "CAPTURE_TAB") {
        // Screenshot the visible viewport so the page can crop it to an element.
        // Privileged: pages can't capture pixels, and a cross-origin canvas would
        // taint (FETCH_IMAGE_B64 reads a public image's bytes for the same reason). A page's
        // capture is of its OWN tab only (sw-capture.ts): captureVisibleTab shoots
        // whatever its window shows, which for a tab in the background is another site.
        const doCapture = () => sender.tab
            ? (sender.tab.id != null ? captureOwnTab(sender.tab.id) : Promise.reject(new Error(NOT_SHOWING)))
            : captureShowingTab();
        (async () => {
            const cfg = await getConfig();
            const tabId = sender.tab?.id;
            // PREFER CDP when it's enabled: Page.captureScreenshot captures the SAME viewport at the SAME device
            // pixel ratio as captureVisibleTab (verified: 800x600@2 → 1600x1200), so the coordinate math is
            // identical — but it works on strict / "On click" pages with NO host grant (the debugger is exempt,
            // like exec/click) and is NOT subject to captureVisibleTab's ~2/sec quota. The debugger is attached
            // once per run (reused), so a multi-look run shows the infobar steadily rather than per-shot.
            let cdpErr = "";
            if (cfg.cdp && tabId != null) {
                const shot = await cdpScreenshot(tabId);
                if ("ok" in shot) { sendResponse({ data: shot.dataUrl }); return; }
                cdpErr = shot.error;   // attach conflict (real DevTools open) / no debugger permission → fall back below
            }
            // Fallback (CDP off, or its attach failed): captureVisibleTab. Chrome RATE-LIMITS it (~2/sec —
            // MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND); a burst of look()/locate() trips a TRANSIENT quota error
            // the model can't act on, so wait out the ~1s window and retry a few times before surfacing it.
            for (let attempt = 0; ; attempt++) {
                try { sendResponse({ data: await doCapture() }); return; }
                catch (err) {
                    const emsg = (err as Error)?.message || String(err);
                    if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/i.test(emsg) && attempt < CAPTURE_RETRIES) {
                        await new Promise(r => setTimeout(r, CAPTURE_RETRY_MS)); continue;
                    }
                    // captureVisibleTab needs activeTab OR <all_urls> specifically (Chromium's
                    // kActiveTabOrAllUrls) — a per-HOST grant like github.com does NOT satisfy it, and "On click"
                    // withholds <all_urls> while a navigation revokes activeTab. The clean fix is the debugger
                    // (exempt), so steer to CDP; a per-host grant would be a dead end.
                    if (/all_urls|activeTab|permission is required/i.test(emsg)) {
                        const cdpNote = cdpErr
                            ? ` The debugger route (CDP) is enabled but couldn't attach here (${cdpErr}) — close Chrome DevTools on this tab if it's open, then retry.`
                            : " Easiest fix: enable \"Debugger-based actions (CDP)\" in window.ml Settings → Advanced — then look/locate screenshot via the debugger (exempt from site access), exactly how exec works here.";
                        sendResponse({ error:
                            `Can't screenshot this page — captureVisibleTab needs "On all sites" access; a per-site grant like this host does NOT enable it.${cdpNote} ` +
                            "Alternatively set the extension's site access to \"On all sites\" (right-click the toolbar icon → \"This can read and change " +
                            "site data\" → \"On all sites\"). Then ask me to look again."
                        });
                        return;
                    }
                    sendResponse({ error: emsg }); return;
                }
            }
        })();
        return true;

    } else if (message.type === "SAVE_SESSION") {
        // Persist a { save:true } chat session so ml.resumeChat can rehydrate it
        // across reloads/tabs. Page-provided message history + createChat options
        // — no secrets (URL/key never live in a session). Main world can't touch
        // storage, hence this round-trip.
        // ONE writer (sw-sessions.ts): the same call the worker's own chats make, so the record on disk and the
        // saved session's history can never disagree about what this chat is.
        const { hash, session } = message.payload || {};
        saveChatSession(hash, session)
            .then(() => sendResponse({ data: true }))
            .catch(err => sendResponse({ error: err.message }));
        return true;

    } else if (message.type === "GET_SESSION") {
        const key = `ml_session_${(message.payload || {}).hash}`;
        chrome.storage.local.get(key)
            .then((d: any) => sendResponse({ data: d[key] || null }))
            .catch(err => sendResponse({ error: err.message }));
        return true;
    }
}

// Streaming uses a Port instead of the one-shot sendMessage/sendResponse, so
// tokens can arrive as many messages. The content script opens the port and
// posts { payload }; we stream { type: "chunk", delta } and finish with
// { type: "done", content, sources, model } or { type: "error", error }. A connected
// port also keeps the MV3 service worker alive for the request's duration.
chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== "LLM_STREAM") return;
    // The Port IS the cancellation channel: content.js disconnects it when the caller aborts
    // (ml.chat's signal) → abort the streaming fetch so a slow generation stops. `closed` guards
    // against posting to the dead port after a disconnect.
    const ctl = new AbortController();
    let closed = false;
    port.onDisconnect.addListener(() => { closed = true; ctl.abort(); });
    port.onMessage.addListener(async (message: any) => {
        // The same origin gate as a one-shot request: a page's stream is a model call like any other.
        const refusal = port.sender ? await pageRefusal("FETCH_LLM", port.sender) : null;
        if (refusal) { if (!closed) port.postMessage({ type: "error", error: refusal }); return; }
        const fromPage = !!port.sender?.tab && !isExtensionSender(port.sender);
        (fromPage || message.payload?.extend === "utility" ? forBackendFromPage(withoutWorkerSession(message.payload)) : Promise.resolve(port.sender?.tab ? withoutWorkerSession(message.payload) : message.payload))
            .then((payload) => streamLLM(payload, (delta) => { if (!closed) port.postMessage({ type: "chunk", delta }); }, ctl.signal))
            .then(({ content, sources, model, reasoning, usage }) => { if (!closed) port.postMessage({ type: "done", content, sources, model, reasoning, usage }); })
            .catch((err) => {
                const error = String(err?.message || err);
                // A content script's port answers a page; an extension page's is the person's (sw-scrub.ts).
                void (port.sender?.tab && !isExtensionSender(port.sender) ? forPage({ error }) : Promise.resolve({ error }))
                    .then((r) => { if (!closed) port.postMessage({ type: "error", error: r.error }); });
            });
    });
});

// The resource panel's live feed. ONE connection to the server's event stream per worker, fanned out to
// every open panel — see sw-events.ts, which also owns the reconnect and the backfill that makes an evicted
// worker cost latency rather than history.
chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== "ml-resource") return;
    subscribeResourceEvents(port);
});

// The chat page's local host: the cross-tab session index and each session's events (sw-sessions.ts).
chrome.runtime.onConnect.addListener(serveSessionsPort);

/** Abort a background-hosted run and close its open gates. Returns whether there was anything live to stop. */
function cancelBackgroundRun(runId: string): boolean {
    // A start still waiting on the restore, the config or the start card has no controller yet: abort that
    // registration too, or this Stop is dropped and the run starts anyway.
    const starting = abortStart(runId);
    const ctl = runControllers.get(runId);
    if (ctl) ctl.abort();
    // A start card for this run goes too: the person stopped the start, so nothing it asked for begins. Settled as
    // `gone`, not a denial (the stop is not a refusal of the site).
    cancelStarts(runId);
    let gates = 0;
    // If the run is BLOCKED on an OPEN approval gate, aborting the controller alone can't unblock it — the
    // gate promise only resolves via SET_APPROVAL. So resolve any pending gate for this run now with an
    // explicit CANCELLATION (`{ approved:false, cancelled:true }`), NOT a bare `false`: the loop then exits
    // as cancelled even when the controller is GONE (an evicted/re-adopted run, where `ctl` above is
    // undefined so the signal never aborts). A bare `false` there read as a DENY → the loop stepped on
    // forever ("auto-denied + can't Stop", the reported bug). A later SET_APPROVAL click finds no entry — a
    // harmless no-op.
    for (const [key, entry] of [...pendingApprovals]) {
        if (key.startsWith(`${runId}:`)) { pendingApprovals.delete(key); entry.resolve({ approved: false, cancelled: true }); gates++; }
    }
    return starting || !!ctl || gates > 0;
}

// A site's agent cancelled because the site lost the agent level while it ran (Q9) is stopped like the Stop button.
configureStartApproval({ cancelRun: (runId) => { cancelBackgroundRun(runId); } });

// The chat page's commands reach the runs through these; everything else they need is the browser's (sw-sessions.ts).
configureSessionCommands({
    // A steer from the chat page goes into the running loop's inbox, the same one a handle's say() reaches through
    // INJECT_MESSAGE, and is shown the way say() shows it: an `agent-say` bubble the loop marks seen when it drains.
    // Scrubbed where it becomes a turn (ruling 39); the bubble shows the words without the model's note.
    steer: async (hash, text, origin, asIs) => {
        const scrub = await forTurn({ asIs: asIsTokens(asIs) });
        const said = scrub.text(text), note = scrub.note(), kept = scrub.sentAsIs();
        return steerRun(hash, `${said}${note}`, origin, note || kept.length ? withAsIs({ typed: said, context: [] }, scrub) as import("./contract/contract-run").PromptDisplay : undefined);
    },
    startUserRun: (tabId, req, opts) => startUserRun(tabId, req, opts),
    userRunAction: (hash, action, body, fromTabId, origin) => userRunAction(hash, action, body, fromTabId, origin),
    adoptOnTab,
    cancelRun: cancelBackgroundRun,
    // Only a run whose loop THIS worker hosts: a live one (its controller) or a resumable one (its snapshot).
    setRunModel: (hash, model) => {
        const live = runControllers.has(hash);
        if (!live && !bgRuns.has(hash)) return null;
        switchRunModel(hash, model);
        return live ? "running" : "stored";
    },
    resolveApproval: (key, decision) => resolveApproval(key, decision.approved
        ? { approved: true, source: "user", ...(decision.persist ? { persist: true } : {}) }
        : { approved: false, source: "user", ...(decision.feedback ? { feedback: decision.feedback } : {}) }),
    forgetRun: (hash) => {
        if (runControllers.has(hash)) return;   // never a live run: the command refuses those first
        bgRuns.delete(hash); hydratedRuns.delete(hash); releaseSessionTokens(hash);
        deleteRun(hash); forgetRunModel(hash); forgetRunPolicies(hash); void forgetPageBuilt(hash);
    },
});

chrome.runtime.onConnect.addListener(serveDevtoolsPort);
chrome.runtime.onConnect.addListener(servePanelPort);

// The Spotlight command bar keyboard shortcut (manifest `commands`, default Alt+Space, user-rebindable
// at chrome://extensions/shortcuts). Tell the active tab's shell to open the HUD composer; the shell
// no-ops unless the HUD is the active surface. `chrome.commands` may be absent in a test harness.
// On a hidden page the composer is the side panel's (SITE_PRESENCE.md step 4): `startGesture` opens it inside this
// gesture, and the browser's answer says which page this is.
chrome.commands?.onCommand.addListener((command, tab) => {
    if (command !== "open-composer" || tab?.id == null) return;
    const tabId = tab.id;
    startGesture(tabId, async () => ({ __mlSidebarComposer: "open" }),
        () => { chrome.tabs.sendMessage(tabId, { type: "ML_OPEN_COMPOSER" }).catch(() => { /* no content script on this tab */ }); });
});

/**
 * The element the person right-clicked, read by the tab's shell, which answers the worker only and mounts nothing.
 * @param tabId the tab
 * @returns the element's context, or null when there is none
 */
function rightClickedContext(tabId: number): Promise<unknown> {
    return Promise.resolve(chrome.tabs.sendMessage(tabId, { type: "ML_ELEMENT_CONTEXT" }, { frameId: 0 }))
        .then((r: { ctx?: unknown } | undefined) => r?.ctx ?? null, () => null);
}

// Right-click "Ask window.ml about this" — the content-script shell resolves the clicked element's
// semantic container + clean context and opens the Commander pre-loaded with it (see shell.ts). Created on
// install (persists); re-created defensively in case the item was cleared. contextMenus may be absent in tests.
// A redirect hop's target, read for the worker's judged fetches (sw-redirects.ts); registered at the top level, so a
// fetch in a worker that just woke still sees its hop.
watchRedirects();
// The `/files` reader's hiding rules: a policy change makes the offscreen reader ask for its lists again, then hints each listed session whose rules changed (sw-files-hide.ts).
signalFilesHideChanges((hash) => { sessionServer.filesChanged(hash); });

chrome.runtime.onInstalled?.addListener((details) => {
    // A deliberate reload or an update (NOT an idle SW respawn — that never fires onInstalled): invalidate any
    // in-flight background run. Its snapshot may be from OLD code, and this is often how you kill a runaway —
    // it must never silently resume across the reload. hydrate() may have loaded old snapshots into memory a
    // moment ago on this same spawn; purge those too.
    if (details?.reason === "install" || details?.reason === "update") void purgeAllBgRuns();
    try {
        chrome.contextMenus?.removeAll?.(() => {
            // Fresh run.
            chrome.contextMenus?.create({ id: "ml-ask-about-this", title: "Ask window.ml about this…", contexts: ["all"] });
            // Append to the run already open in the HUD (steer if running, follow-up if idle). Falls back to a
            // fresh composer page-side when nothing's open, so it's never a dead entry.
            chrome.contextMenus?.create({ id: "ml-add-to-run", title: "Add this to the current window.ml run…", contexts: ["all"] });
        });
    } catch { /* not available */ }
});
chrome.contextMenus?.onClicked.addListener((info, tab) => {
    if (tab?.id == null) return;
    const tabId = tab.id;
    // As the shortcut: the panel's composer on a hidden page, opened inside this gesture, with the element the shell read.
    if (info.menuItemId === "ml-ask-about-this")
        startGesture(tabId, async () => ({ __mlSidebarComposer: "open", __mlComposerElement: await rightClickedContext(tabId) }),
            () => { chrome.tabs.sendMessage(tabId, { type: "ML_ASK_ABOUT_THIS" }).catch(() => { /* no content script on this tab */ }); });
    else if (info.menuItemId === "ml-add-to-run")
        startGesture(tabId, async () => ({ __mlAddToCurrentRun: { ctx: await rightClickedContext(tabId) } }),
            () => { chrome.tabs.sendMessage(tabId, { type: "ML_ADD_TO_CURRENT_RUN" }).catch(() => { /* no content script on this tab */ }); });
});
