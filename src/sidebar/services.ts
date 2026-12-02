// THE SERVICES SEAM: what the shared session components need from whatever hosts them, as one injected object.
//
// The session views (agent runs, chat turns, output cells, code blocks, approvals, the composer) render in the
// in-page sidebar, the DevTools panel and the Commander HUD today, and in the chat page and a phone app next
// (docs/spec/CHAT_PAGE.md). They used to call `chrome.*` and `window.parent.postMessage` directly, which ties them
// to an extension frame. They call this instead, and each entry point installs an implementation: the extension
// frames install `services-ext.ts` (the same calls as before), the chat core installs one over a `SessionHost`.
//
// No `chrome` here, and nothing that imports it: a bundle without the extension must be able to include this file.
//
// Session identifiers are the session's KEY in this client (`Session.hash`): the bare hash for the sidebar's own
// sessions, `runtime:hash` in the chat page. An implementation that needs the bare hash takes it with `bareHash`.

import type { SentFile } from "../contract/contract-run";
import type { FileProgress } from "../session/session-host";
import type { SendOutcome } from "./drafts";

/** A small utility-model call the UI makes about a session: its title, a block summary, `explain` notes, an
 *  approval gloss. Mirrors the contract's `side.call`: the caller supplies the messages, the host always uses its
 *  utility profile. */
export interface SideCallRequest {
    purpose: "title" | "summary" | "explain";
    /** the session it is about (its key), for the request hint */
    session: string;
    messages: { role: string; content: string }[];
    schema?: object;
    maxTokens: number;
}
/** A side call's answer. `requestId` joins the call to the server's record of it on the event lane. */
export type SideCallResult = { ok: true; content: string; requestId?: string } | { ok: false; error: string };

/** A page element or canvas point the UI outlines on the session's page. `kind: "approve"` marks the target of an
 *  approval being considered. */
export type HighlightRef = { selector?: string; token?: string; kind?: "approve" } | null;

