// The background's session index, as the chat page's local host sees it: one `SessionIndex` for this worker's life,
// served over the `ml-sessions` port to extension pages (session-server.ts). background.ts feeds it from the same
// places that feed the DevTools panel, so the index holds what a panel would show for every tab at once
// (docs/dev/chat-page.md §The local index).
import { addFilesRule, removeFilesRule } from "./sw-files-hide";
import { listSessionFiles } from "./sw-files-list";
import { restoreChatRecord } from "../session/chat-record";
import { forgetRunPolicies, runPolicies, archivedPolicyLoss } from "./sw-policies";
import { hintSession, type SentFile } from "../contract/contract-run";
import { FilesRefused, isPdfFile, pdfToPageRun, textFiles } from "../attached-files";
import { type MlDebugEvent } from "../contract/contract-debug";
import { createCommandHandler, THIS_BROWSER, type CommandDeps, type PageOutcome } from "../session/session-commands";
import { cancelBackgroundChat, configureBackgroundChats, forgetBackgroundChat, isBackgroundChat, releaseEvictedChatFiles, sendBackgroundChat, setBackgroundChatModel, startBackgroundChat } from "./sw-chat";
import { readStoredText, releaseSessionValues, storeHeld } from "./sw-values";
import { type StoredSession } from "../contract/contract-messages";
import { SESSION_CONTRACT_VERSION, type Command, type CommandFrom, type CommandResult, type CommandType, type ArchiveCapability, type BlankStartCapability, type RuntimeInfo, type SessionSummary, type TabGroupInfo, type TabInfo } from "../session/session-host";
import { FaviconCache, stripOrder } from "./tab-favicons";
import { tabReadyFailure } from "./tab-ready";
import { browserInfo, withinMs } from "../util";
import { SessionIndex, type IngestSource } from "../session/session-index";
import { SESSIONS_PORT, SessionServer } from "../session/session-server";
import { NS_DROPPED_NAMES_MAX, STORE_MAX_SESSIONS, SessionStore, indexedDbBackend, type SessionHistory, type WriteFailure } from "../session/session-store";
import { AGENT_START_PAGE, DEFAULT_CONFIG, modelFilterAllows } from "../contract/contract-config";
import type { NeutralMessage } from "../contract/contract-chat";
import { cleanTitle, titleMessages } from "../session/session-title";
import { defineState } from "../state-registry";
import { bindTaskRows, refreshTaskRow, syncTaskRows } from "./sw-task-rows";
import { bgRuns, hydrationDone, isWorkerRun, runHasNoTab, runInboxes, keptOnRebuild, makeWorkerRun, pageValueSession, runControllers, runRebuilds, startingControllers, trackRun, untrackRun, workerRunsStarting } from "./sw-runs";
import { detachRun, moveRun, setOnDetached } from "./move-run";
import { NO_RECEIVER, restoreContentScripts } from "./sw-page-restore";
import { isExtensionSender } from "./sw-site-access";
import { fileChunks } from "./sw-file-chunks";
import { fetchLLM, streamLLM, streamAgentTurn, getConfig, listAvailableModels, modelCapabilities, modelCapabilitiesBatch, residentContextLength } from "./sw-llm";
import { forModel, forModelMessages, forTurn, redactedNote, forRow, forRowText, forStored } from "./sw-scrub";
import { workerMl } from "./worker-ml";
import { ocrRequest } from "../ml/ml-vision";
import { planImages } from "../image-gate";
import { ensureOffscreen, forgetOffscreen, isOffscreenSender } from "./sw-offscreen";
import { forgetAgentFiles } from "./sw-agent-files";
import { readPdfOffscreen } from "./sw-attach";
import type { PdfMessage } from "../pdf/pdf-wire";
import { pythonBundlePresent, deletePythonRun, pythonNamespace, setPythonLossSource } from "./sw-python";
import { resumePython } from "../python/ns-reset";
import { resumedNoTabNote, isNoTab, NO_TAB, offNoTab } from "./no-tab";
import { cancelRelease, releaseRun } from "./sw-release";
import { endTasks } from "./sw-tasks";
import { recordHousekeeping, senderOrigin } from "./sw-housekeeping";
import { archiveCall, lastFolderReport, onFolderChange, scheduleFolderSync, syncFolder } from "./sw-archive";
import { archiveCompactionJob, archiveImageCompactor, compactionJob, compactionPaused, imageCompactor } from "./sw-image-compact";
import { defineJob } from "../job-registry";
import { attentionCodes, recomputeAttention, refreshBackendAttention, watchAttention } from "./sw-attention";
import { appendSnapshot, measureEvents, summarizeStore, type StorageReport, type StorageSnapshot, type StoreBytes } from "../session/session-storage-stats";
import { captureOwnTab, NOT_SHOWING } from "./sw-capture";
import { shellCapabilities, refreshShell, onShellStatus, hostMissing, hostIsOutdated, SHELL_KEYS } from "./sw-shell";
import { folderRecordFits, type SessionFolder } from "../shell/session-folder";
import { keptEvent } from "./sw-asks";
import { onRegistryChanged } from "./sw-secret-registry";
import { placementRefusal } from "./sw-privacy";
import { PlacementRefused } from "../privacy-placement";

/**
 * Ask a tab's page something, PUTTING THE CONTENT SCRIPT BACK if it is not there.
 *
 * A content script lives as long as the extension that injected it. Reload or update the extension and every tab
 * already open keeps its page and loses its listener, so the next `chrome.tabs.sendMessage` rejects with Chrome's
 * "Could not establish connection. Receiving end does not exist." Nothing was wrong with the tab, the message or the
 * run: the extension moved underneath them.
 *
 * That rejection used to escape `agent.start` and reach the person as Chrome's string, which names no cause and no
 * remedy — and it skipped the sentence already written for this a few lines down in `session-commands.ts`, because
 * a THROW never reaches the branch that reads the outcome. So this swallows nothing and invents nothing: it puts the
 * scripts back, asks once more, and on any further failure answers `undefined`, which every caller already turns
 * into "the page did not answer; it may still be loading, or the extension cannot run there".
 *
 * The re-injection itself is `restoreContentScripts` (sw-page-restore.ts), shared with the worker's run start.
 */
async function askPage(tabId: number, message: object): Promise<unknown> {
    try {
        return await chrome.tabs.sendMessage(tabId, message);
    } catch (err) {
        if (!NO_RECEIVER.test(String((err as Error)?.message || err))) throw err;
    }
    try {
        if (!await restoreContentScripts(tabId)) return undefined;
        return await chrome.tabs.sendMessage(tabId, message);
    } catch {
        // The extension may not script this tab at all (a restricted page, or site access withheld), or the page went
        // while we were asking. Either way there is no answer, and the caller has the sentence for that.
        return undefined;
    }
}


/**
 * What this browser is called before it has a key to derive an id from (docs/spec/SESSION_CONTRACT.md), and the
 * ALIAS it answers to afterwards.
 *
 * It stops being this browser's id the moment the browser is paired: over a hub the same browser is its principal,
 * a SHA-256 of its identity key, and a client that saw `"local"` from one host and a hash from the other would list
 * one browser twice — dedupe is by id, so two ids never collide and no priority rule ever fires.
 *
 * So the id is READ, never assumed (`localRuntimeId`), and this constant remains something the runtime answers to.
 * A page open across a pairing, a bookmarked `#s=local:<hash>`, and a session key kept on disk all keep working;
 * without the alias they would each become a session on a runtime that no longer exists.
 */
export const LOCAL_RUNTIME = "local";

/**
 * This browser's runtime id: its principal once it is paired, and {@link LOCAL_RUNTIME} until then.
 *
 * A function rather than a constant so that nothing in the codebase can hold the assumption that this browser is
 * called `"local"` — the assumption is invisible once it is spread, and the hub connector is where it would bite.
 */
export function localRuntimeId(): string {
    return LOCAL_RUNTIME;
}

/** Is `id` this browser, by either name? `"local"` stays an alias for whatever this browser's id currently is. */
export function isLocalRuntime(id: unknown): boolean {
    return id === localRuntimeId() || id === LOCAL_RUNTIME;
}

/** A new value per worker life, so a stream position from an evicted worker never resumes. */
const spawn = (() => {
    try { const b = new Uint8Array(4); crypto.getRandomValues(b); return [...b].map((x) => x.toString(16).padStart(2, "0")).join(""); }
    catch { return Math.random().toString(16).slice(2, 10); }
})();

/** Whether a utility model is set (see the storage listener below). */
let utilityModelSet = false;
/** Whether this build can run Python (`pythonBundlePresent`): false until the bundle has been looked at, so a client
 *  never offers a bench on a guess. */
let pythonBundled = false;
/** whether `pythonBundled` has been measured yet (an unmeasured build is never reported as missing its wheels) */
let pythonMeasured = false;
/** The page a blank agent target opens when the command names none (see the storage listener below). */
let agentStartPage = "";
/** `capabilities.releaseGraceMin`: the person's `closedRunGraceMin`, held to 0 to 1440 like the release itself does (sw-release.ts), else the default. */
let releaseGraceMin: number = DEFAULT_CONFIG.closedRunGraceMin;   // state: cache — the person's closedRunGraceMin, re-read on its change
function graceFrom(v: unknown): number {
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, 1440) : DEFAULT_CONFIG.closedRunGraceMin;
}

/** How long a freshly opened tab gets to load the extension into itself before a run on it is given up on. */
const TAB_READY_MS = 15_000, TAB_POLL_MS = 250;

