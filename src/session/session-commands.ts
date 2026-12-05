// THE LOCAL RUNTIME'S COMMANDS: what the chat page can do to this browser's sessions (docs/spec/SESSION_CONTRACT.md
// §Commands), each mapped onto a path the extension already has. Nothing here decides a gate, starts a loop or builds
// a request body of its own: an approval goes to the one `resolveApproval`, a steer into the running loop's inbox, a
// message to a page-hosted session through the page's own handler, a side call through `fetchLLM`.
//
// Pure over its dependencies (`CommandDeps`), which sw-sessions.ts and background.ts fill in with the real ones, so
// every command's decisions are tested in Node without a browser (tests/session-commands.test.mjs).
import type { NeutralMessage } from "../contract/contract-chat";
import { MAX_CONTINUE_STEPS } from "../agent/step-budget";
import { AGENT_START_PAGE } from "../contract/contract-config";
import type { MlDebugEvent, SessionResumedPython } from "../contract/contract-debug";
import { imagesRefusal, type PromptOrigin, type SentFile } from "../contract/contract-run";
import { FilesRefused, checkFilesField, type FileTarget } from "../attached-files";
import { TurnUnreadable } from "../secret-registry";
import { PlacementRefused } from "../privacy-placement";
import { bytesToB64 } from "../pdf/pdf-wire";
import { clientUiOf } from "../agent/current-client";
import type { SessionHistory } from "./session-store";
import type { Command, CommandError, CommandFrom, CommandResult, CommandType, FilesListing, ListedSession, ModelChoice, SessionId, SessionSummary, StorageReport, TabGroupInfo, TabInfo } from "./session-host";
import type { SessionIndex } from "./session-index";
import { capTitle } from "./session-title";
import { approvalKey } from "../approval-key";
import { ImagesRefused, VISION_UNKNOWN_REFUSAL } from "../image-gate";
import { holdsShownMarker } from "../secret-scrub";


/** What a page said it did with a relayed session action. `no-answer`: it did not reply in time. */
export type PageOutcome = "steer" | "turn" | "cancelled" | "continued" | "busy" | "none" | "no-answer";

/** A command from this browser's own pages: the local port's sender, and what a caller that names none means. */
export const THIS_BROWSER: CommandFrom = { via: "this browser" };

/**
 * Where a person's message in a command was typed, and who sent it. Only the chat page sends `session.send` and
 * `agent.start`, so the surface is always the chat app; the channel says whether it is this browser's or another
 * device's, and for a hub sender which scopes it holds. `ui` is the one part the command itself supplies: a claim
 * about the client's own screen, cut to short names (`clientUiOf`).
 * @param from the command's sender
 * @param ui the command's `ui` field as it arrived
 * @returns the origin to stamp on the message
 */
export function commandOrigin(from: CommandFrom, ui?: unknown): PromptOrigin {
    const claimed = clientUiOf(ui);
    return {
        surface: "chat",
        ...(from.via === "hub" ? { remote: true, ...(from.scopes ? { scopes: [...from.scopes] } : {}) } : {}),
        ...(claimed ? { ui: claimed } : {}),
    };
}

/**
 * The exemption tokens a command carries ("send as is" on the chat page's chip, ruling 39): taken only from this
 * browser's own pages. A hub device's are ignored, so its turn is scrubbed as if it sent none.
 * @param v the command's `asIs` field
 * @param from the command's sender
 * @returns the tokens, or undefined
 */
export function commandAsIs(v: unknown, from: CommandFrom): string[] | undefined {
    if (from.via !== "this browser" || !Array.isArray(v)) return undefined;
    const out = v.filter((t): t is string => typeof t === "string" && t.length <= 64).slice(0, 64);
    return out.length ? out : undefined;
}