/** Everything the shared session components ask of their host. */
export interface SidebarServices {
    sideCall(req: SideCallRequest): Promise<SideCallResult>;
    /** Can a side call about this session be made here? The extension asks whether a utility model is set; a
     *  session host asks the session's runtime (its `sideCalls` capability). Read during render, so an
     *  implementation over signals keeps the caller subscribed. */
    sideCalls(session: string): boolean;
    /** Is there a Python bench to open a script in? Only the extension frames have one today. */
    bench: boolean;
    /** answer an approval gate by the pending step's `seq`. `feedback` is a sentence that reaches the MODEL on a
     *  denial — why it was refused, so the run can try something else instead of guessing at a bare no. Ignored on an
     *  approval, where there is nothing to explain. */
    /** Answer the gate of step `seq`, or the nested ask `ask` inside it. `files`: on approving a python_install card, the
     *  rows it showed, which the worker compares with the rows it froze (a surface that cannot carry them denies). */
    answerApproval(session: string, seq: number, decision: boolean, persist: boolean, feedback?: string, ask?: string, files?: import("../contract/contract-render").PkgRow[]): void;
    /** Answer a site's start card (docs/spec/SITE_ACCESS_SLICE3.md 1.1). Only the surfaces that may show the card have
     *  it: the HUD card, the overlay and the DevTools panel (Q7). Absent elsewhere, and the card is then not drawn. */
    answerStart?(requestId: string, decision: "allow" | "always" | "deny"): void;
    /** Add a program to `shellRevealsAllow`, as the person's own action on a card's "Always allow" (PROGRAM_MANIFEST.md,
     *  ruling 31); resolves once it is written. Only the extension's own frames have it: absent, the card draws the two
     *  answers only (the chat page and the phone). */
    revealsAllow?(program: string): Promise<void>;
    /** A message to a session: steers a running agent, or starts its next turn. Resolves when the host knows whether it
     *  was taken, so the composer can put the text back on a failure (drafts.ts); never rejects. `progress` hears how
     *  far each file's upload has got, on a surface that sends files ahead in chunks (the hub); others never call it. */
    sendToSession(session: string, text: string, images?: string[], files?: SentFile[], progress?: (p: FileProgress) => void, asIs?: string[]): Promise<SendOutcome>;
    /**
     * Scan a draft for the registered values a send would take out (`SCAN_TURN`, SECRET_HANDLES.md "What the person sees"):
     * `texts` is the typed words, then each text file's contents. Resolves with the worker's answer as it came (read it with
     * `readScan`), or null when this host cannot ask. ABSENT where the scan cannot be asked: the hub host, the web build and
     * the phone get no chip, since the worker that scrubs is this browser's. `scope` is the session's key, or a runtime's id
     * on the start page, so a host that holds several runtimes asks only for the one that is this browser's. Never rejects.
     */
    scanTurn?(texts: string[], scope: string): Promise<unknown>;
    /**
     * Does the runtime behind this session take text files with a message (`capabilities.attachFiles`)? A runtime
     * without it would IGNORE a `files` field and send the message without them, so the composer refuses a file
     * rather than send one there. Read during render, like `sideCalls`.
     */
    acceptsFiles(session: string): boolean;
    /** Does that runtime read a PDF sent with a message (`capabilities.attachPdf`)? Read during render. */
    acceptsPdf(session: string): boolean;
    cancelSession(session: string): void;
    /** continue a run stopped at its step cap, or retry a failed one. `maxSteps` is a budget chosen for this
     *  continuation; omitted keeps the run's own. A retry never carries one — it is the same turn again. */
    continueSession(session: string, maxSteps?: number): void;
    /**
     * Can a capped run be carried on FROM HERE? Continue reaches the page that still holds the run, so a run whose
     * tab has closed cannot take it — the runtime answers "the page no longer holds this run" and the press does
     * nothing. That run is resumed onto a new page instead, and offering both is offering the same thing twice with
     * only one of them able to work; the bolder of the two was the one that could not.
     *
     * The panel says yes: it is attached to the tab that holds the run. Read during render, like `sideCalls`.
     */
    canContinue(session: string): boolean;
    /**
     * The sessions this browser can bring to the tab this surface sits in ("bring a session here", MOVE_RUN.md): this
     * tab's site first. Only the HUD, which sits in a tab, has it.
     */
    bringable?(): Promise<{ hash: string; title: string; url: string; lastTs: number; held: boolean; running?: true }[]>;
    /** Bring one of {@link bringable} to this tab: moved when the runtime holds it, resumed here when it is saved. `queued` is
     *  the worker's sentence when the run's turn is running: it moves at its next step boundary, not now. */
    bringHere?(session: string): Promise<{ ok: true; queued?: string } | { error: string }>;
    /** Detach a run from the tab this surface sits in, so it goes on with no tab (DETACH_RUN, TABLESS_RUN.md): the person talks to
     *  it on the chat page after. `queued` is the worker's sentence when the run's turn is going: it detaches when the current step
     *  ends. Only the HUD, which sits in the run's own tab, has it. */
    detachRun?(session: string): Promise<{ ok: true; queued?: string } | { error: string }>;
    /**
     * Would the runtime still ACT on this session? Named for the fact rather than for one action, because two
     * controls depend on it and they fail differently: stopping is REFUSED ("the session is not running"), while
     * answering an approval is not refused at all — `approval.answer` resolves a gate the runtime no longer holds
     * and reports `resolved: false`, so the buttons sit there and silently do nothing, which is worse.
     *
     * Both are drawn from this client's own reduction of the event stream, and the runtime's index is the other
     * reducer over the same events. They disagree whenever a run dies without emitting a terminal event: the client
     * reduces to `pending` for ever while the index has settled. A control that cannot work should not be drawn.
     *
     * The panel says yes: its own stream IS the runtime's. Read during render, like `canContinue`.
     */
    stillLive(session: string): boolean;
    /**
     * Is this model resident on the runtime right now? `undefined` means NOT KNOWN, which is a third answer
     * and the common one: only a surface reading that box's `/api/ps` can tell, so a remote runtime and a
     * panel nobody opened both answer it.
     *
     * It is asked here rather than read from `model-status.ts` because that module reaches `chrome.*`, and
     * these views are the ones the chat page and a phone app reuse. What it buys is the difference between
     * "Waiting for the model…" and "Awakening…" while tens of GiB go into VRAM — the longest wait a run has
     * and the one that most looks like a hang. Never read `undefined` as "not loaded".
     */
    modelResident(session: string, model?: string | null): boolean | undefined;
    /** outline something on the session's page; `null` clears it. A host with no page does nothing. */
    highlight(ref: HighlightRef): void;
    /** show an image full-size */
    openLightbox(src: string): void;
    /** Open a URL AWAY from this surface — a new tab in a browser, the system browser from the phone app. Never a
     *  navigation of the surface itself: this page IS the client, and leaving it drops the hub connection. */
    openLink(url: string): void;
    /** host-permission checks for a credentialed fetch; null where the host has no such permissions */
    hostAccess: { has(pattern: string): Promise<boolean>; request(pattern: string): Promise<void> } | null;
    /** a Google Sheet's title by id, or null when it cannot be read here */
    sheetTitle(id: string): Promise<string | null>;
    /**
     * What each model call cost, priced on READ against the price snapshot it ran under, in the order given. NULL WHERE
     * NOTHING HERE HOLDS THE SNAPSHOTS: the extension's worker keeps them, so its frames price calls and a remote
     * client does not. A null answer is "cannot price here", never "free".
     */
    priceCalls: ((calls: import("../spend/price-book").CallToPrice[]) => Promise<import("../spend/price-book").CallCost[] | null>) | null;
    /** Open a port to this browser's session server (`SESSIONS_PORT`), for a view that needs the session index and
     *  its commands where the surface holds no `ChatStore` (the detail header's per-session menu,
     *  docs/spec/SESSION_SUMMARY.md). NULL where the surface already has a store of its own (the chat page, a phone)
     *  or reaches no worker. The caller owns the port and closes it. */
    connectSessions: (() => import("../session/session-server").PortLike) | null;
    /** Open this client's Settings filtered to a field ("Electricity price"), for a warning that names what to set.
     *  Null where these settings are not this surface's to change. */
    findSetting: ((query: string) => void) | null;
    /** Open the DevTools Settings panel view a `window-ml:` link names (sidebar/links.ts, docs/spec/LINKS.md): the
     *  panel's own view, or on the HUD card the chat page at that view. Null or absent where this surface can open
     *  neither, and then such a link renders as its label. */
    openAddress?: ((route: import("../link-address").PanelRoute) => void) | null;
    /** The background tasks of {@link SidebarServices.tasksRuntime}, every session's, as the worker's task table answers
     *  (docs/spec/CHAT_PAGE.md, "Background tasks"). Absent where nothing reaches a task table: the list then says the
     *  runtime does not report tasks, and nothing polls. */
    tasks?: (() => Promise<import("../chat/task-rows").TaskFeed>) | null;
    /** Stop one task. `confirmed: false` when the runtime could not say it stopped; the row then shows as not confirmed. */
    cancelTask?: ((session: string, run: string, id: string) => Promise<{ confirmed: boolean }>) | null;
    /** The runtime `tasks` answers for: the nav's count sums only its sessions' running tasks. */
    tasksRuntime?: string | null;
    /** persist a display preference (the bench's state, and the like) */
    savePref(key: string, value: unknown): void;
    /** Hand a finished file to the person: a download in a browser, the share sheet on a phone. The EXPORTS go
     *  through this, which is why it is here rather than left to each surface's own download helper. */
    saveFile(name: string, data: Blob): void;
    /**
     * Print a rendered, self-contained document — the PDF export, which is really "print this, choose Save as PDF".
     * NULL WHERE NOTHING HERE CAN PRINT, and that is not a detail a caller may skip: a phone app's WebView has no
     * print dialog and no tab to open one in, so the export picker offers PDF only where this is set.
     *
     * The extension's own frames pass the document to a real TAB through the background, because `window.print()`
     * is suppressed inside docked DevTools; a plain page prints it in an offscreen iframe of its own.
     */
    printDoc: ((html: string) => void) | null;
    /** The version of whatever is hosting these views, stamped into a JSON export. Null where there is no such
     *  number — a page served from a build has its commit (`BUILD_INFO`) and nothing else. */
    appVersion: string | null;
    /** An ABSOLUTE url for a file shipped beside this surface (`fonts/KaTeX_Math-Italic.woff2`). The print document
     *  renders from a blob url, whose relative paths resolve against the origin ROOT rather than against wherever
     *  this page is served from, so a relative reference in it silently 404s. */
    assetUrl(path: string): string;
    /**
     * Load the page of events before the oldest one held for a session, for a reference that points further back than
     * what is loaded (transcript-window.tsx `reveal`). Resolves with whether anything older can still be loaded. Null
     * where the host cannot page: the extension panel holds a run's whole log already.
     */
    loadEarlier: ((session: string) => Promise<{ more: boolean }>) | null;
    /** Every row of a STORED table (a render's `value` key; docs/spec/POINTER_VALUES.md), as column arrays, for the table
     *  view's whole-table summary and copy. Rejects with the store's reason when the value is gone. `null` where this host
     *  cannot reach a value store: the view then works over its preview and says so. */
    storedTable: ((key: string, opts: StoredTableRead) => Promise<{ rowCount: number; columns: Record<string, (string | number | boolean | null)[]> }>) | null;
}