/** The local runtime as the chat page sees it. Capabilities are added as each command lands. */
function localRuntime(): RuntimeInfo {
    return {
        id: localRuntimeId(), name: "This browser", kind: "browser", online: true, contractVersion: SESSION_CONTRACT_VERSION,
        // `resourcePanel` and `pythonBench` are not commands: they say the box behind this runtime can be drawn and
        // its sandbox can be driven, which a client offers only where it ALSO holds an implementation (the chat
        // page's `ChatExtras`). A phone reaching this same runtime over the hub reports the capability and draws
        // nothing, because it has nothing to draw with. `resourcePanel` is true by construction (a browser with a
        // backend behind it); `pythonBench` is MEASURED, because a checkout without the wheels builds a bundle whose
        // bench would fail at run time. `localSettings`: this browser's pages may edit its settings, which only the
        // extension's own pages can (a phone over the hub reports the capability and holds nothing to edit with).
        capabilities: { chat: true, agent: true, tabs: true, highlight: true, screenshots: true, sideCalls: utilityModelSet, persistence: !!sessionStore, resourcePanel: true, pythonBench: pythonBundled, localSettings: true, switchModel: true, detached: true, detachedResume: true, detachTab: true, releaseGraceMin, attachFiles: true, attachPdf: true, listFiles: true, ...archiveCapability(), ...blankStartCapability(), ...shellCapabilities(), ...(attentionCodes().length ? { attention: attentionCodes() } : {}) },
        // This browser's own pages hold every scope.
        grants: [{ scope: "view" }, { scope: "drive" }, { scope: "approve" }, { scope: "screen" }],
    };
}

/** What this runtime is and can do, as it describes itself here: before `remoteDescription` rewrites it for the hub. */
export function localDescription(): Pick<RuntimeInfo, "kind" | "capabilities"> {
    const { kind, capabilities } = localRuntime();
    return { kind, capabilities };
}

/** Where a blank run goes, and whether this browser may open it — the PRECISE answer the coarse `site-access`
 *  attention code cannot give, since that one asks only whether `<all_urls>` is held. Read from a cache the
 *  permission listeners refresh, because assembling a runtime's description must not await anything. */