/** Everything the commands reach outside themselves. */
export interface CommandDeps {
    /** what this runtime CALLS itself: the id every session id and answer is built with */
    runtime: string;
    /** Is this id this runtime, by any name it answers to? A runtime keeps answering to the id it had before it was
     *  paired, so a page open across that change, and a key kept on disk, do not become a runtime that never existed. */
    ownsRuntime?(id: unknown): boolean;
    index: SessionIndex;
    /** a row as `session.list` may answer it (the worker's by-value scrub, sw-scrub.ts `forRow`); absent → as the
     *  index or the archive holds it */
    shownRow?<T extends SessionSummary>(row: T): T;
    /** remove a session from the index and end its subscriptions */
    removeFromIndex(id: SessionId): void;
    /** a file sent ahead in `file.put` chunks (hub-runtime.ts), by its SHA-256, or null when this runtime does not
     *  hold it. Absent: a command naming a file by hash is answered `invalid`. */
    heldFile?(sha256: string): Uint8Array | null;
    /** what this runtime IS, for a client that reached it over a transport that cannot know */
    describe(): { kind: "browser" | "desktop" | "headless"; contractVersion: number; capabilities: unknown };
    /** http(s) tabs this browser has open */
    listTabs(): Promise<TabInfo[] | { tabs: TabInfo[]; withheld?: number }>;
    /** the tab groups, named; empty where the runtime cannot say */
    listTabGroups?(): Promise<TabGroupInfo[]>;
    /** archived sessions, a page at a time; absent when this runtime keeps no archive */
    listArchived?(o: { before?: number; limit?: number; query?: string }): Promise<{ summary: SessionSummary; snippet?: string }[]>;
    /** bring an archived session back into the live store; false when the archive does not hold it */
    unarchive?(hash: string): Promise<boolean>;
    /** one tab, or null when it is gone */
    getTab(tabId: number): Promise<TabInfo | null>;
    /** relay a session action to the page in a tab and wait for what it did; rejects when nothing listens there */
    /** the tab a run the worker drives is on by the worker's own record: a tab, or the no-tab sentinel (sw/no-tab.ts) for
     *  a run held with none; undefined when the worker drives no such run. Asked when the index names no tab. */
    workerTab?(hash: string): number | undefined;
    toPage(tabId: number, action: "send" | "cancel" | "continue", body: { hash: string; text?: string; images?: string[]; files?: SentFile[]; elementContext?: unknown; maxSteps?: number; asIs?: string[] }, origin?: PromptOrigin): Promise<PageOutcome>;
    /** bring a tab and its window to the front; false when the tab is gone */
    focusTab(tabId: number, windowId?: number): Promise<boolean>;
    /** outline an element or point on a tab's page (fire and forget) */
    highlight(tabId: number, ref: { selector: string } | { token: string } | null): void;
    /** push a message into a RUNNING background loop's inbox and show it in the transcript; false when no loop runs.
     *  Throws {@link TurnUnreadable} when the secrets it is scrubbed against cannot be read (ruling 44) */
    steer(hash: string, text: string, origin?: PromptOrigin, asIs?: string[]): boolean | Promise<boolean>;
    /** abort a background-hosted run and close its open gates; false when none was live */
    cancelRun(hash: string): boolean;
    /** resolve one open approval gate; false when it was already closed */
    resolveApproval(key: string, decision: { approved: true; persist?: boolean } | { approved: false; feedback?: string }): boolean;
    /** release what the run holds in memory, keeping the session (reason `person`); false when a turn is live or it holds nothing */
    releaseRun?(hash: string): Promise<boolean>;
    /** forget what the worker keeps for a finished session: its stored chat history, its resumable snapshot */
    forgetStored(hash: string): Promise<void>;
    /** start a chat this worker hosts (no tab), resolving with its hash once the first turn is under way */
    startChat(opts: { text: string; images?: string[]; files?: SentFile[]; model?: string; system?: string; think?: boolean | null; ephemeral?: boolean; vision?: true; asIs?: string[] }): Promise<string>;
    /** the next turn of a worker-hosted chat; `not-found` when this worker does not host it and storage has nothing.
     *  Both throw `ImagesRefused` (image-gate.ts) before a turn whose images may not be sent; `vision: true` is the
     *  client's claim that the model sees (the worker cannot tell a claim from the person's word). Both throw `FilesRefused` (attached-files.ts) before a turn whose PDF cannot
     *  be read, or whose text files hold more text than a message takes. */
    sendChat(hash: string, text: string, images?: string[], files?: SentFile[], vision?: true, asIs?: string[]): Promise<"turn" | "busy" | "not-found">;
    /** switch a worker-hosted chat's model from its next turn; false when this worker does not host it */
    setChatModel(hash: string, model: string): Promise<boolean>;
    /** switch a run whose loop this worker hosts: `running` takes it at the next model call, `stored` at its next turn;
     *  null when the worker holds no such run (its loop is in a page) */
    setRunModel(hash: string, model: string): "running" | "stored" | null;
    /** why this runtime would refuse `model` (not offered, or the whitelist excludes it), or null when it would not */
    checkModel(model: string): Promise<string | null>;
    /** record the switch on the session's row, and tell every client */
    remodel(hash: string, model: string): void;
    /** abort a worker-hosted chat's turn; false when it was idle or is not ours */
    cancelChat(hash: string): boolean;
    /** does this worker host this chat itself, rather than a tab? */
    hostsChat(hash: string): boolean;
    /** keep this session past the worker's life: what an absent `ephemeral` means on the command that started it */
    keepSession(hash: string): void;
    /** where saved-session storage goes, now and day by day; absent when this runtime saves nothing */
    storageReport?(): Promise<StorageReport>;
    /** the models this runtime would accept, after its whitelist, its default marked */
    listModels(): Promise<ModelChoice[] | { models: ModelChoice[]; filtered?: { hidden: number } }>;
    /** pin or unpin a session this runtime holds: saved first when pinning, then the row changed and written */
    pinSession(hash: string, pinned: boolean): void;
    /** add a hiding rule for a session's files: its id, or why the pattern is refused (sw-files-hide.ts) */
    addFilesRule?(hash: string, r: { effect: "hide" | "show"; source: string; scope: "session" | "global" }): { id: string } | { refused: string };
    /** remove a hiding rule seen from a session; a widening removal waits for `confirmed` */
    removeFilesRule?(hash: string, id: string, confirmed: boolean): { removed: true } | { removed: false; why: "unknown" | "confirm"; exposes?: string[] };
    /** one page of one directory of a session's `/files/`, under its shown names, read in the offscreen document
     *  (files-list-serve.ts); the command's own failure with its sentence, or the page */
    listFiles?(hash: string, path: string, opts: { cursor?: string; limit?: number; detail?: boolean }): Promise<{ ok: FilesListing } | { fail: "invalid" | "not-found"; message: string }>;
    /** name a session (a capped, non-empty title), or with null return it to a generated title */
    renameSession(hash: string, title: string | null): void;
    /** every event this runtime still holds for a session, oldest first; empty when it holds none */
    storedEvents?(hash: string): Promise<MlDebugEvent[]>;
    /** what a saved session would be CONTINUED from, or null when this browser keeps no history for it */
    history(hash: string): Promise<SessionHistory | null>;
    /**
     * Hand a saved run back to a page: put it where a resume looks for it, and have the page rebuild its toolset.
     * `"adopted"` when that page now holds it.
     */
    adoptSession(tabId: number, hash: string, history: SessionHistory): Promise<PageOutcome | "adopted">;
    /** The labels of the run policies a session carries across a resume (sw-policies.ts), for the note's `kept`. */
    runPolicyLabels?(hash: string): string[];
    /** The run policies a session LOST when it was archived, and when (sw-policies.ts), for the note's `dropped`. */
    archivedPolicyLoss?(hash: string): { at: number; labels: string[] } | undefined;
    /**
     * Hand a saved run back to this worker with NO tab (`AgentTarget` `detached`, TABLESS_RUN.md step 4): held as a closed
     * tab leaves a run, its next message a turn with no page. `"held"` when the worker holds it so now, or already did;
     * `"on-tab"` when it holds it on an open tab. Absent where the runtime offers none (`capabilities.detachedResume`).
     * `fromUrl`: the page it was last on, which the model's note names (the payload's `pageUrl` when absent). `python`:
     * what {@link CommandDeps.pythonState} answered for the run, asked once for the note and the divider alike.
     */
    resumeDetached?(hash: string, history: SessionHistory, fromUrl?: string, python?: SessionResumedPython): Promise<"held" | "on-tab" | "none">;
    /**
     * What a resumed run's Python namespace kept, for its divider (`DebugSessionResumed.python`): asked of the offscreen
     * document and the session's drop record, names through the scrub. Undefined when the run does not offer
     * `python_exec`. Absent where the runtime has no Python.
     */
    pythonState?(hash: string, history: SessionHistory): Promise<SessionResumedPython | undefined>;
    /**
     * Detach a run this worker holds on an open tab, the tab left open (`AgentTarget` `detached` with `fromTab`,
     * TABLESS_RUN.md "As built, part 5"): `"detached"` once it has no tab (or had none), `"not-held"` when the worker
     * holds no such run (a saved session: resumed with no tab as `resumeDetached` does), or why it was refused. Between
     * turns only. Absent where the runtime offers none (`capabilities.detachTab`).
     */
    detachFromTab?(hash: string): Promise<"detached" | "not-held" | { refused: string }>;
    /** note in the session's own transcript that it has been picked up on another page, or with none (`url` and `tabId`
     *  absent) */
    noteResumed(hash: string, tabId: number | undefined, note: { id: string; url?: string; fromUrl?: string; afterMs: number; dropped: string[]; kept?: string[]; python?: SessionResumedPython }): void;
    /** start a run on a tab, assembled in the worker (`startUserRun`), never by the page it acts on; resolves with how it started */
    /** `error`: why nothing started, in words the person can act on */
    startAgent(tabId: number, opts: { task: string; images?: string[]; files?: SentFile[]; model?: string; maxSteps?: number; vision?: true; stream?: true; asIs?: string[] }, origin?: PromptOrigin): Promise<{ outcome: PageOutcome | "started"; hash?: string; error?: string }>;
    /** start a run with NO tab (`AgentTarget` `detached`), as `startAgent` starts one on a tab; absent where the runtime
     *  offers none (`capabilities.detached`) */
    startDetached?(opts: Parameters<CommandDeps["startAgent"]>[1], origin?: PromptOrigin): ReturnType<CommandDeps["startAgent"]>;
    /** open a new tab at a URL and wait until the extension can talk to it; rejects when it never answers */
    openTab(url: string): Promise<number>;
    /** the page a blank agent target opens when the command names no URL ("" when unset) */
    startPage(): string;
    /** is a utility model configured (a side call would otherwise run on the main model) */
    utilityConfigured(): boolean;
    /** a small model call on the utility profile */
    sideCall(req: { messages: NeutralMessage[]; schema?: object; maxTokens: number; session?: string }): Promise<{ content: string; usage?: unknown }>;
    /** The session's ONE title: the runtime's own, or asked for once and kept. A `title` side call goes here so every
     *  client shows the same name; absent, it is an ordinary side call. */
    title?(hash: string, messages: NeutralMessage[]): Promise<string | null>;
    /** capture a tab as a data URL, only while it is the one its window shows; null when it is not, or stopped being
     *  while the capture was taken (`captureOwnTab`, sw-capture.ts) */
    captureTab(tabId: number, opts: { format: "png" | "jpeg"; quality?: number }): Promise<string | null>;
    now(): number;
}

/** How many sessions may be pinned at once. A pin is exempt from every cap, so an unbounded number of them is no cap
 *  at all; this is well under the store's session cap and far over what a person pins by hand. */
export const MAX_PINNED = 100;
/** A side call's token ceiling, whatever the client asks for: glosses and titles are short. */
export const SIDE_CALL_MAX_TOKENS = 1024;
/** A screenshot's size ceiling, whatever the client asks for. */
export const SCREENSHOT_MAX_BYTES = 4 * 1024 * 1024;
/** The longest steer's text. Images ride a steer of a worker-built run as they ride its next turn (`steerRun`). */
const STEER_TEXT_MAX = 20_000;
/** The files of a command, checked by the one rule (attached-files.ts), as the result a handler returns on a refusal. */
export function checkedFiles(raw: unknown, target: FileTarget, held?: (sha256: string) => Uint8Array | null): { files?: SentFile[]; error?: CommandResult<any> } {
    const resolved = resolveFileRefs(raw, held);
    if ("refused" in resolved) return { error: fail("invalid", resolved.refused) };
    const r = checkFilesField(resolved.files, target);
    return r.reason ? { error: fail("invalid", r.reason) } : r.files ? { files: r.files } : {};
}