/** How to read a stored table: its column names, and the split decisions its preview made (for a delimited body). */
export interface StoredTableRead { columns: string[]; delimiter?: string; headerless?: boolean }

/** The session's bare hash from its key: the part after the last `:`, or the key itself when it has none. */
export const bareHash = (key: string): string => key.slice(key.lastIndexOf(":") + 1);

/** A step's session key from a `stepKey` (`<session key>:<seq>`), splitting on the LAST `:` because a session key
 *  may itself contain one (`runtime:hash`). */
export function splitStepKey(key: string): { session: string; seq: number } {
    const i = key.lastIndexOf(":");
    return { session: key.slice(0, i), seq: Number(key.slice(i + 1)) };
}

/** Before an entry point installs anything: every call answers "not available here" rather than throwing, so a
 *  renderer used somewhere unexpected degrades instead of breaking. */
const UNAVAILABLE: SidebarServices = {
    sideCall: async () => ({ ok: false, error: "no host is installed" }),
    sideCalls: () => false,
    bench: false,
    answerApproval() {},
    sendToSession: async () => ({ ok: false, error: "no host is installed" }),
    acceptsFiles: () => false,
    acceptsPdf: () => false,
    cancelSession() {},
    continueSession() {},
    canContinue: () => false,
    stillLive: () => false,
    modelResident: () => undefined,
    highlight() {},
    openLightbox() {},
    openLink() {},
    hostAccess: null,
    sheetTitle: async () => null,
    priceCalls: null,
    connectSessions: null,
    findSetting: null,
    openAddress: null,
    savePref() {},
    saveFile() {},
    printDoc: null,
    appVersion: null,
    assetUrl: (path) => path,
    loadEarlier: null,
    storedTable: null,
};

let current: SidebarServices = UNAVAILABLE;

/** The installed services. Read at CALL time, never captured at import, so installing later still takes effect. */
export const services = (): SidebarServices => current;

/** Install the host's services. Called once by an entry point, before it renders. */
export function installServices(s: SidebarServices): void {
    current = s;
}