function blankStartCapability(): { blankStart?: BlankStartCapability } {
    const url = (agentStartPage || "").trim() || AGENT_START_PAGE;
    if (!/^https?:\/\//i.test(url)) return {};
    return { blankStart: {
        url, granted: blankStartGranted,
        ...(blankStartGranted || !blankStartOrigins.length ? {} : { origins: blankStartOrigins }),
        ...(browserName ? { browser: browserName } : {}),
        ...(chrome.runtime?.id ? { extensionId: chrome.runtime.id } : {}),
    } };
}

/** What this browser calls itself, for a client wording the fix for THIS machine while reading it on another. */
const browserName = browserInfo().name;

/** Where this browser COULD start a blank run today, when it may not start one at the configured page: the origins
 *  it already holds. Empty while everything is granted (there is nothing to propose) and while nothing is. */
let blankStartOrigins: string[] = [];

/** How many already-granted sites are worth proposing. A list this long is a picker; longer is an inventory. */
const PROPOSE_MAX = 20;

/** Host access for the blank-start page's origin, as last read. Starts true so nothing is accused before the first
 *  answer: a warning that turns out to be wrong costs more than one that arrives a moment late. */
let blankStartGranted = true;

/** Re-read it and announce the runtime again when the answer moved. Called at start, on a permission change, and
 *  when the start page setting is edited — a new URL is a new origin, and the old answer does not carry over. */
export async function refreshBlankStart(): Promise<void> {
    const url = (agentStartPage || "").trim() || AGENT_START_PAGE;
    let next = true;
    try {
        const origin = new URL(url).origin + "/*";
        next = typeof chrome.permissions?.contains === "function"
            ? await chrome.permissions.contains({ origins: [origin] }).catch(() => true)
            : true;
    } catch { next = true; }   // not a URL we can ask about: do not accuse it
    // Blocked: what CAN this browser open? On a remote runtime that is the only route out, since no client can
    // grant a permission on another machine. Read only while blocked, so a working runtime ships no site list.
    let origins: string[] = [];
    if (!next) {
        const all = await chrome.permissions?.getAll?.().catch(() => null);
        origins = (all?.origins ?? [])
            .filter((o) => /^https?:\/\//i.test(o) && o !== "<all_urls>")
            .slice(0, PROPOSE_MAX);
    }
    if (next === blankStartGranted && origins.join() === blankStartOrigins.join()) return;
    blankStartGranted = next;
    blankStartOrigins = origins;
    sessionServer.runtimeChanged();
}

/** The archive's entry in the capabilities: absent while it is off, and "none" until its folder was first read. */
function archiveCapability(): { archive?: ArchiveCapability } {
    if (!archiveOn || !sessionStore) return {};
    const f = lastFolderReport();
    return { archive: { folder: f?.state ?? "none", ...(f?.pending ? { pending: f.pending } : {}), ...(f?.lastSync ? { lastSync: f.lastSync } : {}) } };
}

/** The archive was switched on, or the worker started with it on: read the folder's state, which announces itself
 *  through `onFolderChange`. Switched off, the capability goes now. */
function archiveToggled(): void {
    sessionServer.runtimeChanged();
    recomputeAttention();
    if (archiveOn) void archiveCall("folder").catch(() => { /* no OPFS: the capability stays "none" */ });
    if (archiveOn) archiveCompaction.kick();
}

/** What only background.ts can do, because it owns the runs: set once at startup by `configureSessionCommands`. */
export type RunDeps = Pick<CommandDeps, "steer" | "cancelRun" | "resolveApproval" | "setRunModel"> & {
    /** drop a finished run's resumable snapshot and pointer store */
    forgetRun(hash: string): void;
    /** start a run the user asked for, assembled in the worker (sw-run-start.ts) */
    startUserRun(tabId: number, req: import("../agent/run-assembly").UserRunRequest, opts?: { sender?: Omit<import("../contract/contract-run").PromptOrigin, "surface"> }): Promise<{ hash: string }>;
    /** a message or Continue for a run the worker built; null when the run is not the worker's (sw-run-start.ts) */
    userRunAction(hash: string, action: "send" | "continue", body: Record<string, unknown>, fromTabId?: number, origin?: import("../contract/contract-run").PromptOrigin): Promise<PageOutcome | null>;
    /** register a run's builtin toolset in a tab's page and hear its context (the ADOPT_RUN_NOW push) */
    adoptOnTab(tabId: number, runId: string, rebuild: import("../contract").RebuildConfig): Promise<{ pageInfo?: string; error?: string; unanswered?: true }>;
};

let handler: ((command: Command, from?: CommandFrom) => Promise<CommandResult<CommandType>>) | null = null;

/**
 * Run one contract command through the same handler the extension's pages use: the hub connection's way in.
 * @param command the command, opened and checked
 * @param from who sent it, as the transport verified
 */
export function runSessionCommand(command: Command, from: CommandFrom): Promise<CommandResult<CommandType>> {
    return runCommand(command, from);
}

async function runCommand(command: Command, from: CommandFrom = THIS_BROWSER): Promise<CommandResult<CommandType>> {
    if (!handler) return { ok: false, error: { code: "unavailable", message: "the extension's worker is still starting" } };
    return handler(command, from);
}

const tabInfo = (t: chrome.tabs.Tab): TabInfo | null =>
    t.id == null ? null : {
        tabId: t.id, url: t.url || "", title: t.title || "", active: !!t.active,
        ...(t.windowId != null ? { windowId: t.windowId } : {}),
        ...(typeof t.index === "number" ? { index: t.index } : {}),
        // -1 is Chrome's "in no group".
        ...(typeof t.groupId === "number" && t.groupId >= 0 ? { groupId: t.groupId } : {}),
        // Absent is unknown, never 0.
        ...(typeof t.lastAccessed === "number" && t.lastAccessed > 0 ? { lastAccessed: t.lastAccessed } : {}),
    };

/** The tab picker's icons, fetched here and handed over as data URLs (tab-favicons.ts). */
const favicons = new FaviconCache();

/**
 * http(s) tabs in strip order, the focused window first, with their icons, and how many were WITHHELD: with site access
 * limited ("On click", or some sites), a tab on any other site reaches the extension with no `url` and no `title`, so it
 * cannot be listed. Counted only while `<all_urls>` is not granted; with it, the tabs still without an address are the
 * browser's own pages, which are left out on purpose and are nothing to warn about.
 */
async function listTabsForPicker(): Promise<{ tabs: TabInfo[]; withheld: number }> {
    const all = await chrome.tabs.query({});
    const raw = all.filter((t) => /^https?:/.test(t.url || ""));
    const allSites = await chrome.permissions.contains({ origins: ["<all_urls>"] }).catch(() => true);
    const withheld = allSites ? 0 : all.filter((t) => !t.url && !t.pendingUrl && !t.incognito).length;
    const focused = await chrome.windows.getLastFocused().then((w) => w.id, () => undefined);
    const ordered = stripOrder(raw, focused);
    const icons = await favicons.many(ordered.map((t) => t.favIconUrl));
    const tabs = ordered.map((t, i) => {
        const info = tabInfo(t);
        return info && icons[i] ? { ...info, favicon: icons[i]! } : info;
    }).filter((t): t is TabInfo => !!t);
    return { tabs, withheld };
}

/**
 * Tab groups with their names and colours. Needs `tabGroups`, an OPTIONAL permission (it carries an install warning,
 * so it is asked for from Settings, never at install): without it the API is absent and this is empty, and a picker
 * still indents grouped tabs by `groupId`.
 */
async function listTabGroups(): Promise<TabGroupInfo[]> {
    const api = (chrome as unknown as { tabGroups?: { query(q: object): Promise<{ id: number; title?: string; color?: string; collapsed?: boolean }[]> } }).tabGroups;
    if (!api) return [];
    return (await api.query({})).map((g) => ({ id: g.id, ...(g.title ? { title: g.title } : {}), ...(g.color ? { color: g.color } : {}), ...(g.collapsed ? { collapsed: true } : {}) }));
}

const CAPTURE_RETRIES = 5, CAPTURE_RETRY_MS = 550;   // captureVisibleTab allows about two calls a second

/** Wire the command handler to the browser and to background.ts's runs. */
export function configureSessionCommands(run: RunDeps): void {
    // A worker-hosted chat has no tab, so its transcript reaches the index from here and nowhere else (sw-chat.ts
    // says why that is not the double-feed AGENTS.md warns about).
    configureBackgroundChats({
        emit: (event) => ingestSessionEvent(event, { trusted: true }),
        call: async (req, signal) => await fetchLLM(req, signal) as import("../contract").LlmResult,
        // Streamed, so a chat started from the chat page shows its answer as it is written, as an agent run does.
        stream: async (req, onDelta, signal) => await streamLLM(req, (content) => onDelta({ content }), signal, (reasoning) => onDelta({ reasoning })),
        load: async (hash) => {
            const key = `ml_session_${hash}`;
            try { return ((await chrome.storage.local.get(key)) as Record<string, never>)[key] ?? null; } catch { return null; }
        },
        save: saveChatSession,
        now: () => Date.now(),
        // A chat's PDFs are held for its session as an agent run's attached files are (FILE_ATTACHMENTS.md, "Reading
        // the pages held back"), and released with it.
        hold: (blob, format, source, session) => storeHeld(blob, format, source, session),
        release: (session) => releaseSessionValues(session),
        // The question an agent run asks (run-assembly.ts): the chat's model, then the reader the person set.
        images: async (model, forced) => {
            const ml = workerMl("");
            const target = model || (await getConfig()).model || null;
            const ocr = (await getConfig()).ocrModel || null;
            const reader = ocr && ocr !== target && (await ml._modelVision(ocr)) !== "no" ? ocr : null;
            return planImages(forced ? "unknown" : await ml._modelVision(target), reader, forced);
        },
        // The offscreen document's PDF reader (docs/dev/pdf.md): only the service worker may ask it.
        pdf: {
            read: readPdfOffscreen,
            render: async (b64, n, scale) => { await ensureOffscreen(); return await chrome.runtime.sendMessage({ type: "PDF_RENDER", b64, n, scale } satisfies PdfMessage); },
        },
        // A worker chat sends no num_ctx, so a loaded model answers with the context it is loaded with.
        contextTokens: async (model) => {
            const config = await getConfig();
            const target = model || config.model;
            return target ? await residentContextLength(config, target) : null;
        },
        read: async (image, reader, signal) => {
            const r = await fetchLLM(ocrRequest(image, { model: reader }), signal);
            return String((r as { content?: string | null }).content || "").trim();
        },
        scrub: (asIs) => forTurn(asIs ? { asIs } : {}),
        // `read_pages` (FILE_ATTACHMENTS.md, "Reading the pages held back"): offered only to a model whose capabilities
        // say it takes tools, its held rows read for the chat's own session, its results scrubbed as an agent run's are.
        takesTools: async (model) => {
            const config = await getConfig();
            const target = model || config.model;
            const caps = target ? await modelCapabilities(config, target) : null;
            return Array.isArray(caps) && caps.includes("tools");
        },
        callTools: async (req, onLive, signal) => await streamAgentTurn(
            { messages: req.messages, ...(req.tools ? { tools: req.tools } : {}), model: req.model, think: req.think, hint: req.hint },
            (acc) => onLive({ content: acc.content, reasoning: acc.reasoning }), signal),
        readHeld: (key, session) => readStoredText(key, session),
        scrubResult: async (text) => { const r = await forModel(text); return r.text + redactedNote(r.counts); },
    });
    handler = createCommandHandler({
        runtime: localRuntimeId(),
        // A PDF a hub client sent ahead in chunks (sw-file-chunks.ts), put back in the message that names it.
        heldFile: (sha256) => fileChunks.get(sha256),
        ownsRuntime: isLocalRuntime,
        // ONE description, shared with the runtime list, so a client that asks cannot be told something the list
        // does not already say.
        describe: () => { const { kind, contractVersion, capabilities } = localRuntime(); return { kind, contractVersion, capabilities }; },
        index: sessionServer.index,
        shownRow: forRow,
        removeFromIndex: (id) => { sessionServer.remove(id); },
        listTabs: listTabsForPicker,
        listTabGroups,
        listArchived: async (o) => {
            if (!archiveOn) return [];
            const rows = await archiveCall<{ summary: SessionSummary; snippet?: string }[]>("list", o);
            return rows.map((r) => ({ summary: r.summary, ...(r.snippet ? { snippet: r.snippet } : {}) }));
        },
        unarchive: unarchiveSession,
        getTab: async (tabId) => { try { return tabInfo(await chrome.tabs.get(tabId)); } catch { return null; } },
        focusTab: async (tabId, windowId) => {
            try {
                await chrome.tabs.update(tabId, { active: true });
                // The tab being active in a window nobody is looking at is not what was asked: bring the window too.
                if (windowId != null) await chrome.windows.update(windowId, { focused: true });
                return true;
            } catch { return false; }   // closed between the check and the focus
        },
        workerTab: (hash) => (isWorkerRun(hash) ? runInboxes.get(hash)?.tabId ?? bgRuns.get(hash)?.tabId : undefined),
        toPage: async (tabId, action, body, origin) => {
            // A run the worker built is driven from the worker: the page never carries the person's message.
            if (action === "send" || action === "continue") {
                const mine = await run.userRunAction(String((body as { hash?: unknown }).hash ?? ""), action, body as Record<string, unknown>, tabId, origin);
                if (mine) return mine;
            }
            // Privacy mode (gate 9): a page-hosted loop on a covered tab is not handed a message, from any surface (the
            // chat page, the phone, the hub): it would set the loop reading the page again. The person is told why.
            // A cancel still goes: stopping the loop is the safe direction.
            const covered = action === "cancel" ? null : await placementRefusal(tabId);
            if (covered) throw new PlacementRefused(covered);
            // A page frames text files only: a PDF's bytes never go to one, and a message carrying one is refused, not
            // sent without it.
            const sent = (body as { files?: SentFile[] }).files;
            const pdf = (sent ?? []).find(isPdfFile);
            if (pdf) throw new FilesRefused(pdfToPageRun(pdf.name));
            const files = textFiles(sent);
            const reqId = Math.random().toString(36).slice(2, 12);
            // A page frames its own run's turn, as the site's: the person's exemption tokens are never handed to it.
            const { asIs: _asIs, ...toSend } = body as Record<string, unknown>;
            const reply = await askPage(tabId, { type: "ML_SESSION_TO_PAGE", action, ...toSend, ...(files ? { files } : { files: undefined }), reqId }) as { outcome?: PageOutcome } | undefined;
            return reply?.outcome ?? "no-answer";
        },
        highlight: (tabId, ref) => { chrome.tabs.sendMessage(tabId, { type: "ML_HL_REMOTE", ref, anyMode: true }).catch(() => { /* tab gone */ }); },
        steer: run.steer,
        setRunModel: run.setRunModel,
        cancelRun: run.cancelRun,
        resolveApproval: run.resolveApproval,
        releaseRun: (hash) => releaseRun(hash, "person"),
        forgetStored: async (hash) => {
            run.forgetRun(hash);
            forgetBackgroundChat(hash);
            await sessionStore?.forget([hash]);
            await forgetAgentFiles(hash);   // the files its runs wrote (sw-agent-files.ts)
            // A session is in the live store OR the archive; deleting it means from both. Only when the archive is on:
            // otherwise nothing was ever moved there, and asking would start SQLite for every delete.
            if (archiveOn) {
                const removed = await archiveCall<boolean>("remove", { hash }).catch(() => false);
                if (removed) scheduleFolderSync();   // its month's folder file is rewritten without it
            }
            try { await chrome.storage.local.remove(`ml_session_${hash}`); } catch { /* storage unavailable */ }
        },
        keepSession,
        pinSession,
        addFilesRule,
        removeFilesRule,
        listFiles: listSessionFiles,
        renameSession,
        ...(sessionStore ? { storageReport } : {}),
        listModels: async () => {
            const [{ ids, ollamaModels }, cfg] = await Promise.all([listAvailableModels(), getConfig()]);
            const allowed = ids.filter((m) => modelFilterAllows(m, cfg.modelFilter));
            // Ollama's own list says which are local; without it (a backend that is not Ollama-backed) nothing is said.
            const local = ollamaModels ? new Set(ollamaModels) : null;
            // Kinds cost an /api/show per model, cached for the worker's life: what lets a picker leave out an
            // embedding model someone could not chat with.
            const { caps } = await modelCapabilitiesBatch(cfg, allowed).catch(() => ({ caps: {} as Record<string, string[] | null> }));
            const models = allowed.map((id) => ({
                id, ...(caps[id] ? { kinds: caps[id]! } : {}), ...(id === cfg.model ? { default: true as const } : {}),
                ...(local ? { where: local.has(id) ? "local" as const : "cloud" as const } : {}),
            }));
            // That a filter is on, and how much it hid: never the filter itself (modelFilter stays unreadable).
            return cfg.modelFilter.trim() ? { models, filtered: { hidden: ids.length - allowed.length } } : models;
        },
        startChat: (opts) => startBackgroundChat(opts),
        // Assembled in the worker, never by the page it acts on (docs/spec/SITE_ACCESS.md, slice 0).
        startAgent: async (tabId, opts, origin) => {
            try {
                const { hash } = await run.startUserRun(tabId, { ...opts, surface: "chat" }, origin ? { sender: origin } : {});
                return { outcome: "started", hash };
            } catch (e) { return { outcome: "none", error: (e as Error)?.message || String(e) }; }
        },
        // A run with no tab is a run on the no-tab sentinel (no-tab.ts): `startUserRun` opens and adopts nothing for it.
        startDetached: async (opts, origin) => {
            try {
                const { hash } = await run.startUserRun(NO_TAB, { ...opts, surface: "chat" }, origin ? { sender: origin } : {});
                return { outcome: "started", hash };
            } catch (e) { return { outcome: "none", error: (e as Error)?.message || String(e) }; }
        },
        history: async (hash) => (sessionStore ? await sessionStore.history(hash) : null),
        ...(sessionStore ? { storedEvents: readKept } : {}),
        adoptSession: async (tabId, hash, history) => {
            if (history.kind !== "agent" || !history.payload) return "none";
            // A run this worker holds on ANOTHER tab is MOVED there (MOVE_RUN.md), with the same checks and record as the HUD's
            // move, never hosted a second time: its memory is fresher than the saved history, so that is not read back.
            // On its own tab it is resumed as before.
            const held = bgRuns.get(hash);
            // A turn running is not resumed: it is moved, from a surface that says it waits for the step (`moveRun`).
            if (runControllers.has(hash) || runInboxes.has(hash)) return "busy";
            if (held && held.tabId !== tabId) {
                const rebuild = held.p.rebuild;
                if (!rebuild) return "none";
                trackRun(tabId, hash, rebuild);
                const reply = await run.adoptOnTab(tabId, hash, rebuild);
                if (reply.error) { untrackRun(tabId, hash); return "unanswered" in reply && reply.unanswered ? "no-answer" : "none"; }
                const moved = await moveRun(hash, tabId);
                if ("refused" in moved) { untrackRun(tabId, hash); return "none"; }
                void refreshTaskRow(hash);
                // The budget a resume names rides on the payload, as for a saved session below.
                if (history.payload.maxSteps !== held.p.maxSteps) held.p = { ...held.p, maxSteps: history.payload.maxSteps };
                return "adopted";
            }
            // Put the run back where a resume looks for it. `RESUME_RUN` reads `bgRuns` and nothing else, and it is
            // worker MEMORY: a run that settled yesterday is not in it, which is the whole reason a saved session
            // keeps its own copy. Hydrating here means the resume path itself needs no second source.
            // From here on the WORKER drives it: its next turn is started from here, never by the page it sits on.
            // On a tab now: a later resume with no tab tells the model again (`offNoTab`).
            bgRuns.set(hash, { p: offNoTab(history.payload), tabId, messages: history.messages, ...(history.sub ? { sub: history.sub } : {}), ...keptOnRebuild(hash) });
            makeWorkerRun(hash);
            const rebuild = bgRuns.get(hash)!.p.rebuild;
            trackRun(tabId, hash, rebuild);
            const reply = rebuild ? await run.adoptOnTab(tabId, hash, rebuild) : { error: "no toolset to rebuild" };
            const outcome: PageOutcome | "adopted" = !reply.error ? "adopted" : "unanswered" in reply && reply.unanswered ? "no-answer" : "none";
            // On a tab again: a release deadline set when its tab closed is void.
            if (!reply.error) void cancelRelease(hash);
            // A page that did not take it must not leave a run hydrated against a tab that is not holding it: the
            // next thing to read `bgRuns` would believe that tab owns this session.
            if (outcome !== "adopted") { bgRuns.delete(hash); untrackRun(tabId, hash); }
            else void refreshTaskRow(hash);
            return outcome;
        },
        // NO TAB (TABLESS_RUN.md, "Resuming with no page"): held as a closed tab leaves a run, filed under the sentinel, its
        // next message a turn with no page. Nothing is opened or adopted. Its next turn is told the tab is not open and,
        // when the offscreen side holds no namespace for it, that its Python names are gone (`resumedNoTabNote`).
        resumeDetached: async (hash, history, fromUrl, python) => {
            if (history.kind !== "agent" || !history.payload) return "none";
            // A run this worker still holds: with no tab it is already where this would put it; on a tab it stays there.
            const held = bgRuns.get(hash);
            if (held || runControllers.has(hash) || runInboxes.has(hash)) return held && !isNoTab(held.tabId) ? "on-tab" : "held";
            const p = history.payload;
            bgRuns.set(hash, { p, tabId: NO_TAB, messages: history.messages, ...(history.sub ? { sub: history.sub } : {}), ...keptOnRebuild(hash) });
            makeWorkerRun(hash);
            const offers = (name: string): boolean => (p.tools ?? []).some((t) => t.name === name);
            // The divider's answer, asked once by the command (`pythonState`); asked here only when the caller had none.
            const py = python ?? (offers("python_exec") ? resumePython(true, await pythonNamespace(hash)) : undefined);
            const nsGone = !!py && !("kept" in py);
            // A stored loss the run was not told is named in the note, and then it is told (`nsToldAt`): its next cell does not say it again.
            const nsLoss = py && "reset" in py && py.reset.at !== p.nsToldAt ? { at: py.reset.at, reason: py.reset.reason } : undefined;
            const snap = bgRuns.get(hash);
            const note = resumedNoTabNote({ fromUrl: fromUrl ?? p.pageUrl, nsGone, ...(nsLoss ? { nsLoss } : {}), navigate: offers("navigate") });
            // Given once: a run told this already, with no tab since (`noTabTold`, cleared by every way onto a tab), is
            // not told it again after each eviction. A note that reads differently (another page, its names gone since) is.
            if (snap && p.noTabTold !== note) { snap.moved = note; snap.p = { ...snap.p, noTabTold: note, ...(nsLoss ? { nsToldAt: nsLoss.at } : {}) }; }
            void refreshTaskRow(hash);
            return "held";
        },
        // DETACH from an open tab (TABLESS_RUN.md, "As built, part 5"), the page chip's way: between turns only.
        detachFromTab: async (hash) => {
            // Unreachable through any message today: session-commands.ts answers `conflict` first for a running or waiting
            // row. It guards an index row that lags the worker's maps (a turn the row does not show as running yet).
            if (runControllers.has(hash) || runInboxes.has(hash)) return { refused: "that session is running; detach it when its turn ends" };
            if (!bgRuns.has(hash)) return "not-held";
            const r = await detachRun(hash);
            return "moved" in r ? "detached" : { refused: "refused" in r ? r.refused : r.queued };
        },
        // The resume divider's Python line (TABLESS_RUN.md, "As built, part 6"): the offscreen document's word, else the
        // session's drop record, its names and reason through the scrub here (ingest does not scrub an event: `ingestSessionEvent`).
        pythonState: async (hash, history) => {
            if (history.kind !== "agent") return undefined;
            const offers = (history.payload?.tools ?? []).some((t) => t.name === "python_exec");
            if (!offers) return undefined;
            const rec = history.nsDropped;
            const clean = rec ? { ...rec, reason: await forStored(rec.reason), ...(rec.names ? { names: await forStored(rec.names) } : {}) } : undefined;
            return resumePython(true, await pythonNamespace(hash), clean);
        },
        runPolicyLabels: (hash) => runPolicies(hash).map((p) => p.label),
        archivedPolicyLoss,
        noteResumed: (hash, tabId, note) => {
            ingestSessionEvent(
                { kind: "session-resumed", ts: Date.now(), save: false, session: { hash, turn: 0 }, ...note },
                { tabId, trusted: true },
            );
        },
        openTab: async (url) => {
            // Privacy mode, "all tabs" (gate 7): no run opens a tab, a resume's included.
            const covered = await placementRefusal(null);
            if (covered) throw new PlacementRefused(covered);
            const tab = await chrome.tabs.create({ url, active: true });
            const tabId = tab.id;
            if (tabId == null) throw new Error("the browser opened a tab with no id");
            // WHY IT FAILED, not merely that it did. `executeScript` throws the same way whether the page never
            // loaded or this browser will not let the extension run on it, so the wait used to report one of them
            // for both — and since a blank run now defaults to a page nobody typed, the wrong half of that answer
            // reads as the extension going somewhere on its own. `onErrorOccurred` is what tells them apart.
            let netError: string | undefined;
            const onError = (d: { tabId: number; frameId: number; error?: string }) => {
                if (d.tabId === tabId && d.frameId === 0) netError = d.error || "the load failed";
            };
            chrome.webNavigation.onErrorOccurred.addListener(onError);
            try {
                // Wait for `window.ml` to EXIST in the new page, not for the tab to report "complete" and not for the
                // content script to answer. The content script registers its listener before `injected.js` runs, so a
                // toolset pushed on that signal reaches a page whose `ADOPT_RUN` listener is not there yet, and the
                // run is lost to a timeout. What the run needs is the main world, so that is what this asks.
                const until = Date.now() + TAB_READY_MS;
                for (;;) {
                    try {
                        const [probe] = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: () => !!(window as { ml?: unknown }).ml });
                        if (probe?.result === true) return tabId;
                    } catch { /* still loading, or the extension cannot script this page yet */ }
                    // A load that FAILED is never going to succeed, so it is reported at once rather than after the
                    // full budget: fifteen seconds of nothing is a long way to go to be told the host is down.
                    if (netError) throw new Error(tabReadyFailure(url, netError));
                    if (Date.now() > until) throw new Error(tabReadyFailure(url, null));
                    await new Promise((r) => setTimeout(r, TAB_POLL_MS));
                }
            } catch (err) {
                // Nothing useful is left in a tab a run could not start on, and leaving it is how someone ends up
                // with a browser-error page at an address they never typed and no way to connect it to the run.
                await chrome.tabs.remove(tabId).catch(() => {});
                throw err;
            } finally {
                chrome.webNavigation.onErrorOccurred.removeListener(onError);
            }
        },
        startPage: () => agentStartPage,
        sendChat: (hash, text, images, files, vision, asIs) => (asIs ? sendBackgroundChat(hash, text, images, files, vision, asIs) : sendBackgroundChat(hash, text, images, files, vision)),
        setChatModel: (hash, model) => setBackgroundChatModel(hash, model),
        checkModel: async (model) => {
            // The same two checks `setModel` makes, without making it the default: the server offers it, and the
            // whitelist lets it through.
            const { ids } = await listAvailableModels();
            if (!ids.includes(model)) return `this runtime does not offer "${model}"`;
            const config = await getConfig();
            if (!modelFilterAllows(model, config.modelFilter)) return `"${model}" is not allowed by this runtime's model filter`;
            return null;
        },
        remodel: (hash, model) => {
            const row = sessionServer.remodel(hash, model);
            if (row) sessionStore?.putSummary(row);
        },
        cancelChat: (hash) => cancelBackgroundChat(hash),
        hostsChat: (hash) => isBackgroundChat(hash),
        utilityConfigured: () => utilityModelSet,
        sideCall: utilityCall,
        title: shownTitle,
        captureTab: async (tabId, opts) => {
            for (let attempt = 0; ; attempt++) {
                try { return await captureOwnTab(tabId, opts); }
                catch (err) {
                    if ((err as Error)?.message === NOT_SHOWING) return null;
                    if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/i.test((err as Error)?.message || "") && attempt < CAPTURE_RETRIES) {
                        await new Promise((r) => setTimeout(r, CAPTURE_RETRY_MS));
                        continue;
                    }
                    throw err;
                }
            }
        },
        now: () => Date.now(),
    });
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** `sessionArchive`, as the store reads it: an evicted session moves to the SQLite archive rather than being deleted.
 *  False until read, so nothing is moved on a guess. */