/**
 * `files` with each file named by hash (`{ name, type, sha256, bytes }`, sent ahead in `file.put` chunks) put back as
 * the file it names, so the one rule (`checkFilesField`) checks what arrived inline and what arrived in chunks alike:
 * a PDF for the type `application/pdf`, and for any other type the text its bytes decode to (UTF-8, `fatal`, no NUL),
 * never a PDF or raw bytes. A reference whose bytes are not text is refused naming the file.
 * @returns the list to check (as it came, when it is not a list), or why a reference cannot be put back
 */
function resolveFileRefs(raw: unknown, held?: (sha256: string) => Uint8Array | null): { files: unknown } | { refused: string } {
    if (!Array.isArray(raw)) return { files: raw };
    const out: unknown[] = [];
    for (const f of raw) {
        const r = f as Record<string, unknown> | null;
        if (!r || typeof r !== "object" || r.sha256 === undefined) { out.push(f); continue; }
        const name = typeof r.name === "string" ? r.name : "a file";
        // A hash beside inline bytes or text is neither shape: which one the person meant is not a guess to make.
        if (typeof r.sha256 !== "string" || r.text !== undefined || r.data !== undefined) return { refused: `${name}: a file is sent inline or named by its sha256, not both` };
        const bytes = held?.(r.sha256 as string) ?? null;
        if (!bytes) return { refused: `${name} is not on this runtime: send it again` };
        if (typeof r.bytes === "number" && r.bytes !== bytes.length) return { refused: `${name} is ${bytes.length} bytes here, not ${r.bytes}: send it again` };
        if (typeof r.type !== "string") return { refused: `${name}: a file named by its sha256 says its type` };
        if (r.type === "application/pdf") { out.push({ name: r.name, type: "application/pdf", data: bytesToB64(bytes) }); continue; }
        const text = refText(bytes);
        if (text === null) return { refused: `${name} was sent as ${r.type} but is not text: send it again` };
        out.push({ name: r.name, type: r.type, text });
    }
    return { files: out };
}

/** A referenced file's bytes as text, or null when they are not: the test a picked file meets (attached-files.ts
 *  `decodeTextFile`), UTF-8 that decodes with `fatal` and holds no NUL byte. */
function refText(bytes: Uint8Array): string | null {
    if (bytes.includes(0)) return null;
    try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return null; }
}

/** One message's text, on a chat this worker hosts. Long enough for a pasted document, short of a denial of service. */
const CHAT_TEXT_MAX = 100_000;
/**
 * What a resumed session LOSES, in words a person and a model both read. Never empty: something is always dropped,
 * because the new page is a different document.
 *
 * It is a list rather than prose so the model's transcript and the log's divider cannot disagree about it, and it
 * lives beside the command because the command is what causes the loss.
 */
export const RESUME_DROPS = [
    "live references to elements on the old page",
    "the page's state object",
    "cached fetches",
    "tools a page script defined (functions cannot be stored)",
    // The run's POLICIES are not in this list: they are kept with the session (sw-policies.ts) and listed in the
    // note's `kept`. Every other grant is per TAB, not per page: the ledger (`fetchConsent`, sw-consent.ts) is keyed
    // by tab id and survives navigation within it, and is dropped only when the tab closes. A resume is only offered once its tab HAS closed, so this
    // is true of every resume — but the sentence says what the code does, because "per page" would be wrong the day
    // somebody offers a resume onto the same tab.
    "approval grants other than the run's policies (consent belongs to the tab it was given in, and is asked again)",
] as const;

/** How many events one backfill page carries, whatever a client asks for. A page holds screenshots, so this is a
 *  size decision wearing a count: forty events of a DOM run is nothing and forty screenshots is tens of megabytes,
 *  which is why a client pages rather than asking for a session. */
const BACKFILL_PAGE = 40;

/** A system prompt set at `chat.start`. */
const CHAT_SYSTEM_MAX = 20_000;

const fail = (code: CommandError["code"], message: string): CommandResult<any> => ({ ok: false, error: { code, message } });
const ok = <T extends CommandType>(data: any): CommandResult<T> => ({ ok: true, data });

const isSessionId = (v: unknown): v is SessionId => !!v && typeof (v as SessionId).runtime === "string" && typeof (v as SessionId).hash === "string";