let archiveOn = false;

/** `sessionRetentionDays`, as the store reads it. Kept current from storage; 0 until read, which keeps everything. */
let retentionDays = 0;
/**
 * `sessionStoreBudgetMB`, as the store reads it. NULL until read, and null means no cap: someone who set 0 may hold
 * gigabytes, and a write landing before the setting was read must not evict them down to the default.
 */
let budgetMB: number | null = null;

/** The store's caps from the setting: 0 is none at all, of either kind. */
function storeLimits(): { budgetBytes: number; maxSessions: number } {
    if (budgetMB == null || budgetMB <= 0) return { budgetBytes: Infinity, maxSessions: Infinity };
    return { budgetBytes: budgetMB * 1024 * 1024, maxSessions: STORE_MAX_SESSIONS };
}

/** Saved sessions, which outlive this worker. A worker with no IndexedDB (a test harness) simply saves nothing.
 *  What a page is subscribed to is what someone is looking at, so that is what an eviction may never take. */
export const sessionStore = (() => {
    try {
        return new SessionStore(indexedDbBackend(), {
            protect: () => sessionServer.subscribed(),
            // The store decides whether a saved session exists, so an eviction there is one here too. Without this a
            // session stayed listed after its history had left the disk.
            onEvict: (hashes) => { for (const hash of hashes) { sessionServer.remove({ runtime: localRuntimeId(), hash }); void releaseEvictedChatFiles(hash); } },
            // Every session the store drops without being asked is a housekeeping decision, whichever rule made it.
            onEvicted: (e) => {
                // Deleted, or moved to the archive: its run policies go with it (POLICIES.md, "Scopes"). An archived
                // session that comes back starts with none. `kept` (the move failed) leaves them.
                if (e.outcome === "deleted" || e.outcome === "archived") { forgetRunPolicies(e.hash, e.outcome); deletePythonRun(e.hash, e.outcome); void endTasks(e.hash, e.outcome); }   // and its Python namespace and its detached tasks
                if (e.outcome === "deleted") void forgetAgentFiles(e.hash);   // the files its runs wrote: an archived session keeps them
                recordHousekeeping({
                    subsystem: "sessions", kind: e.outcome === "kept" ? "archive-failed" : "evict", reason: e.reason, key: e.hash, bytes: e.bytes,
                    detail: { outcome: e.outcome, idleDays: Math.floor(e.idleMs / DAY_MS), ...(e.error ? { error: e.error } : {}) },
                });
            },
            archive: {
                enabled: () => archiveOn,
                move: async (row, events, history) => {
                    await archiveCall<boolean>("put", { input: { summary: row.summary, events, history, split: row.split, bytes: row.bytes, folder: row.folder ?? null }, archivedTs: Date.now() });
                    scheduleFolderSync();
                },
            },
            retainMs: () => Math.max(0, retentionDays) * DAY_MS,
            limits: storeLimits,
            // Screenshots are written as PNG and shrunk once the writes stop (sw-image-compact.ts).
            onWrite: () => imageCompaction?.kick(),
            // A failed write is recorded and said on the session; the run goes on (SESSION_HISTORY_STORE.md, §3).
            onWriteFailed: (f) => {
                recordHousekeeping({ subsystem: "sessions", kind: "write-failed", key: f.hash, detail: { events: f.events, positions: f.positions, error: f.error } });
                noteUnsaved(f);
            },
            onMigrated: (m) => recordHousekeeping({ subsystem: "sessions", kind: m.error ? "migrate-failed" : "migrate", key: m.hash, bytes: m.bytes, detail: { positions: m.positions, ...(m.error ? { error: m.error } : {}) } }),
        });
    }
    catch { return null; }
})();

/**
 * Say on a session, in one line of its step list, what a failed write did not save. Ingested like any worker event, so
 * the sidebar and the chat page both show it; it is written with the session's next write that succeeds.
 * @param f what the store could not write
 */
function noteUnsaved(f: WriteFailure): void {
    const what = [f.events ? `${f.events} event${f.events === 1 ? "" : "s"}` : "", f.positions ? `${f.positions} history message${f.positions === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ") || "a change to it";
    ingestSessionEvent({ kind: "agent-note", id: f.hash, ts: Date.now(), save: false, session: { hash: f.hash, turn: 0 }, text: `Not saved: ${what} of this session could not be written to disk (${f.error}).` }, { trusted: true, hosts: false });
}

defineState({
    id: "session.history", scope: "session", realm: "worker", audience: "human", lostOn: [],
    describe: "What a saved session would be continued from, as stored: one record per message in `history` and the payload in `runmeta` (form 2), or still on the session's row (form 1, until the upgrade moves it).",
    read: ({ runId }) => (runId ? sessionStore?.historyForm(runId) : undefined),
});

// A run's Python loss the session's record holds and the model was not told (TABLESS_RUN.md, "As built, part 6"): read
// at each of its cells, so a release whose offscreen document then closed is still told, once (`nsToldAt`).
setPythonLossSource({
    untold: async (runId) => {
        const snap = bgRuns.get(runId);
        if (!snap || !sessionStore) return undefined;
        const rec = await sessionStore.nsDropped(runId);
        return rec && rec.at !== snap.p.nsToldAt ? { at: rec.at, reason: rec.reason } : undefined;
    },
    told: (runId, at) => {
        const snap = bgRuns.get(runId);
        if (snap && snap.p.nsToldAt !== at) snap.p = { ...snap.p, nsToldAt: at };
    },
});

defineState({
    id: "run.nsToldAt", scope: "session", realm: "worker", audience: "model", lostOn: [],
    describe: "The time of the last Python namespace loss the model was told of, by a cell's loss line or a resume note, kept on the run's payload (and in a saved session's) so a stored drop record is told once.",
    read: ({ runId }) => (runId ? bgRuns.get(runId)?.p.nsToldAt : undefined),
});

defineState({
    id: "run.noTabTold", scope: "session", realm: "worker", audience: "model", lostOn: [],
    describe: "The note a resume with no tab last gave the model, kept on the run's payload (and in a saved session's) until it takes a tab, so a later resume with no tab whose note reads the same gives none.",
    read: ({ runId }) => (runId ? bgRuns.get(runId)?.p.noTabTold : undefined),
});

/** The background pass that re-encodes saved screenshots as lossless WebP once the store goes quiet. */
const imageCompaction = sessionStore ? imageCompactor(sessionStore, { record: recordHousekeeping, paused: compactionPaused() }) : null;
if (imageCompaction) defineJob(compactionJob(imageCompaction));
/** The same re-encode over the archive's screenshots, which were archived as PNG (sw-image-compact.ts). */
const archiveCompaction = archiveImageCompactor({ call: (op, args) => archiveCall(op, args as never), record: recordHousekeeping, onReplaced: scheduleFolderSync, paused: compactionPaused() });
defineJob(archiveCompactionJob(archiveCompaction));
if (sessionStore) defineJob({
    id: "sessions.evict",
    title: "Saved-session cleanup",
    trigger: "on every save, when the browser starts, and when the retention or storage settings change",
    // `archive-failed`: the archive refused a session meant to move there, so it was kept where it was.
    log: { subsystem: "sessions", done: ["evict"], failed: ["archive-failed"] },
});
if (sessionStore) defineJob({
    id: "sessions.migrate",
    title: "Saved-session upgrade",
    trigger: "when the browser starts, until every session saved before version 2 is moved",
    // One record per session moved; `migrate-failed` leaves that session as it was, resumed from its row, and the
    // next start tries again. `write-failed` is an ordinary write that did not land (a full disk).
    log: { subsystem: "sessions", done: ["migrate"], failed: ["migrate-failed", "write-failed"] },
});

/**
 * A kept session's events as they are served again (backfill, history paging): each step's nested asks through the
 * stored scrub, so an ask stored before it was scrubbed leaves the store as one stored now does (sw-asks.ts `keptEvent`).
 * @param hash the session
 */
async function readKept(hash: string): Promise<MlDebugEvent[]> {
    return Promise.all((await sessionStore!.read(hash)).map((ev) => keptEvent(ev)));
}

/** The index and its server, for this worker's life. */
export const sessionServer = new SessionServer(new SessionIndex({ runtime: localRuntimeId(), spawn }), {
    runtime: localRuntime,
    command: runCommand,
    // Every row leaves through the by-value scrub (SECRET_HANDLES.md, "A session row leaves the worker scrubbed").
    row: forRow,
    ...(sessionStore ? {
        stored: readKept,
        // Only a kept session's events are stored, so only they have a position `session.backfill` can page from.
    } : {}),
});

bindTaskRows(sessionServer);
// A row withheld before the registry's first read, or sent before a value was registered, is sent again scrubbed.
onRegistryChanged(() => sessionServer.reshow());

// What a previous worker saved, so an evicted service worker comes back with its list rather than with nothing. The
// events stay on disk until something subscribes to that session.
// Retention runs BEFORE the list is restored, so a session past its time is forgotten rather than listed for a moment
// and then removed; which needs the setting first.
/** The worker's session settings, read once at startup whether or not there is a store: titling needs them too. */
const settingsRead = readSessionSettings();
// The folder's state rides the runtime's description, so every change to it is one to that.
onFolderChange(() => { sessionServer.runtimeChanged(); recomputeAttention(); });
// `pythonMissing` reads the measured bundle check below: false until measured, so an unmeasured build is not flagged.
let archiveKnown = false;
watchAttention({ archiveOn: () => (archiveKnown ? archiveOn : null), onChange: () => sessionServer.runtimeChanged(), pythonMissing: () => pythonMeasured && !pythonBundled,
    // "After the first run": a session exists. A fresh install with nothing done is not asked to set up programs.
    hostMissing: () => hostMissing() && sessionServer.index.list().length > 0,
    hostOutdated: hostIsOutdated });
sessionServer.watch({ index: (u) => { if (u.type !== "snapshot") recomputeAttention(); }, stream: () => undefined });
onShellStatus(recomputeAttention);
// A grant made while someone is looking at the question should answer it, without polling and without a reload.
try {
    chrome.permissions?.onAdded?.addListener(() => void refreshBlankStart());
    chrome.permissions?.onRemoved?.addListener(() => void refreshBlankStart());
    void refreshBlankStart();
} catch { /* no permissions API (a test harness) */ }
// Whether the archive is on is read at start like everything else; until it is, "archive-off" would be a guess.
void settingsRead.then(() => { archiveKnown = true; recomputeAttention(); });
// A lapsed grant shows only after a restart, which is also when this runs.
void settingsRead.then(() => { if (archiveOn) archiveToggled(); });
if (sessionStore) {
    const store = sessionStore;
    void settingsRead
        .then(() => store.sweep())
        // A sweep that fails must not cost the list: the sessions it meant to drop are listed one more time instead.
        .catch(() => [])
        // The upgrade's pass, in the background: a row not yet moved is resumed from the row meanwhile.
        .then((r) => { void store.migrate().catch(() => 0); return r; })
        .then(() => store.open())
        .then(async (rows) => {
            const openTabs = await tabsOfThisBrowser().catch(() => undefined);
            const restored = sessionServer.index.restore(rows.map((r) => ({ summary: r.summary, count: r.count })), openTabs);
            sessionServer.restored(restored);
            // A dropped id is written back, or the next start in this browser restores it again, onto whatever tab holds it then.
            const stale = new Set(rows.filter((r) => r.summary.page?.tabId != null).map((r) => r.summary.id?.hash));
            for (const row of restored) if (stale.has(row.id.hash) && row.page?.tabId == null) store.putSummary(row);
            // A run held with no tab and no tasks has no table for that pass to find (sw-task-rows.ts): its row is set here.
            void syncTaskRows().catch(() => undefined).then(() => hydrationDone).then(() => Promise.all([...bgRuns.keys()].filter(runHasNoTab).map(refreshTaskRow))).catch(() => undefined);
            void recordStorageSnapshot().catch(() => { /* storage unavailable */ });
            // Whatever a previous worker saved and never compacted, sessions from before compaction existed included.
            imageCompaction?.kick();
        })
        .catch(() => { /* no storage: the list is whatever this worker sees from now on */ });
}

/** The storage.session key a worker sets once it has started in this browser: it outlives an eviction, never a restart. */
const BROWSER_SEEN_KEY = "ml_sessions_browser_seen";

/**
 * The ids of every tab open now, for `SessionIndex.restore`; EMPTY when the browser restarted since the rows were
 * saved, because tab ids start over then and an open tab may hold a closed one's id. A worker that was only evicted
 * finds its own mark in storage.session and checks the ids against the open tabs instead.
 */
async function tabsOfThisBrowser(): Promise<ReadonlySet<number>> {
    const seen = (await chrome.storage.session.get(BROWSER_SEEN_KEY))[BROWSER_SEEN_KEY] === true;
    const open = new Set((await chrome.tabs.query({})).flatMap((t) => (typeof t.id === "number" ? [t.id] : [])));
    await chrome.storage.session.set({ [BROWSER_SEEN_KEY]: true });
    return seen ? open : new Set();
}

/** Read the session settings once (retention, budget, titles); never rejects, since a worker without storage keeps
 *  everything and titles nothing. */
async function readSessionSettings(): Promise<void> {
    try {
        const cfg = await chrome.storage.sync.get({ sessionRetentionDays: 0, sessionStoreBudgetMB: DEFAULT_CONFIG.sessionStoreBudgetMB, autoTitles: DEFAULT_CONFIG.autoTitles, utilityModel: "", sessionArchive: DEFAULT_CONFIG.sessionArchive }) as { sessionRetentionDays?: unknown; sessionStoreBudgetMB?: unknown; autoTitles?: unknown; utilityModel?: unknown; sessionArchive?: unknown };
        autoTitles = cfg?.autoTitles !== false;
        archiveOn = cfg?.sessionArchive === true;
        // Also read by the callback below; read here too, since titling waits on this read and not on that one.
        utilityModelSet = !!String(cfg?.utilityModel ?? "").trim();
        retentionDays = Math.max(0, Number(cfg?.sessionRetentionDays) || 0);
        budgetMB = parseBudget(cfg?.sessionStoreBudgetMB);
    } catch { /* keep everything */ }
}

/** A budget from storage: a non-negative number of MB, or the default when it is not one. */
function parseBudget(v: unknown): number {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_CONFIG.sessionStoreBudgetMB;
}

// The bundle is looked at once; a client already connected hears the answer as a runtime update.
void pythonBundlePresent().then((ok) => {
    pythonMeasured = true;
    if (ok !== pythonBundled) { pythonBundled = ok; sessionServer.runtimeChanged(); }
    recomputeAttention();
});

// Kept current from storage: `side.call` needs a utility model, and the runtime's capabilities say whether it has one.
// After `sessionServer` exists, since a storage callback may run synchronously.
try {
    chrome.storage.sync.get({ utilityModel: "", agentStartPage: "", closedRunGraceMin: DEFAULT_CONFIG.closedRunGraceMin }, (cfg) => {
        releaseGraceMin = graceFrom(cfg?.closedRunGraceMin);
        utilityModelSet = !!String(cfg?.utilityModel ?? "").trim();
        agentStartPage = String(cfg?.agentStartPage ?? "").trim();
        sessionServer.runtimeChanged();
        void refreshBlankStart();
    });
    // Only when turned on: measuring starts the host process.
    void getConfig().then((cfg) => { if (cfg.shellEnabled === true) void refreshShell(); }, () => { /* no settings: off */ });
    onShellStatus(() => sessionServer.runtimeChanged());
    chrome.storage.onChanged?.addListener((changes, area) => {
        if (area !== "sync") return;
        // A new start page is a new ORIGIN, so the old answer about it does not carry over.
        if (changes.agentStartPage) { agentStartPage = String(changes.agentStartPage.newValue ?? "").trim(); void refreshBlankStart(); }
        if (changes.closedRunGraceMin) { releaseGraceMin = graceFrom(changes.closedRunGraceMin.newValue); sessionServer.runtimeChanged(); }
        if (changes.autoTitles) autoTitles = changes.autoTitles.newValue !== false;
        // The shell's settings are its session: a change reconnects and reconfigures, and the capabilities follow.
        if (SHELL_KEYS.some((k) => changes[k])) void refreshShell();
        if (changes.sessionArchive) { archiveOn = changes.sessionArchive.newValue === true; archiveToggled(); }
        // A shorter retention applies now, not on the next write: someone who just lowered it expects the list to
        // shrink while they watch.
        if (changes.sessionRetentionDays || changes.sessionStoreBudgetMB) {
            if (changes.sessionRetentionDays) retentionDays = Math.max(0, Number(changes.sessionRetentionDays.newValue) || 0);
            if (changes.sessionStoreBudgetMB) budgetMB = parseBudget(changes.sessionStoreBudgetMB.newValue);
            void sessionStore?.sweep().catch(() => { /* storage unavailable */ });
        }
        if (!changes.utilityModel) return;
        utilityModelSet = !!String(changes.utilityModel.newValue ?? "").trim();
        sessionServer.runtimeChanged();
    });
} catch { /* no storage (a test harness) */ }

/**
 * FILES_COMMITTED: a commit through Python's channel changed a session's `/files/`, so every page and hub watching it
 * hears `files-changed`. Only the offscreen document's word, and only for a session the index holds.
 * @param message `{ session }`, the channel's session hash
 * @param sender the message's sender
 */
export function filesCommitted(message: { session?: unknown }, sender: chrome.runtime.MessageSender): void {
    if (!isOffscreenSender(sender) || typeof message.session !== "string") return;
    sessionServer.filesChanged(message.session);
}

/** Sessions asked for before the index had heard of them. A run mints its hash just BEFORE its first event, so a
 *  request to keep it can arrive first; a hash is held here until an event for it turns up. Bounded, because the
 *  request reaches the worker from a page and a page can name a hash that never arrives. */
const pendingKeep = new Set<string>();
const MAX_PENDING_KEEP = 32;

/**
 * Keep this session past the worker's life: what `ephemeral` absent means on `chat.start` and `agent.start`, and
 * what `config.persistUiRuns` means for a run the HUD started.
 *
 * Whatever the session has already emitted is written too, because a session cannot be marked until its hash
 * exists and by then its first events may have been ingested. And a hash the index has never seen is REMEMBERED
 * rather than dropped: the hash is minted a moment before the first event, so arriving early is the common case,
 * not the exception.
 */
export function keepSession(hash: string): void {
    const summary = sessionServer.index.get(hash);
    if (!summary) {
        if (pendingKeep.size >= MAX_PENDING_KEEP) pendingKeep.delete(pendingKeep.values().next().value as string);
        pendingKeep.add(hash);
        return;
    }
    pendingKeep.delete(hash);
    const already = sessionServer.markSaved(hash);
    if (!sessionStore) return;
    for (const event of already) sessionStore.put({ ...summary, saved: true }, event);
}

const HISTORY_KEY = "ml_storage_history";
const SNAPSHOT_ALARM = "ml-storage-snapshot";
/** A snapshot a day; the alarm checks more often, so a browser closed at the usual time still records one. */
const SNAPSHOT_EVERY_MS = 20 * 60 * 60 * 1000;
const SNAPSHOT_CHECK_MIN = 6 * 60;

/** The recorded history, oldest first. Empty when nothing was recorded or storage is unavailable. */
async function storageHistory(): Promise<StorageSnapshot[]> {
    try {
        const got = await chrome.storage.local.get(HISTORY_KEY) as Record<string, unknown>;
        return Array.isArray(got[HISTORY_KEY]) ? got[HISTORY_KEY] as StorageSnapshot[] : [];
    } catch { return []; }
}

/**
 * Record today's snapshot when the last one is a day old. Sums the rows' running breakdowns, so it costs nothing like
 * a read of the store; it is what lets the Storage page show what grew, over months of real use, which no single
 * measurement can.
 */
export async function recordStorageSnapshot(): Promise<void> {
    if (!sessionStore) return;
    const next = appendSnapshot(await storageHistory(), await sessionStore.snapshot(), SNAPSHOT_EVERY_MS);
    if (next) await chrome.storage.local.set({ [HISTORY_KEY]: next });
}

/** How long the report waits for the archive's `stats` before leaving that part out: the offscreen document or its SQLite worker may be down, and a message to either is never answered. */
const ARCHIVE_STATS_MS = 5_000;
/** How long the report waits for the store's rows (an IndexedDB that is blocked or very slow) before it fails with a reason. */
const STORE_READ_MS = 20_000;

/**
 * `storage.stats`, and the DevTools Storage section: the history, today's picture, and the largest sessions. The
 * archive's part is left out (unknown, never zero) when it does not answer in time; a store that does not answer fails
 * the report with a message, so a page is never left waiting.
 */
export async function storageReport(): Promise<StorageReport> {
    const store = sessionStore!;
    const [history, now, largest] = await withinMs(Promise.all([storageHistory(), store.snapshot(), store.largest()]), STORE_READ_MS, "the session store");
    // Only when it is on: asking would start SQLite for a page that has never used the archive.
    const archive = archiveOn
        ? await withinMs(archiveCall<NonNullable<StorageReport["archive"]>>("stats"), ARCHIVE_STATS_MS, "the archive").catch((e) => {
            // A call that never answered may have left the offscreen document's creation stuck: ask for a fresh one next time.
            if (/did not answer/.test(String(e?.message))) forgetOffscreen();
            return undefined;
        })
        : undefined;
    // A largest session's title leaves as a row's title does (a hub's `storage.stats` asks for this report too).
    const shown = largest.map(({ title, ...r }) => { const t = title ? forRowText(title) : undefined; return { ...r, ...(t ? { title: t } : {}) }; });
    return { history, now, largest: shown, ...(archive ? { archive } : {}) };
}

/**
 * Where the saved-session store's bytes go (session-storage-stats.ts). Reads every session from disk one at a time,
 * so it is for a person asking, never for anything on a timer. Null when this worker has no store.
 */
export async function sessionStorageStats(): Promise<StoreBytes | null> {
    if (!sessionStore) return null;
    const seen = new Map<string, number>();
    const rows = [];
    for (const row of await sessionStore.open()) {
        const events = await sessionStore.read(row.hash);
        const title = row.summary.title ? forRowText(row.summary.title) : undefined;
        rows.push({ hash: row.hash, ...(title ? { title } : {}), events: events.length, ...measureEvents(events, seen) });
    }
    return summarizeStore(rows, seen);
}

/** A small model call on the utility profile: `side.call`, and the runtime's own titles. The messages cross the by-value
 *  scrub first (a task can hold a registered secret); a failed scrub rejects, so nothing raw is sent. */
async function utilityCall({ messages, schema, maxTokens, session }: { messages: NeutralMessage[]; schema?: object; maxTokens: number; session?: string }): Promise<{ content: string; usage?: unknown }> {
    const r = await fetchLLM({
        messages: await forModelMessages(messages), extend: "utility", maxTokens, think: false,
        ...(schema ? { schema: schema as never } : {}),
        hint: { use: "utility", ...(session ? { session: hintSession(session) } : {}) },
    }) as { content: string | null; usage?: unknown };
    return { content: r.content ?? "", usage: r.usage };
}

/** `autoTitles`, as the worker reads it: the same switch that lets the sidebar title sessions. */
let autoTitles = DEFAULT_CONFIG.autoTitles;
/** Sessions a title was asked for in this worker's life, so a failure is not retried on every event. Bounded. */
const titleAsked = new Set<string>();
const MAX_TITLE_ASKED = 1000;

/**
 * Title a session this runtime keeps, once: so every device shows one name rather than each generating its own.
 * Only a SAVED session (an ephemeral one is gone before the name matters), one with something to summarise, not
 * already titled or named by a person, and only with a utility model set and auto-titles on — without a utility
 * model the call would fall to the main model, which nobody asked to spend on this.
 */
export function maybeTitle(hash: string): void {
    const row = sessionServer.index.get(hash);
    if (!row?.saved || row.title || row.renamed || row.kind === "embed" || !row.task?.trim()) return;
    if (!utilityModelSet || !autoTitles || titleAsked.has(hash)) return;
    if (titleAsked.size >= MAX_TITLE_ASKED) titleAsked.delete(titleAsked.values().next().value as string);
    titleAsked.add(hash);
    void titleSession(hash, titleMessages(row.task)).catch(() => { /* no title: the list shows the task */ });
}

/** Titles being asked for right now, so a second asker waits for the same answer instead of asking again. */
const titling = new Map<string, Promise<string | null>>(); // state: plumbing
defineState({
    id: "session.title", scope: "session", realm: "worker", audience: "model", lostOn: ["worker-eviction"],
    describe: "The session's one name, which every surface shows: set by a person, or asked of the utility model once. A saved session keeps it across restarts.",
    read: ({ runId }) => {
        const row = runId ? sessionServer.index.get(runId) : undefined;
        return row && { title: row.title ?? null, renamed: !!row.renamed, asking: titling.has(runId!) };
    },
});

/**
 * THE session's title, which this worker owns: the one it already has, or one asked of the utility model ONCE and
 * kept in the index (so the chat page, the sidebar, the corner card and a phone all show the same name). Every
 * surface that wants a title asks here (`SESSION_TITLE`, and `side.call` with purpose `title`) rather than calling
 * the model itself, which is how three surfaces came to show three titles for one run.
 * @param hash the session
 * @param messages the asker's title prompt (titleMessages over the task or the first chat turn)
 * @returns the title, or null when the model gave none
 */
export function titleSession(hash: string, messages: NeutralMessage[]): Promise<string | null> {
    const row = sessionServer.index.get(hash);
    if (row?.title) return Promise.resolve(row.title);
    const asked = titling.get(hash);
    if (asked) return asked;
    const p = utilityCall({ messages, maxTokens: 32, session: hash }).then((r) => {
        const now = sessionServer.index.get(hash);
        // Renamed or titled while the model was asked: that answer wins.
        if (now?.title) return now.title;
        const title = cleanTitle(r.content);
        if (!title) return null;
        if (now?.renamed) return null;   // a person cleared the name on purpose
        const changed = sessionServer.retitle(hash, title);
        if (changed?.saved) sessionStore?.putSummary(changed);
        return title;
    }).finally(() => { titling.delete(hash); });
    titling.set(hash, p);
    return p;
}

/** SESSION_TITLE: the session's one title (see {@link titleSession}). Extension pages only: a page could otherwise
 *  spend utility calls and name sessions it does not own. */
export async function handleSessionTitle(payload: unknown, sender: chrome.runtime.MessageSender): Promise<{ data?: string | null; error?: string }> {
    if (senderOrigin(sender) === "page") return { error: "Refused: titles are asked for by extension pages." };
    const p = (payload || {}) as { hash?: unknown; messages?: unknown };
    if (typeof p.hash !== "string" || !p.hash || !Array.isArray(p.messages) || !p.messages.length) return { error: "SESSION_TITLE needs a hash and messages" };
    if (!utilityModelSet) return { error: "no utility model is set" };
    return { data: await shownTitle(p.hash, p.messages as NeutralMessage[]) };
}

/**
 * {@link titleSession} as it leaves the worker (`side.call` purpose title, `SESSION_TITLE`): scrubbed as a row's title
 * is, and null while the registry is unread.
 * @param hash the session
 * @param messages the asker's title prompt
 * @returns the title as shown, or null
 */
async function shownTitle(hash: string, messages: NeutralMessage[]): Promise<string | null> {
    const t = await titleSession(hash, messages);
    return t == null ? t : forRowText(t) ?? null;
}

/**
 * What can still end a held value-store row's session, for the value sweep's first pass (`releaseOrphanedHeld`): a chat
 * this worker hosts, a session the store saved, a run the worker holds or restored from storage, and an open tab's page.
 * Asked after the store and the runs are loaded, so a restart does not read an empty map as every session ended.
 * @throws when this worker has no session store, since a saved session cannot then be told from an ended one
 */
export async function liveHeldSessions(): Promise<(session: string) => boolean> {
    const store = sessionStore;
    if (!store) throw new Error("no session store: a saved session cannot be told from an ended one");
    await hydrationDone;
    await store.open();
    const tabs = new Set((await chrome.tabs.query({})).flatMap((t) => (typeof t.id === "number" ? [pageValueSession(t.id)] : [])));
    return (s) => isBackgroundChat(s) || store.has(s) || bgRuns.has(s) || runControllers.has(s) || runRebuilds.has(s)
        || startingControllers.has(s) || workerRunsStarting.has(s) || tabs.has(s);
}

/**
 * `session.unarchive`: bring a session back from the archive into the live store, so it can be opened and resumed
 * like any other. Written to the store FIRST and removed from the archive after, so a failure between the two leaves it
 * in both rather than in neither. Its month's folder file is then rewritten without it, until it is archived again.
 */
export async function unarchiveSession(hash: string): Promise<boolean> {
    if (!sessionStore) return false;
    const got = await archiveCall<{ summary: SessionSummary; events: MlDebugEvent[]; history: SessionHistory | null; folder?: SessionFolder | null } | null>("read", { hash }).catch(() => null);
    if (!got) return false;
    // Its own folder comes back with it, so its next mount finds that folder again. Checked against the id the row is
    // kept under, which is the summary's and not the archive's key: a file could carry two different ones.
    const folder = folderRecordFits(got.summary.id.hash, got.folder) ? got.folder : null;
    await sessionStore.restoreSession(got.summary, got.events, got.history, Date.now(), folder);
    // A chat resumes from its `ml_session_` record, which the archive does not hold as such: put it back, never over a live one.
    await restoreChatRecord(hash, got.history, {
        get: async (k) => (await chrome.storage.local.get(k))[k],
        set: (k, v) => chrome.storage.local.set({ [k]: v }),
    }).catch(() => { /* storage unavailable: the chat reads, it just does not resume */ });
    // An archived session has no live tab behind it: whatever id its row kept names another tab now, or none.
    sessionServer.restored(sessionServer.index.restore([{ summary: got.summary, count: got.events.length }], new Set()));
    await archiveCall("remove", { hash }).catch(() => { /* in both until the next archive: harmless */ });
    scheduleFolderSync();
    return true;
}

/** `session.rename`: a person's title, which the runtime never replaces; or null, back to a generated one. */
export function renameSession(hash: string, title: string | null): void {
    const row = sessionServer.retitle(hash, title, !!title);
    if (row) sessionStore?.putSummary(row);
    if (!title) { titleAsked.delete(hash); maybeTitle(hash); }
}

/**
 * Pin a session, or unpin it. Pinning keeps it first, through `keepSession`, so the events it has already emitted
 * reach the store with it; the row then carries `pinned`, which is what the store's eviction reads and what a
 * restarted worker restores. Unpinning leaves the session saved.
 */
export function pinSession(hash: string, pinned: boolean): void {
    if (pinned) keepSession(hash);
    const row = sessionServer.pin(hash, pinned);
    if (row) sessionStore?.putSummary(row);
    // A finished session emits nothing more, so being kept is the last chance to title it.
    if (pinned) maybeTitle(hash);
}

/**
 * Write a chat where BOTH readers look: the `ml_session_<hash>` record `ml.resumeChat` rehydrates from, and the saved
 * session's own history, which is what `session.resume` continues from.
 *
 * One function because it is one fact. A page's `{ save: true }` chat, a chat this worker hosts itself and a resumed
 * chat all have to agree about what that chat's latest state is, and three writers agreeing is something that holds
 * right up until a fourth is added.
 *
 * A chat that persists itself is also a session to KEEP — the two spellings of saved were separate before, so a
 * `{ save: true }` chat had its record on disk and no row to hang a history on, and resuming it would have found
 * nothing.
 */
export async function saveChatSession(hash: string, session: StoredSession): Promise<void> {
    keepSession(hash);
    await chrome.storage.local.set({ [`ml_session_${hash}`]: session });
    sessionStore?.putHistory(hash, { kind: "chat", session });
}

/**
 * What a run would be continued from. A run has no `ml_session_` record — that key is a chat's, and `resumeChat`
 * reads it — so this writes the one half a run has.
 *
 * Unlike a chat's, this does NOT decide that the session is kept: `{ save: true }` is a page ASKING for a chat to
 * persist, while whether a run is kept was already answered by `ephemeral` or by `persistUiRuns`. A history for a
 * session the store does not hold is dropped, which is what keeps a one-off run one-off.
 */
export function saveRunHistory(hash: string, history: Omit<Extract<SessionHistory, { kind: "agent" }>, "kind">): void {
    sessionStore?.putHistory(hash, { kind: "agent", ...history });
}

/**
 * A tab's top frame moved (`webNavigation`, the browser's report): the worker-hosted sessions on it are on that page
 * now (`SessionSummary.currentPage`). A saved one's row is written, so a restarted worker lists it there too.
 * @param tabId the tab
 * @param url the page it is on now
 */
export function sessionPageMoved(tabId: number, url: string): void {
    for (const row of sessionServer.pageMoved(tabId, url)) if (row.saved) sessionStore?.putSummary(row);
}

/**
 * A tab's document went away (`tabs.onRemoved`, `onReplaced`, a navigation that ends a page's run): the rows it changed
 * are sent, and a saved one is written, so the next worker does not restore a `page.tabId` the browser may hand to
 * another tab.
 * @param tabId the tab
 * @param opts whether the tab closed, or only its document went
 */
export function sessionPageGone(tabId: number, opts: { closed: boolean; noTab?: readonly string[] }): void {
    for (const row of sessionServer.pageGone(tabId, opts)) if (row.saved) sessionStore?.putSummary(row);
}
// A run detached from its tab (move-run.ts `detachRun`): its row stops naming the tab, saved as a closed tab's is.
setOnDetached((hash) => { const row = sessionServer.leftTab(hash); if (row?.saved) sessionStore?.putSummary(row); });

/** Fold one debug event into the index, and save it when the session is one we keep. Never throws: a malformed event
 *  must not break the relay it rides beside, and a full disk must not stop a run.
 *  @returns the session's hash when the index took the event, else undefined */
export function ingestSessionEvent(event: unknown, source: IngestSource): string | undefined {
    // A run with no tab is filed under the sentinel (no-tab.ts), which is no tab of the browser's: the index is told none,
    // so no row ever names it as the session's tab.
    if (isNoTab(source.tabId)) source = { ...source, tabId: undefined };
    try {
        const out = sessionServer.ingest(event as MlDebugEvent, source);
        if (!out.accepted) return undefined;
        // `out.summary` is the row only when it CHANGED, which most events do not: keying the write on it stored a
        // saved run's start and end and dropped the steps between, so a restarted worker served a transcript with
        // holes. Whether to write is whether the session is saved, read from the index every time — and read BEFORE
        // a pending keep runs, since that writes the ring, this event included.
        const wasSaved = !!(out.summary ?? sessionServer.index.get(out.session.hash))?.saved;
        // A request to keep this session that arrived before the session did.
        if (pendingKeep.has(out.session.hash)) keepSession(out.session.hash);
        const row = sessionServer.index.get(out.session.hash);
        if (wasSaved && row && sessionStore) sessionStore.put(row, out.event);
        if (row?.saved) maybeTitle(out.session.hash);
        return out.session.hash;
    } catch { return undefined; /* refused */ }
}


/** The sender tab's URL and title, as the browser reports them. */
export function senderPage(tab: chrome.tabs.Tab | undefined): IngestSource["page"] {
    return tab?.url ? { url: tab.url, ...(tab.title ? { title: tab.title } : {}) } : undefined;
}

/** The reasons a `PY_NS_DROPPED` record may carry: the offscreen document's kill and reap reasons, then the release's. */
export const NS_DROP_REASONS: ReadonlySet<string> = new Set([
    "timeout", "start-timeout", "stopped", "library-removed", "install-deadline", "kernel-death", "crashed", "idle", "idle-between-turns", "tab-closed", "person",
]);

/**
 * PY_NS_DROPPED: the offscreen document dropped a run's Python namespace (`dropNamespace`, offscreen.ts). Written to the
 * session's record only for the offscreen document itself (no tab, this extension's page), and only for a well-formed
 * one: a run id string, a finite `at`, a known `reason`, `names` strings (at most 50) and a non-negative integer `total`.
 * The run id is the session hash. Names only, never values, and through the scrub (`forStored`) (docs/spec/ASYNC_CALLS.md,
 * "A run whose tab closed", point 6).
 * @param message the message
 * @param sender who sent it
 * @returns true when a record was handed to the store
 */
export function pythonNamespaceDropped(message: any, sender: chrome.runtime.MessageSender | undefined): boolean {
    if (!sender || sender.id !== chrome.runtime.id || sender.tab || !isOffscreenSender(sender)) return false;
    const { run, at, reason, names, total } = message ?? {};
    if (typeof run !== "string" || !run || typeof at !== "number" || !Number.isFinite(at) || typeof reason !== "string" || !NS_DROP_REASONS.has(reason)) return false;
    if (names !== undefined && (!Array.isArray(names) || names.length > NS_DROPPED_NAMES_MAX || names.some((n) => typeof n !== "string"))) return false;
    if (total !== undefined && (typeof total !== "number" || !Number.isInteger(total) || total < 0)) return false;
    if (!sessionStore) return false;
    const store = sessionStore;
    // A name is the cell's own text, which can carry anything the cell was given: stored through the scrub, as every stored value is.
    void (async () => {
        const clean = names ? await forStored(names as string[]) : undefined;
        await store.noteNsDropped(run, { at, reason, ...(clean ? { names: clean } : {}), ...(total !== undefined ? { total } : {}) });
    })().catch(() => { /* a store that is gone: the note lives on in the run's next cell */ });
    return true;
}

/** Serve an `ml-sessions` port, if an extension page opened it. A content script's sender URL is its page's, so this
 *  refuses every page: the index spans every tab, and a page's main world is hostile. */
export function serveSessionsPort(port: chrome.runtime.Port): void {
    if (port.name !== SESSIONS_PORT) return;
    if (!isExtensionSender(port.sender)) {
        try { port.disconnect(); } catch { /* already gone */ }
        return;
    }
    sessionServer.attach(port);
    refreshBackendAttention();
}

// The storage history's clock. An alarm, not a timer: a timer is what would keep the worker alive to wait for it.
try {
    chrome.alarms?.onAlarm.addListener((a) => {
        if (a.name !== SNAPSHOT_ALARM) return;
        void recordStorageSnapshot().catch(() => {});
        // A pass a stopped worker never finished, or one that failed, is tried again on the same clock.
        imageCompaction?.kick();
        // The same clock catches a folder whose grant came back (re-granted from a page since the last write).
        if (archiveOn) void syncFolder("sync", "alarm").catch(() => {});
        if (archiveOn) archiveCompaction.kick();
    });
    void chrome.alarms?.get(SNAPSHOT_ALARM).then((a) => { if (!a) void chrome.alarms.create(SNAPSHOT_ALARM, { periodInMinutes: SNAPSHOT_CHECK_MIN }); }).catch(() => {});
} catch { /* no alarms (a test harness) */ }