/** The command handler for one runtime. */
export function createCommandHandler(deps: CommandDeps): (command: Command, from?: CommandFrom) => Promise<CommandResult<CommandType>> {
    /** The session a command names, when it is this runtime's and the index holds it. */
    const session = (c: { session?: unknown }): { id: SessionId; error?: undefined } | { id?: undefined; error: CommandResult<any> } => {
        if (!isSessionId(c.session)) return { error: fail("invalid", "a session id is required") };
        if (!ours(c.session.runtime) || !deps.index.get(c.session.hash)) return { error: fail("not-found", "no such session on this browser") };
        return { id: c.session };
    };
    /** Is this command addressed to us? By the id we report, or by one we still answer to. */
    const ours = (id: unknown): boolean => (deps.ownsRuntime ? deps.ownsRuntime(id) : id === deps.runtime);
    const ownRuntime = (c: { runtime?: unknown }): CommandResult<any> | null =>
        ours(c.runtime) ? null : fail("not-found", "no such runtime here");
    /** A run held with NO tab is filed under a sentinel id no tab has (no-tab.ts): a command that addresses the tab
     *  itself (a highlight, a screenshot) is refused before the send, as for a closed tab. A turn is the worker's to route. */
    const noPage = (tabId: number): CommandResult<any> | null => (tabId < 0 ? fail("unavailable", "this session's run has no tab") : null);
    /** The tab a session is bound to, or an error saying why there is none. */
    const tabOf = (hash: string): { tabId: number; error?: undefined } | { tabId?: undefined; error: CommandResult<any> } => {
        const b = deps.index.binding(hash);
        if (b?.tabId != null) return { tabId: b.tabId };
        // The index names no tab for a run the worker holds with none, or one brought to a tab since: the worker's record says.
        const held = deps.workerTab?.(hash);
        return held != null ? { tabId: held } : { error: fail("unavailable", "the tab this session ran on is closed") };
    };
    /**
     * Is this session a chat with no page behind it, and therefore this worker's to answer?
     *
     * `hostsChat` reads the worker's MEMORY, which an MV3 eviction empties. A saved chat that survives one is still
     * pageless, and routing on memory sent its next message down the run paths, which end at a tab it never had: the
     * person was told the tab this session ran on is closed, about a session that never had a tab. The index knows
     * what it is, and `sendChat` rehydrates from storage, so the KIND is what decides and memory is only the fast
     * path.
     */
    const pagelessChat = (hash: string): boolean => {
        if (deps.hostsChat(hash)) return true;
        const summary = deps.index.get(hash);
        return !!summary && summary.kind === "chat" && !summary.page;
    };

    /**
     * The tab an `AgentTarget` names: one that is open, or a new one at a url. Shared by `agent.start` and
     * `session.resume`, which ask the same question — resuming on another page IS a navigation, so it picks a target
     * the way starting does.
     */
    const resolveTarget = async (target: { kind?: unknown; tabId?: unknown; url?: unknown } | undefined): Promise<{ tabId: number; url: string; error?: undefined } | { tabId?: undefined; url?: undefined; error: CommandResult<any> }> => {
        if (target?.kind === "tab") {
            if (typeof target.tabId !== "number") return { error: fail("invalid", "a tab target needs a tab id") };
            const tab = await deps.getTab(target.tabId);
            if (!tab) return { error: fail("not-found", "no such tab") };
            // The extension's content script does not run on the browser's own pages, so a run there could
            // never see anything. Refused here rather than started and left waiting for a page that cannot answer.
            if (!/^https?:/i.test(tab.url)) return { error: fail("forbidden", "the extension cannot run on that page") };
            return { tabId: target.tabId, url: tab.url };
        }
        if (target?.kind === "blank") {
            // The client's own URL, else this browser's configured start page, else the published empty page. There is
            // no "none" case: a blank target used to be REFUSED when neither was set, which is a dead end you reach by
            // choosing the obvious option, and the UI could not know it was offering one.
            const url = (typeof target.url === "string" && target.url.trim()) || deps.startPage() || AGENT_START_PAGE;
            if (!/^https?:\/\//i.test(url)) return { error: fail("invalid", "a start page must be an http(s) url") };
            // The url is carried back rather than read off the tab afterwards: a tab this call just opened may not
            // be reportable yet, and the page a resume landed on is the one that was asked for either way.
            try { return { tabId: await deps.openTab(url), url }; }
            // The inner message already says WHY (tab-ready.ts) and names the origin where that is the point, so this
            // says only where it was trying to go — repeating the URL twice in one sentence reads as a stack trace.
            catch (err) { return { error: fail("failed", `could not start on ${url} — ${(err as Error)?.message || err}`) }; }
        }
        if (target?.kind === "headless") return { error: fail("unsupported", "this browser has no headless runtime") };
        return { error: fail("invalid", "a run needs a target: a tab, or a blank tab") };
    };

    /** Relay to the session's page; a page with nothing listening, or no answer, is unavailable. */
    const viaPage = async (hash: string, action: "send" | "cancel" | "continue", body: { text?: string; images?: string[]; files?: SentFile[]; elementContext?: unknown; maxSteps?: number; asIs?: string[] } = {}, origin?: PromptOrigin): Promise<PageOutcome | CommandResult<any>> => {
        const t = tabOf(hash);
        if (t.error) return t.error;
        try {
            const outcome = await deps.toPage(t.tabId, action, { hash, ...body }, origin);
            if (outcome === "no-answer") return fail("unavailable", "the page this session runs on did not answer; it may still be loading");
            return outcome;
        } catch (e) {
            // A worker-built run's turn refused its images before anything was sent (vision not known, no reader).
            if (e instanceof ImagesRefused) return fail("unsupported", e.message);
            // Its files were refused (a PDF to a run a page built, one that would not read): said, never "unavailable".
            if (e instanceof FilesRefused) return fail("invalid", e.message);
            // Privacy mode covers its tab (gate 9): the person's own switch is the reason, named, never "not reachable".
            if (e instanceof PlacementRefused) return fail("forbidden", e.message);
            // The secrets it is scrubbed against could not be read (ruling 44): held, with the reason.
            if (e instanceof TurnUnreadable) return fail("unavailable", e.message);
            return fail("unavailable", "the page this session ran on is not reachable (reloaded, or the extension cannot run there)");
        }
    };

    /**
     * Write the session's resume divider, on a page (`url`) or with none.
     * @param hash the session
     * @param summary its row as it was before the resume, for the page it left and how long it sat
     * @param tabId the tab it is on now; absent for a resume with no tab
     * @param url the page it is on now; absent for a resume with no tab
     * @param python what its Python namespace kept (`deps.pythonState`); absent when the run has none
     */
    const noteResume = (hash: string, summary: SessionSummary, tabId?: number, url?: string, python?: SessionResumedPython): void => {
        const at = deps.now();
        const kept = deps.runPolicyLabels?.(hash) ?? [];
        // An archive took its run policies (POLICIES.md, "Scopes"): said here, never silent.
        const lost = deps.archivedPolicyLoss?.(hash);
        const dropped: string[] = [...RESUME_DROPS, ...(lost ? [`its run policies, removed when the session was archived (${new Date(lost.at).toISOString()}): ${lost.labels.join("; ")}`] : [])];
        deps.noteResumed(hash, tabId, {
            // ONE resume, not one session: the index de-duplicates a note by its id, because two surfaces can
            // report the same resume, and a session resumed twice would otherwise show one divider for both.
            id: `${hash}-r${at}`,
            ...(url ? { url } : {}),
            ...(summary.page?.url ? { fromUrl: summary.page.url } : {}),
            afterMs: Math.max(0, at - summary.lastTs),
            dropped,
            ...(kept.length ? { kept } : {}),
            ...(python ? { python } : {}),
        });
    };

    const handlers: { [T in CommandType]?: (c: Extract<Command, { type: T }>, from: CommandFrom) => Promise<CommandResult<T>> } = {
        /**
         * A page of a session's events, for a client whose subscription came back `truncated`.
         *
         * Locally this is never needed — the index serves a subscription from its ring and the store in-process —
         * so it exists for a client on the other side of a relay, whose ring is short and whose session may be from
         * last Tuesday. Answering it here anyway is what keeps the two paths honest: a local client can exercise
         * the same command a phone will.
         */
        "session.backfill": async (c) => {
            const s = session(c);
            if (s.error) return s.error;
            if (!deps.storedEvents) return fail("unsupported", "this browser keeps no history to page through");
            const limit = c.limit == null ? BACKFILL_PAGE : Math.min(Math.max(1, Math.floor(c.limit)), BACKFILL_PAGE);
            if (c.before != null && (!Number.isInteger(c.before) || c.before < 0)) return fail("invalid", "before must be a position in this session's history");
            // TWO HISTORIES, PAGED THE SAME WAY. A session this runtime KEEPS is read from the store. One it does not
            // keep was never written anywhere, so its only copy is the index's ring — which is still a history, just
            // one that starts wherever it has been trimmed back to. Serving it is what lets a phone that joined a run
            // late read its start at all; answering an empty page, as this did, threw away events the runtime held.
            const kept = !!deps.index.get(s.id.hash)?.saved;
            // Never null for a session that got this far: `session(c)` refused one the index is not holding.
            const held = deps.index.heldEvents(s.id.hash);
            const all = kept ? await deps.storedEvents(s.id.hash) : (held?.events ?? []);
            // WHERE `all[0]` SITS IN THE SESSION, which is not 0 whenever what we hold is a SUFFIX of the history. The
            // ring says so itself. The store does not: it holds every event written since the session was saved, so
            // its first is as far from the start as the session had already got — `seen - stored`, which is 0 for the
            // ordinary session saved from its first event and positive for one saved late or evicted from since.
            const base = kept ? Math.max(0, (held?.seen ?? all.length) - all.length) : (held?.from ?? 0);
            // A position past the end is not an error: a client that asked before the runtime had written its
            // newest events would otherwise be refused for being early rather than given the page it asked for.
            const end = c.before == null ? base + all.length : Math.min(Math.max(c.before, base), base + all.length);
            const from = Math.max(base, end - limit);
            return ok({
                session: s.id,
                epoch: deps.index.epochOf(s.id.hash),
                events: all.slice(from - base, end - base),
                from,
                // `more` says another page exists BELOW this one. `truncated` says one does not and never will,
                // which is a different sentence and the one a reader has to be told: this page reaches the bottom of
                // what is held and the session began before it. Only an unkept session can be in that position, and
                // only once its ring has been trimmed; the store holds a kept one from 0, so `base` is 0 there.
                more: from > base,
                truncated: from === base && base > 0,
            });
        },

        // What a transport cannot answer. A hub carries identity and liveness and deliberately nothing else, so a
        // client that reached this runtime over one asks the runtime itself — over the same authenticated channel as
        // every other command, which is what makes the answer worth anything.
        "runtime.info": async (c) => ownRuntime(c) ?? ok({ ...deps.describe(), nowMs: deps.now() }),

        "tabs.list": async (c) => {
            const not = ownRuntime(c);
            if (not) return not;
            const [got, groups] = await Promise.all([deps.listTabs(), deps.listTabGroups?.().catch(() => []) ?? []]);
            const { tabs, withheld = 0 } = Array.isArray(got) ? { tabs: got } : got;
            return ok({ tabs, ...(groups.length ? { groups } : {}), ...(withheld > 0 ? { withheld } : {}) });
        },

        "sessions.list": async (c) => {
            const not = ownRuntime(c);
            if (not) return not;
            return ok(await listPage(c.before, c.limit, c.archived, undefined));
        },

        "sessions.search": async (c) => {
            const not = ownRuntime(c);
            if (not) return not;
            if (typeof c.query !== "string" || !c.query.trim()) return fail("invalid", "a search needs words to look for");
            return ok(await listPage(c.before, c.limit, undefined, c.query.trim().slice(0, 200)));
        },

        "session.unarchive": async (c) => {
            const id = c.session;
            if (!id || typeof id.hash !== "string" || !(deps.ownsRuntime ?? ((r) => r === deps.runtime))(id.runtime)) return fail("not-found", "no such session on this runtime");
            const session = { runtime: deps.runtime, hash: id.hash };
            if (deps.index.get(id.hash)) return ok({ session });   // already live
            if (!deps.unarchive) return fail("unsupported", "this runtime keeps no archive");
            return (await deps.unarchive(id.hash)) ? ok({ session }) : fail("not-found", "no such session in the archive");
        },

        // An unreachable backend is an empty list, not a failure: the picker then offers the default, which is what
        // a start command would use anyway, rather than an error in a box someone opened to type into.
        "models.list": async (c) => {
            const not = ownRuntime(c);
            if (not) return not;
            const got = await deps.listModels().catch(() => [] as ModelChoice[]);
            return ok(Array.isArray(got) ? { models: got } : got);
        },

        "storage.stats": async (c) => {
            const not = ownRuntime(c);
            if (not) return not;
            if (!deps.storageReport) return fail("unsupported", "this runtime saves no sessions");
            return ok(await deps.storageReport());
        },

        // A chat with no page behind it, hosted by the worker (sw-chat.ts). It answers as soon as the first turn is
        // UNDER WAY rather than when it finishes, so the client subscribes and watches the answer arrive; a chat that
        // only existed once the model had replied would leave the person's own message nowhere for half a minute.
        // A run on a tab. It goes through the page's own start path (the one the HUD composer uses), so a run
        // started from the chat page is a genuine session of that tab, built by the page's toolset, rather than a
        // second way of starting a run that would drift from the first.
        "agent.start": async (c, from) => {
            const bad = ownRuntime(c);
            if (bad) return bad;
            if (c.lineage) return fail("unsupported", "this browser does not start subagents yet");
            const task = typeof c.task === "string" ? c.task : "";
            const images = Array.isArray(c.images) ? c.images.filter((i): i is string => typeof i === "string" && i.startsWith("data:image/")) : [];
            const att = checkedFiles(c.files, "agent", deps.heldFile);
            if (att.error) return att.error;
            if (!task.trim() && !images.length && !att.files) return fail("invalid", "a run needs a task, an image or a file");
            const tooMany = imagesRefusal(images.length);
            if (tooMany) return fail("invalid", tooMany);
            if (task.length > CHAT_TEXT_MAX) return fail("invalid", "that task is too long");
            if (c.maxSteps != null && (!Number.isInteger(c.maxSteps) || c.maxSteps <= 0)) return fail("invalid", "maxSteps must be a positive whole number");
            const opts = {
                task, ...(images.length ? { images } : {}), ...(att.files ? { files: att.files } : {}),
                ...(c.model ? { model: c.model } : {}),
                ...(c.maxSteps != null ? { maxSteps: c.maxSteps } : {}),
                ...(c.vision === true ? { vision: true as const } : {}),
                ...(c.stream === true ? { stream: true as const } : {}),
                ...(commandAsIs(c.asIs, from) ? { asIs: commandAsIs(c.asIs, from) } : {}),
            };
            let r: Awaited<ReturnType<CommandDeps["startAgent"]>>;
            // No tab: nothing to resolve, and nothing opened (TABLESS_RUN.md).
            if ((c.target as { kind?: unknown } | undefined)?.kind === "detached") {
                if (!deps.startDetached) return fail("unsupported", "this runtime cannot start a run with no tab");
                r = await deps.startDetached(opts, commandOrigin(from, c.ui));
            } else {
                const t = await resolveTarget(c.target as { kind?: unknown; tabId?: unknown; url?: unknown } | undefined);
                if (t.error) return t.error;
                r = await deps.startAgent(t.tabId, opts, commandOrigin(from, c.ui));
            }
            if (r.outcome === "started" && r.hash) {
                if (!c.ephemeral) deps.keepSession(r.hash);
                return ok({ session: { runtime: deps.runtime, hash: r.hash } });
            }
            // The page answered that it started nothing, or never answered at all. A run that started anyway would
            // still appear in the index, so this says what is known rather than inventing a session id.
            // A run whose pasted images may not be sent is refused before it starts, with the same sentence as a chat.
            if (r.error?.includes(VISION_UNKNOWN_REFUSAL)) return fail("unsupported", VISION_UNKNOWN_REFUSAL);
            if (r.error) return fail("failed", r.error);
            if (r.outcome === "none") return fail("failed", "the page did not start a run");
            return fail("unavailable", "the page did not answer; it may still be loading, or the extension cannot run there");
        },

        /**
         * Pick a saved session up on another page. From the agent's side this is a NAVIGATION — everything in its
         * context describes the page it last ran on — so it names a target the way `agent.start` does and the model
         * is told, in its own transcript, what no longer holds.
         *
         * It does not take a turn. Resuming makes the session live on that page; the person's next `session.send`
         * is the turn, which is also why a resume of something already running is a conflict rather than a no-op.
         */
        "session.resume": async (c) => {
            // An archived session resumes like any other: brought back into the live store first, since everything
            // after this (its history, its page, its events) is read from there.
            if (c.session && typeof c.session.hash === "string" && !deps.index.get(c.session.hash) && deps.unarchive) {
                await deps.unarchive(c.session.hash).catch(() => false);
            }
            const s = session(c);
            if (s.error) return s.error;
            const summary = deps.index.get(s.id.hash)!;
            // A chat with no page is already this worker's, wherever it is: its next message rehydrates it. Giving
            // it a tab would not make it more resumable, it would give it a page it does not use.
            if (pagelessChat(s.id.hash)) return fail("unsupported", "a chat with no page resumes on its next message; it needs no tab");
            if (summary.status === "running" || summary.status === "waiting") return fail("conflict", "that session is still going; it does not need resuming");
            // DETACH (TABLESS_RUN.md, "As built, part 5"): only the page chip's "No tab" row sets `fromTab`, so a plain detached
            // resume from a stale row never pulls a run off the tab it is on (that still answers `conflict`, below).
            const target = c.target as { kind?: unknown; fromTab?: unknown } | undefined;
            if (target?.kind === "detached" && target.fromTab === true && deps.detachFromTab) {
                const d = await deps.detachFromTab(s.id.hash);
                if (d === "detached") return ok({ session: s.id });
                if (d !== "not-held") return fail("conflict", d.refused);
            }
            if (!summary.saved) return fail("not-found", "that session was not saved, so there is nothing to continue from");
            const history = await deps.history(s.id.hash);
            if (!history) return fail("not-found", "this browser kept no history for that session");
            if (history.kind !== "agent") return fail("unsupported", "only a run resumes onto a page");
            if (!history.payload) return fail("not-found", "that session was saved before this browser kept enough to continue a run");
            // Same rule as a continue's budget, and refused rather than rounded for the same reason: a caller that
            // meant 50 and sent "50" should hear about it instead of silently getting the run's old cap back.
            if (c.maxSteps != null && (!Number.isInteger(c.maxSteps) || c.maxSteps < 1 || c.maxSteps > MAX_CONTINUE_STEPS))
                return fail("invalid", `maxSteps must be a whole number of steps, 1 to ${MAX_CONTINUE_STEPS}`);
            // The budget rides in on the payload the page is handed, so the run comes back already holding it.
            const resumed = c.maxSteps != null && history.payload
                ? { ...history, payload: { ...history.payload, maxSteps: c.maxSteps } }
                : history;

            // NO TAB (TABLESS_RUN.md, "Resuming with no page"): nothing to resolve or open, and nothing adopted. The run is
            // held with no tab, as a closed tab leaves one, and the person's next message is its turn.
            if ((c.target as { kind?: unknown } | undefined)?.kind === "detached") {
                if (!deps.resumeDetached) return fail("unsupported", "this runtime cannot resume a session with no tab");
                // The page it was last on is the row's, as the divider says (`noteResume`): the payload's `pageUrl` is the
                // page it STARTED on, and a resume of a saved session onto a tab does not move it.
                const python = await deps.pythonState?.(s.id.hash, resumed).catch(() => undefined);
                const held = await deps.resumeDetached(s.id.hash, resumed, summary.page?.url, python);
                if (held === "on-tab") return fail("conflict", "that session is on a tab; bring it to another tab instead");
                if (held !== "held") return fail("failed", "this browser could not hold that session with no tab");
                noteResume(s.id.hash, summary, undefined, undefined, python);
                if (c.maxSteps != null) {
                    const carried = await viaPage(s.id.hash, "continue", { maxSteps: c.maxSteps });
                    if (typeof carried !== "string") return carried;
                    if (carried !== "continued" && carried !== "busy") return fail("failed", "the run is held with no tab but did not start; press Continue");
                }
                return ok({ session: s.id, ...(c.maxSteps != null ? { maxSteps: c.maxSteps } : {}) });
            }
            const t = await resolveTarget(c.target as { kind?: unknown; tabId?: unknown; url?: unknown } | undefined);
            if (t.error) return t.error;

            let outcome: PageOutcome | "adopted";
            try { outcome = await deps.adoptSession(t.tabId, s.id.hash, resumed); }
            catch { return fail("unavailable", "that page is not reachable; the extension may not run there"); }
            if (outcome !== "adopted") {
                if (outcome === "no-answer") return fail("unavailable", "that page did not answer; it may still be loading");
                if (outcome === "busy") return fail("conflict", "the session is running: wait for its turn to end, or stop it, then resume it");
                return fail("failed", "that page did not take the session");
            }
            // Only once the page holds it: a note about a resume that did not happen would be a lie in the place a
            // reader trusts (the divider and the exports; the model does not read the note).
            noteResume(s.id.hash, summary, t.tabId, t.url, await deps.pythonState?.(s.id.hash, resumed).catch(() => undefined));
            // AND CARRY IT ON, when a budget said to. The page holds the run again by here, so this is the ordinary
            // continue — the same call the button makes, made for you. A refusal after the adopt is reported as
            // itself: the run IS back on a page, which is half of what was asked for and not worth undoing, and a
            // reader who is told "resume failed" would go looking for a run that is sitting there waiting.
            if (c.maxSteps != null) {
                const carried = await viaPage(s.id.hash, "continue", { maxSteps: c.maxSteps });
                if (typeof carried !== "string") return carried;
                if (carried !== "continued" && carried !== "busy")
                    return fail("failed", "the run is back on that page but did not start; press Continue");
            }
            return ok({ session: s.id, ...(c.maxSteps != null ? { maxSteps: c.maxSteps } : {}) });
        },

        "chat.start": async (c, from) => {
            const bad = ownRuntime(c);
            if (bad) return bad;
            const text = typeof c.text === "string" ? c.text : "";
            const images = Array.isArray(c.images) ? c.images.filter((i): i is string => typeof i === "string" && i.startsWith("data:image/")) : [];
            const att = checkedFiles(c.files, "chat", deps.heldFile);
            if (att.error) return att.error;
            if (!text.trim() && !images.length && !att.files) return fail("invalid", "a chat needs a message, an image or a file");
            const tooMany = imagesRefusal(images.length);
            if (tooMany) return fail("invalid", tooMany);
            if (text.length > CHAT_TEXT_MAX) return fail("invalid", "that message is too long");
            if (c.system != null && typeof c.system !== "string") return fail("invalid", "a system prompt must be text");
            if (typeof c.system === "string" && c.system.length > CHAT_SYSTEM_MAX) return fail("invalid", "that system prompt is too long");
            if (c.model != null && typeof c.model !== "string") return fail("invalid", "a model must be named as text");
            if (c.think != null && typeof c.think !== "boolean") return fail("invalid", "think must be true, false or absent");
            try {
                const hash = await deps.startChat({
                    text, ...(images.length ? { images } : {}), ...(att.files ? { files: att.files } : {}),
                    ...(c.model ? { model: c.model } : {}),
                    ...(typeof c.system === "string" && c.system ? { system: c.system } : {}),
                    ...(c.think != null ? { think: c.think } : {}),
                    ...(c.ephemeral ? { ephemeral: true } : {}),
                    ...(c.vision === true ? { vision: true as const } : {}),
                    ...(commandAsIs(c.asIs, from) ? { asIs: commandAsIs(c.asIs, from) } : {}),
                });
                // "Sessions started by a command are saved unless `ephemeral`" (SESSION_CONTRACT.md §Commands).
                if (!c.ephemeral) deps.keepSession(hash);
                return ok({ session: { runtime: deps.runtime, hash } });
            } catch (err) {
                if (err instanceof ImagesRefused) return fail("unsupported", err.message);
                if (err instanceof FilesRefused) return fail("invalid", err.message);
                if (err instanceof TurnUnreadable) return fail("unavailable", err.message);
                return fail("failed", (err as Error)?.message || String(err));
            }
        },

        "session.send": async (c, from) => {
            const s = session(c);
            if (s.error) return s.error;
            const text = typeof c.text === "string" ? c.text : "";
            const images = Array.isArray(c.images) ? c.images.filter((i): i is string => typeof i === "string" && i.startsWith("data:image/")) : [];
            const att = checkedFiles(c.files, pagelessChat(s.id.hash) ? "chat" : "agent", deps.heldFile);
            if (att.error) return att.error;
            if (!text.trim() && !images.length && !att.files && !c.elementContext) return fail("invalid", "a message needs text, an image, a file or an element");
            const tooMany = imagesRefusal(images.length);
            if (tooMany) return fail("invalid", tooMany);
            // A chat this worker hosts has no tab to relay to, and no loop to steer: the message is simply its next
            // turn. Checked BEFORE the run paths, which both end at a tab this session does not have.
            if (pagelessChat(s.id.hash)) {
                if (text.length > CHAT_TEXT_MAX) return fail("invalid", "that message is too long");
                let outcome: "turn" | "busy" | "not-found";
                const asIs = commandAsIs(c.asIs, from);
                try { outcome = await (asIs ? deps.sendChat(s.id.hash, text, images, att.files, c.vision === true ? true : undefined, asIs) : c.vision === true ? deps.sendChat(s.id.hash, text, images, att.files, true) : deps.sendChat(s.id.hash, text, images, att.files)); } catch (err) {
                    if (err instanceof ImagesRefused) return fail("unsupported", err.message);
                    if (err instanceof FilesRefused) return fail("invalid", err.message);
                    if (err instanceof TurnUnreadable) return fail("unavailable", err.message);
                    throw err;
                }
                if (outcome === "turn") return ok({ mode: "turn" });
                if (outcome === "busy") return fail("conflict", "the chat is still answering the last message");
                return fail("not-found", "this browser no longer holds that chat");
            }
            const status = deps.index.get(s.id.hash)!.status;
            const running = status === "running" || status === "waiting";
            // A background loop that is running takes the steer directly: the page's handle may be gone (the run
            // navigated), and the inbox is the same one the handle's `say` reaches.
            if (running && !images.length && !att.files && !c.elementContext) {
                if (text.length > STEER_TEXT_MAX) return fail("invalid", "that message is too long to steer with");
                const asIs = commandAsIs(c.asIs, from);
                try { if (await (asIs ? deps.steer(s.id.hash, text, commandOrigin(from, c.ui), asIs) : deps.steer(s.id.hash, text, commandOrigin(from, c.ui)))) return ok({ mode: "steer" }); } catch (err) {
                    if (err instanceof TurnUnreadable) return fail("unavailable", err.message);
                    throw err;
                }
            }
            const sendAsIs = commandAsIs(c.asIs, from);
            const r = await viaPage(s.id.hash, "send", { text, ...(images.length ? { images } : {}), ...(att.files ? { files: att.files } : {}), ...(c.elementContext ? { elementContext: c.elementContext } : {}), ...(sendAsIs ? { asIs: sendAsIs } : {}) }, commandOrigin(from, c.ui));
            if (typeof r !== "string") return r;
            if (r === "steer" || r === "turn") return ok({ mode: r });
            return fail("not-found", "the page no longer holds this session (it was reloaded, or the session was never resumable)");
        },

        "session.model": async (c) => {
            const s = session(c);
            if (s.error) return s.error;
            const model = typeof c.model === "string" ? c.model.trim() : "";
            if (!model) return fail("invalid", "model must be a model id");
            const refused = await deps.checkModel(model).catch((e: Error) => `could not check the model: ${e?.message || e}`);
            if (refused) return fail("invalid", refused);
            let applies: "next-step" | "next-turn";
            if (pagelessChat(s.id.hash)) {
                if (!(await deps.setChatModel(s.id.hash, model))) return fail("not-found", "this browser no longer holds that chat");
                applies = "next-turn";
            } else {
                const run = deps.setRunModel(s.id.hash, model);
                // A run whose loop is in a page, or a page's own chat: its model is the page script's, and changing
                // it from here would be one party overriding another's code.
                if (!run) return fail("unsupported", "this session's model belongs to the page that runs it");
                applies = run === "running" ? "next-step" : "next-turn";
            }
            deps.remodel(s.id.hash, model);
            return ok({ model, applies });
        },

        "session.cancel": async (c) => {
            const s = session(c);
            if (s.error) return s.error;
            // Same routing as `session.send`: a pageless chat is this worker's, and one it has forgotten has no turn
            // in flight to cancel. Falling through would ask a tab it never had.
            if (pagelessChat(s.id.hash)) {
                if (deps.cancelChat(s.id.hash)) return ok({});
                return fail("conflict", "the session is not running");
            }
            if (deps.cancelRun(s.id.hash)) return ok({});
            const status = deps.index.get(s.id.hash)!.status;
            if (status !== "running" && status !== "waiting") return fail("conflict", "the session is not running");
            const r = await viaPage(s.id.hash, "cancel");
            if (typeof r !== "string") return r;
            return r === "cancelled" ? ok({}) : fail("not-found", "the page no longer holds this run");
        },

        "session.continue": async (c) => {
            const s = session(c);
            if (s.error) return s.error;
            if (deps.index.get(s.id.hash)!.status !== "capped") return fail("conflict", "only a run that stopped at its step limit can be continued");
            // A budget is optional, and a bad one is refused rather than rounded: a caller that meant 50 and sent
            // "50" should hear about it, not silently get the run's old cap back.
            if (c.maxSteps != null && (!Number.isInteger(c.maxSteps) || c.maxSteps < 1 || c.maxSteps > MAX_CONTINUE_STEPS))
                return fail("invalid", `maxSteps must be a whole number of steps, 1 to ${MAX_CONTINUE_STEPS}`);
            const r = await viaPage(s.id.hash, "continue", c.maxSteps != null ? { maxSteps: c.maxSteps } : {});
            if (typeof r !== "string") return r;
            if (r === "continued") return ok(c.maxSteps != null ? { maxSteps: c.maxSteps } : {});
            if (r === "busy") return fail("conflict", "the run is already going again");
            return fail("not-found", "the page no longer holds this run (reloaded or navigated away)");
        },

        "session.delete": async (c) => {
            const s = session(c);
            if (s.error) return s.error;
            const status = deps.index.get(s.id.hash)!.status;
            if (status === "running" || status === "waiting") return fail("conflict", "stop the session before deleting it");
            await deps.forgetStored(s.id.hash);
            deps.removeFromIndex(s.id);
            return ok({});
        },

        // This browser's own pages only: a hub device is not the person at the machine, and Stop frees this machine's memory.
        "session.release": async (c, from) => {
            if (from.via !== "this browser") return fail("forbidden", "only this browser's own pages may release a run");
            const s = session(c);
            if (s.error) return s.error;
            if (!deps.releaseRun) return fail("unsupported", "this runtime holds no run to release");
            const status = deps.index.get(s.id.hash)!.status;
            if (status === "running" || status === "waiting") return fail("conflict", "a turn is running: stop it first");
            return (await deps.releaseRun(s.id.hash)) ? ok({}) : fail("conflict", "a turn is running: stop it first");
        },

        "session.pin": async (c) => {
            const s = session(c);
            if (s.error) return s.error;
            if (typeof c.pinned !== "boolean") return fail("invalid", "pinned must be true or false");
            const was = !!deps.index.get(s.id.hash)!.pinned;
            if (c.pinned && !was && deps.index.pinnedCount() >= MAX_PINNED) return fail("conflict", `at most ${MAX_PINNED} sessions can be pinned; unpin one first`);
            // Pinning what is already pinned succeeds and changes nothing: two devices pinning the same session
            // both asked for the state it is in.
            if (c.pinned !== was) deps.pinSession(s.id.hash, c.pinned);
            return ok({});
        },

        "session.rename": async (c) => {
            const s = session(c);
            if (s.error) return s.error;
            if (typeof c.title !== "string") return fail("invalid", "title must be a string");
            const title = capTitle(c.title);
            deps.renameSession(s.id.hash, title || null);
            return ok({ title });
        },

        "approval.answer": async (c) => {
            const s = session(c);
            if (s.error) return s.error;
            if (!Number.isInteger(c.seq) || (c.decision !== "approve" && c.decision !== "deny")) return fail("invalid", "an answer needs the step's seq and approve or deny");
            const decision = c.decision === "approve"
                ? { approved: true as const, ...(c.persist ? { persist: true } : {}) }
                : { approved: false as const, ...(typeof c.feedback === "string" && c.feedback ? { feedback: c.feedback.slice(0, 2000) } : {}) };
            // A nested ask is answered by its id beside the seq; a malformed id resolves nothing, not the step's own gate.
            const key = approvalKey(s.id.hash, c.seq, c.ask);
            if (!key) return fail("invalid", "an ask id is a and 24 hex digits");
            return ok({ resolved: deps.resolveApproval(key, decision) });
        },

        "page.highlight": async (c) => {
            const s = session(c);
            if (s.error) return s.error;
            const ref = c.ref;
            const valid = ref === null
                || (typeof ref === "object" && ref != null && (typeof (ref as { selector?: unknown }).selector === "string" || typeof (ref as { token?: unknown }).token === "string"));
            if (!valid) return fail("invalid", "a highlight needs a selector, a token or null");
            const t = tabOf(s.id.hash);
            if (t.error) return t.error;
            const none = noPage(t.tabId);
            if (none) return none;
            deps.highlight(t.tabId, ref);
            return ok({});
        },

        "side.call": async (c) => {
            const bad = ownRuntime(c);
            if (bad) return bad;
            if (!["title", "summary", "explain"].includes(c.purpose)) return fail("invalid", "unknown side-call purpose");
            if (!Array.isArray(c.messages) || !c.messages.length || !c.messages.every(validMessage)) return fail("invalid", "messages must be system, user or assistant text");
            if (!Number.isFinite(c.maxTokens) || c.maxTokens <= 0) return fail("invalid", "maxTokens must be positive");
            if (c.schema != null && typeof c.schema !== "object") return fail("invalid", "schema must be an object");
            if (!deps.utilityConfigured()) return fail("unsupported", "no utility model is set on this browser");
            const sessionHash = isSessionId(c.session) && c.session.runtime === deps.runtime ? c.session.hash : undefined;
            try {
                if (c.purpose === "title" && sessionHash && deps.title) return ok({ content: (await deps.title(sessionHash, c.messages)) ?? "", usage: null });
                const r = await deps.sideCall({ messages: c.messages, ...(c.schema ? { schema: c.schema } : {}), maxTokens: Math.min(Math.floor(c.maxTokens), SIDE_CALL_MAX_TOKENS), ...(sessionHash ? { session: sessionHash } : {}) });
                let structured: unknown;
                if (c.schema) { try { structured = JSON.parse(r.content); } catch { /* the content is still returned */ } }
                return ok({ content: r.content, ...(structured !== undefined ? { structured } : {}), usage: r.usage ?? null });
            } catch (err) {
                return fail("failed", (err as Error)?.message || String(err));
            }
        },

        // What a person at the machine is LOOKING AT, so `drive` rather than `view`. Only a tab `tabs.list` would
        // have shown: a client can only have guessed any other id, and `forbidden` would confirm the tab exists.
        "policy.files": async (c, from) => {
            const s = session(c);
            if (s.error) return s.error;
            if (!deps.addFilesRule || !deps.removeFilesRule) return fail("unsupported", "this runtime keeps no hiding rules");
            if (c.op === "add") {
                if (c.effect !== "hide" && c.effect !== "show") return fail("invalid", "effect is hide or show");
                if (c.scope !== "session" && c.scope !== "global") return fail("invalid", "scope is session or global");
                if (typeof c.source !== "string") return fail("invalid", "source is a path or a glob");
                // A shown name's marker matches no stored file (`[REDACTED:X]` is a character class), so another device's
                // add would answer as if it worked; the sender decides, never a field of the command. The text names
                // neither the source nor the marker (SESSION_CONTRACT.md, `policy.files`; ruling 131).
                if (from.via !== "this browser" && holdsShownMarker(c.source)) return fail("invalid", "a source holding a masked name's marker is refused from another device: it would match no file");
                const r = deps.addFilesRule(s.id.hash, { effect: c.effect, source: c.source, scope: c.scope });
                return "refused" in r ? fail("invalid", r.refused) : ok(r);
            }
            if (c.op === "remove") {
                if (typeof c.id !== "string" || !c.id) return fail("invalid", "id names a rule");
                const r = deps.removeFilesRule(s.id.hash, c.id, c.confirm === true);
                if (r.removed) return ok({ removed: true });
                return r.why === "confirm" ? ok({ removed: false, confirm: { exposes: r.exposes ?? [] } }) : fail("not-found", "no such hiding rule in this session's view");
            }
            return fail("invalid", "op is add or remove");
        },

        "files.list": async (c, from) => {
            const s = session(c);
            if (s.error) return s.error;
            if (!deps.listFiles) return fail("unsupported", "this runtime lists no files");
            if (c.mount !== undefined && c.mount !== "files") return fail("unsupported", "the only mount listed is files");
            if (typeof c.path !== "string") return fail("invalid", "path is a directory under /files/, \"\" for the root");
            if (c.cursor !== undefined && typeof c.cursor !== "string") return fail("invalid", "the cursor is one this runtime gave");
            if (c.limit !== undefined && (typeof c.limit !== "number" || !Number.isInteger(c.limit) || c.limit < 1 || c.limit > 500)) return fail("invalid", "limit is a whole number from 1 to 500");
            let r;
            // The stored names and the deciding rules go to this browser's own pages only, never to a hub device: the
            // sender decides, never a field of the command (SESSION_CONTRACT.md, `files.list`).
            const detail = from.via === "this browser";
            try { r = await deps.listFiles(s.id.hash, c.path, { ...(c.cursor !== undefined ? { cursor: c.cursor } : {}), ...(c.limit !== undefined ? { limit: c.limit } : {}), ...(detail ? { detail } : {}) }); }
            catch { return fail("unavailable", "the session's files could not be read"); }
            if (!r || typeof r !== "object") return fail("unavailable", "the session's files could not be read");
            return "ok" in r ? ok(r.ok) : fail(r.fail, r.message);
        },

        "tab.focus": async (c) => {
            const bad = ownRuntime(c);
            if (bad) return bad;
            if (typeof c.tabId !== "number" || !Number.isInteger(c.tabId)) return fail("invalid", "a tab id is a whole number");
            const tab = await deps.getTab(c.tabId);
            if (!tab || !/^https?:/i.test(tab.url)) return fail("not-found", "no such tab");
            return (await deps.focusTab(c.tabId, tab.windowId)) ? ok({}) : fail("not-found", "that tab has closed");
        },

        "tab.screenshot": async (c) => {
            const bad = ownRuntime(c);
            if (bad) return bad;
            let tabId: number;
            const target = c.target as { tabId?: unknown; session?: unknown } | undefined;
            if (target && typeof target.tabId === "number") tabId = target.tabId;
            else if (target && target.session !== undefined) {
                const s = session({ session: target.session });
                if (s.error) return s.error;
                const t = tabOf(s.id.hash);
                if (t.error) return t.error;
                const none = noPage(t.tabId);
                if (none) return none;
                tabId = t.tabId;
            } else return fail("invalid", "a screenshot needs a tab or a session");
            const tab = await deps.getTab(tabId);
            if (!tab) return fail("not-found", "no such tab");
            // The browser can capture only what a window shows. Attaching the debugger to capture a background tab
            // would put a banner on someone's screen for a remote look, so that is not done on the quiet.
            if (!tab.active || tab.windowId == null) return fail("conflict", "that tab is not in front in its window, so it cannot be captured");
            const ceiling = Math.min(Number.isFinite(c.maxBytes) && (c.maxBytes as number) > 0 ? (c.maxBytes as number) : SCREENSHOT_MAX_BYTES, SCREENSHOT_MAX_BYTES);
            const attempts: { format: "png" | "jpeg"; quality?: number }[] = [{ format: "png" }, { format: "jpeg", quality: 80 }, { format: "jpeg", quality: 60 }, { format: "jpeg", quality: 40 }];
            for (const a of attempts) {
                let image: string | null;
                try { image = await deps.captureTab(tabId, a); }
                catch (err) { return fail("failed", (err as Error)?.message || String(err)); }
                if (image === null) return fail("conflict", "that tab is not in front in its window, so it cannot be captured");
                if (dataUrlBytes(image) > ceiling) continue;
                const size = imageSize(image);
                if (!size) return fail("failed", "the capture was not a readable image");
                return ok({ image, width: size.width, height: size.height, ts: deps.now() });
            }
            return fail("failed", `the screenshot does not fit in ${ceiling} bytes`);
        },
    };

    /**
     * One page of sessions, newest activity first, from the live index and the archive together. Each source is asked
     * for a page past `before`; the two are merged, a session in both (moved back and not yet re-archived) shown once
     * as its live row, and cut to the page. `more` when either source may hold another page.
     */
    async function listPage(before: number | undefined, limitIn: number | undefined, archived: boolean | undefined, query: string | undefined): Promise<{ sessions: ListedSession[]; more: boolean }> {
        const limit = Math.min(Math.max(1, Math.floor(limitIn ?? 40)), 200);
        const cut = before ?? Number.MAX_SAFE_INTEGER;
        const q = query?.toLowerCase();
        const shown = <T extends SessionSummary>(r: T): T => (deps.shownRow ? deps.shownRow(r) : r);
        // Searched as shown: a query matches the text a client is sent, so it never finds what the row withholds.
        const live: ListedSession[] = archived === true ? [] : deps.index.list().map(shown)
            .filter((s) => s.lastTs < cut)
            .flatMap((s) => {
                if (!q) return [s];
                const hit = [s.title, s.task, s.page?.title].find((t) => t?.toLowerCase().includes(q));
                if (!hit) return [];
                const at = hit.toLowerCase().indexOf(q);
                return [{ ...s, match: { snippet: `${hit.slice(0, at)}«${hit.slice(at, at + q.length)}»${hit.slice(at + q.length)}`.slice(0, 200) } }];
            });
        const fromArchive = archived === false || !deps.listArchived ? [] : await deps.listArchived({ before: cut, limit: limit + 1, ...(query ? { query } : {}) }).catch(() => []);
        const liveHashes = new Set(live.map((s) => s.id.hash));
        const arch: ListedSession[] = fromArchive.filter((r) => !liveHashes.has(r.summary.id.hash))
            .map((r) => shown({ ...r.summary, id: { runtime: deps.runtime, hash: r.summary.id.hash }, archived: true as const, ...(r.snippet ? { match: { snippet: r.snippet } } : {}) }));
        const all = [...live, ...arch].sort((a, b) => b.lastTs - a.lastTs);
        return { sessions: all.slice(0, limit), more: all.length > limit };
    }

    return async (command, from = THIS_BROWSER) => {
        const h = handlers[command.type] as ((c: Command, from: CommandFrom) => Promise<CommandResult<CommandType>>) | undefined;
        if (!h) return fail("unsupported", `${command.type} is not available on this browser yet`);
        return h(command, from);
    };
}

function validMessage(m: unknown): boolean {
    const msg = m as { role?: unknown; content?: unknown };
    return !!msg && (msg.role === "system" || msg.role === "user" || msg.role === "assistant") && typeof msg.content === "string";
}

/** The decoded size of a base64 data URL. */
export function dataUrlBytes(dataUrl: string): number {
    const i = dataUrl.indexOf(",");
    const b64 = i >= 0 ? dataUrl.slice(i + 1) : dataUrl;
    const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
    return Math.floor((b64.length * 3) / 4) - pad;
}

/** A PNG's or JPEG's pixel size, read from its header bytes; null for anything else. */
export function imageSize(dataUrl: string): { width: number; height: number } | null {
    const m = /^data:image\/(png|jpeg);base64,/.exec(dataUrl);
    if (!m) return null;
    let bytes: Uint8Array;
    try {
        const bin = atob(dataUrl.slice(m[0].length, m[0].length + 256 * 1024));   // a JPEG's frame header can sit behind large EXIF blocks
        bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    } catch { return null; }
    const u16 = (i: number): number => (bytes[i] << 8) | bytes[i + 1];
    if (m[1] === "png") {
        if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return null;
        const u32 = (i: number): number => ((bytes[i] << 24) >>> 0) + (bytes[i + 1] << 16) + (bytes[i + 2] << 8) + bytes[i + 3];
        return { width: u32(16), height: u32(20) };
    }
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    let i = 2;
    while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xff) return null;
        const marker = bytes[i + 1];
        // SOF0–SOF15 carry the frame size, except DHT (C4), JPG (C8) and DAC (CC).
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
            return { height: u16(i + 5), width: u16(i + 7) };
        }
        i += 2 + u16(i + 2);
    }
    return null;
}
