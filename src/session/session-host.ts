// THE SESSION CONTRACT: what a session source offers a client. One interface, `SessionHost`, implemented by the
// chat page's local host (this extension's own messaging) and by the hub host (a relay to remote runtimes), and
// encoded by the hub as its `Command` / `SessionEvent` / `Capability` messages. Prose, rules and rationale:
// docs/spec/SESSION_CONTRACT.md.
//
// Types plus two pure helpers, no `chrome.*`, so the sidebar bundle, a plain web page (a phone) and an agent client
// can all import it. Every value arriving through it is UNTRUSTED input to the client: strings render as escaped
// text, and an unknown kind, command or version is skipped, never guessed at.
import type { JsonSchema } from "../contract";
import type { AttachedFile, AttachedFileRef, AttachedPdf, ElementContext, SentFile, WireFile } from "../contract/contract-run";
import type { NeutralMessage, TokenUsage } from "../contract/contract-chat";
import type { MlDebugEvent, TaskBackground } from "../contract/contract-debug";
import type { FolderState } from "../archive/archive-folder";

/* ------------------------------ versioning ------------------------------ */

/** The contract's MAJOR version. Bumped only by a breaking change (a field removed, renamed or re-typed, or a
 *  meaning changed). Adding an optional field, an event kind, a command type or a capability is NOT a bump: an
 *  older peer ignores what it does not know, and a newer client learns what a runtime offers from its
 *  {@link RuntimeCapabilities}, never by comparing version numbers. Every envelope carries it as `v`. */
export const SESSION_CONTRACT_VERSION = 1;

/* ------------------------------ identity ------------------------------ */

/** A runtime's id: opaque to the client. On the hub it is derived from the runtime's public key, so it is unique
 *  across every account and hub, and a client that merges several hosts cannot collide two runtimes. Contains no
 *  `:`. The local host uses the extension's key-derived id once it has one, and `"local"` until then. */
export type RuntimeId = string;

/** A session's global identity. A session hash (8 hex) is unique only within its runtime, so a hash alone never
 *  names a session outside it. */
export interface SessionId {
    runtime: RuntimeId;
    hash: string;
}

/** `runtime:hash`, the string form of a {@link SessionId}: a map key, and the form lane ids are namespaced by
 *  (`run:<runtime:hash>:<i>`, docs/spec/RUNTIME_HUB.md §Rendering a subagent). */
export type SessionKey = string;

/** The {@link SessionKey} for an id. */
export function sessionKey(id: SessionId): SessionKey {
    return `${id.runtime}:${id.hash}`;
}

/** Parse a {@link SessionKey}; null when it is not one. Splits on the LAST `:`, so it holds however a runtime id is
 *  spelled as long as the hash has no `:`. */
export function parseSessionKey(key: string): SessionId | null {
    const i = key.lastIndexOf(":");
    if (i <= 0 || i === key.length - 1) return null;
    return { runtime: key.slice(0, i), hash: key.slice(i + 1) };
}

/** Who a client, or the author of a session or decision, is. On the hub a principal IS a key: `id` is derived from
 *  it. Several people can share one account (a lab), so a person's device and an agent client are told apart by
 *  `kind`, and `name` is a label they chose, never proof of anything. */
export interface Principal {
    id: string;
    /** `local`: this browser's own surfaces (the sidebar, the chat page). `device`: a person's paired device.
     *  `agent`: an agent acting as a client (an orchestrator). `runtime`: a runtime acting on its own. */
    kind: "local" | "device" | "agent" | "runtime";
    name?: string;
}

/* ------------------------------ grants and capabilities ------------------------------ */

/** What a principal may do on a runtime (docs/spec/RUNTIME_HUB.md §Principals and scopes). `approve` is its own
 *  scope and is never implied by `drive`. */
export type Scope = "view" | "drive" | "approve" | "screen" | "desktop" | "admin";

/** Every {@link Scope}, for a reader that must name each one (`ml.current.client.may`). Built from a record the
 *  compiler holds complete, so a scope added to the union fails the build here until it is listed. */
export const SCOPE_NAMES = Object.keys({ view: 1, drive: 1, approve: 1, screen: 1, desktop: 1, admin: 1 } satisfies Record<Scope, 1>) as Scope[];

/** One scope held by THIS client on a runtime, possibly narrowed. Grants are attenuated when passed on, never
 *  widened. The runtime checks every command against its own copy; a client reads these only to decide what to
 *  offer, so a wrong grant here costs a greyed-out button or a `forbidden` result, never access. */
export interface Grant {
    scope: Scope;
    /** Which sessions it covers. `all` (the default when absent), `started`, or an explicit list.
     *
     *  `started` is TRANSITIVE: the sessions this principal started AND every session descended from one of them
     *  through `lineage`, on any runtime. A coordinator's subagent that starts its own subagents (a browser opening
     *  dedicated tabs) stays visible and steerable to the coordinator. The runtime checks it by walking the
     *  session's lineage up to a session the principal started. */
    sessions?: "all" | "started" | SessionKey[];
    /** Epoch ms after which the grant no longer holds. Absent: until unpaired. */
    expires?: number;
}

/** A GPU box a runtime sends model requests to. Its telemetry is a separate feed, not part of this contract. */
export interface BoxRef {
    id: string;
    name?: string;
}

/** What a runtime can do, so a client renders by capability and never by assuming a browser. Every flag means
 *  ABSENT = NO: a runtime built before a capability existed does not offer it, and a client that does not know a
 *  capability ignores it. */
export interface RuntimeCapabilities {
    /** plain chats (`chat.start`) */
    chat?: boolean;
    /** agent runs (`agent.start`) */
    agent?: boolean;
    /** has browser tabs: `tabs.list`, and `agent.start` on a tab or a blank tab */
    tabs?: boolean;
    /** `tab.screenshot` */
    screenshots?: boolean;
    /** `page.highlight`: outline an element or point on the page a session runs on */
    highlight?: boolean;
    /** saved sessions survive a restart of the runtime */
    persistence?: boolean;
    /** `side.call`: small utility-model calls on the client's behalf */
    sideCalls?: boolean;
    /** a Python bench the client can open against this runtime */
    pythonBench?: boolean;
    /** box telemetry is available for the resource panel */
    resourcePanel?: boolean;
    /**
     * The runtime's settings can be edited from this client. Local by design, not only today: the settings include
     * the backend URL, the API key and `modelFilter`, and a setting that repoints where this runtime sends its
     * traffic is not something a remote client may change, whatever scopes it holds. A remote runtime never sets it.
     */
    localSettings?: boolean;
    /** `session.model`: a chat, or a run whose loop this runtime hosts, can be switched to another model */
    switchModel?: boolean;
    /** `device.*`: this runtime holds paired devices and can list, renew, revoke and re-scope them */
    devices?: boolean;
    /** `agent.start` with a `detached` target: a run that starts with no tab (docs/spec/TABLESS_RUN.md). It needs `agent`,
     *  not `tabs`. Absent means no, and a client offers no "No tab" choice. */
    detached?: boolean;
    /** `session.resume` with a `detached` target: a run whose tab closed resumes with no tab, so a client keeps its
     *  composer and resumes it on the first send. Its own flag because `detached` shipped meaning `agent.start` only,
     *  and a runtime from then refuses this. Absent means no, and a client offers the resume bar instead. */
    detachedResume?: boolean;
    /** `session.resume` with a `detached` target and `fromTab: true`: a run on an open tab is detached from it, the tab left
     *  open (docs/spec/TABLESS_RUN.md, "As built, part 5"). Absent means no, and a client offers no "No tab" row for a
     *  run on a tab. */
    detachTab?: boolean;
    /** Minutes a run with no tab is held before its Python names and saved values are let go (the extension's
     *  `closedRunGraceMin`); `0` means at once. Absent means not reported, and a client words its "No tab" tip without a figure. */
    releaseGraceMin?: number;
    /** RESERVED: `agent.start` with a headless target. False on every runtime today. */
    headless?: boolean;
    /** RESERVED: accepts `agent.start` with `lineage` (a subagent started by another agent). False today. */
    lineage?: boolean;
    /** `files` on `chat.start`, `agent.start` and `session.send`: text files sent whole inside the message. A runtime
     *  without it ignores the field, so a client must not send one there. */
    attachFiles?: boolean;
    /** `files` may carry a PDF's bytes (`{ name, type, data }`) on `chat.start` and on `session.send` to a chat: the
     *  runtime reads it page by page. A runtime without it refuses the field as malformed. */
    attachPdf?: boolean;
    /** `files.list`: a session's `/files/` listed one directory a page, for the file browser. Absent means the client
     *  shows no browser. */
    listFiles?: boolean;
    /** the boxes this runtime uses */
    boxes?: BoxRef[];
    /** the long-term session archive, present while it is switched on (`sessionArchive`). Reachable through
     *  `sessions.list` / `sessions.search` / `session.unarchive`; this says where its folder copy stands. */
    archive?: ArchiveCapability;
    /** Where a run that asked for an EMPTY TAB would go on this runtime, and whether it may go there. Sent again
     *  whenever the answer changes (a grant, a settings edit), so a client never polls and never guesses. */
    blankStart?: BlankStartCapability;
    /** `ml.sh` can run programs on this machine's real filesystem, inside the workspace roots, through the process host
     *  (docs/spec/SHELL.md, "What the model sees"). Booleans, not one detailed object, since a detailed capability reaches
     *  the model as a bare `true`; the roots are not a capability. */
    shellHost?: boolean;
    /** Calls on the real filesystem run under the OS sandbox (writes only in the roots, no network). */
    shellSandboxed?: boolean;
    /** The process host expands a leading `~` in an `ml.sh` argument or `cwd` to the person's home directory. */
    shellTilde?: boolean;
    /** A container runner is available for `ml.sh`. None exists yet, so no runtime sets it. */
    shellContainer?: boolean;
    /**
     * What needs someone's hand on this runtime, as codes: `no-model`, `backend-unreachable`, `site-access`,
     * `tab-groups`, `no-utility-model`, `archive-folder-lapsed`, `archive-folder-unsupported`. Codes and not sentences:
     * a runtime's text is untrusted, and the words depend on where they are read. OPEN: word an unknown code
     * generally. Sent again whenever it changes, so a fix clears it without polling. Absent: nothing, or not reported.
     */
    attention?: string[];
}

/**
 * Where a blank-tab run would begin on a runtime, and whether that runtime may actually open it.
 *
 * The coarse `site-access` attention code cannot answer this: it asks whether `<all_urls>` is held, so a runtime set
 * to "on specific sites" reports it whether or not the one page that matters is among them. This is the precise
 * answer for the one URL a blank run will actually use — the client's own URL is not in it, because the client knows
 * that one already and can ask about it separately.
 *
 * It is here rather than behind a command because the client needs it at the moment someone CHOOSES a new tab, not
 * after they press send, and because a grant made while the question is on screen should clear it without polling.
 */
export interface BlankStartCapability {
    /** the page a blank run opens: this runtime's `agentStartPage`, else the published empty page */
    url: string;
    /** whether this runtime holds host access for that URL's origin. False: a blank run there will fail. */
    granted: boolean;
    /** what this runtime's browser calls itself ("Brave", "Chrome"), so a client can word the fix for the machine it
     *  is actually about rather than for the one it is being read on. Absent: not reported. */
    browser?: string;
    /** the extension's id ON THAT RUNTIME, which makes the fix a link straight to its details page. Absent: the
     *  client words the steps without one. */
    extensionId?: string;
    /**
     * Origins this runtime ALREADY holds, where it holds some but not all — the sites a blank run could be pointed
     * at that would work today. Sent only when `granted` is false and the runtime is on "specific sites", because it
     * is only useful as an ANSWER to being blocked.
     *
     * It exists for the remote case, which has no other way out: a client cannot grant a permission on another
     * machine, so without this its only advice is "go and change a setting over there". Capped, and http(s) only.
     *
     * This does put one device's granted-site list on another device of the same account. That is the user's own
     * list on the user's own devices, and it is the whole point — but it is why the list is sent only while it is
     * the answer to a question already being asked, and never as a general inventory.
     */
    origins?: string[];
}

/** Where a runtime's session archive and its folder copy stand. Sent again whenever it changes (a pick, a re-grant,
 *  a sync), so a client reads it from the runtime's description and never polls. */
export interface ArchiveCapability {
    /**
     * The folder the archive is copied into, one SQLite file per month, which survives a wiped browser profile.
     * `none`: no folder picked (the archive still works, inside the browser only). `connected`: being written.
     * `needs-grant`: picked, but the browser's permission lapsed (a restart after "Allow this time"), so nothing is
     * written until someone re-grants it with a click in THAT runtime's Settings; no command can, from anywhere.
     * `unsupported`: this browser cannot pick a folder (Brave with its File System Access flag off).
     * OPEN on the wire: read a state you do not know as `none`.
     */
    folder: FolderState;
    /** months changed since the last write to the folder; written at the next sync while it is `connected` */
    pending?: number;
    /** epoch ms, the RUNTIME's clock, of the last completed write to the folder */
    lastSync?: number;
}

/** A runtime as a client sees it. */
export interface RuntimeInfo {
    id: RuntimeId;
    /** a label the runtime's owner chose (untrusted text) */
    name: string;
    /** OPEN on the wire: a runtime may report a kind this client does not know (an app with accessibility APIs, a
     *  CAD wrapper), and the client renders it as a generic runtime. */
    kind: "browser" | "desktop" | "headless";
    online: boolean;
    /** epoch ms, client clock, of the last traffic seen from it; absent for the local host */
    lastSeen?: number;
    /** the MAJOR contract version the runtime speaks. A client skips a runtime whose version it does not know,
     *  and says so, rather than rendering it half-understood. */
    contractVersion: number;
    capabilities: RuntimeCapabilities;
    /** what THIS client holds on it. The local host holds every scope. */
    grants: Grant[];
    /** estimated `runtime clock - client clock`, in ms; subtract it from a runtime timestamp to place it on the
     *  client's clock. Absent: same clock (the local host) or not yet estimated. */
    clockOffsetMs?: number;
    /**
     * Does this runtime SIGN the account's revocations? Read off its verified presence leaf, never from anything it
     * said about itself, so it is the account root's word (`hub-connection.ts` `onPresence`).
     *
     * Exactly one principal on an account holds it, enforced at the hub, so the only thing a client does with it is
     * avoid making a second one: the pairing screen reads it to know whether this account already has a signer, and
     * says which device it is. ABSENT IS NOT "NO" — the local host never fills it, and a signer that is offline has
     * no presence to read, so absent means "not seen from here" and a client must not conclude an account has none.
     */
    mayRevoke?: true;
    /**
     * May this runtime pair devices, and so SIGN ANOTHER DEVICE'S RENEWAL (`device.renew`)? Read off its verified
     * presence leaf, like `mayRevoke`. Absent is "not known" (the local host, or a runtime not yet seen), and a client
     * treats that as able, as it did before this was read: only a `false` from the root's own signature rules one out.
     */
    mayPair?: boolean;
}

/* ------------------------------ the session index ------------------------------ */

export type SessionKind = "chat" | "agent" | "embed";

/** Where a session is, for a list. `waiting` is blocked on an approval gate; `capped` stopped at its step cap and
 *  can be continued; `interrupted` stopped without finishing (the runtime restarted under it).
 *
 *  OPEN on the wire: a client reads a status it does not know as `running` (in progress, not finished), so a later
 *  status (a session blocked on a question) degrades to "working" rather than to "done". */
export type SessionStatus = "running" | "waiting" | "done" | "error" | "cancelled" | "capped" | "interrupted";

/** Links a session to the step of another session that started it: the agent-to-agent tree. `parent` may be on
 *  another runtime. `seq` is the spawning step's seq in the parent, which names the step (`step:<parent key>:<seq>`)
 *  its lane bar hangs under; `request` is the spawning call's request id. */
export interface Lineage {
    parent: SessionId;
    seq?: number;
    request?: string;
}

/** One row of the session index. Timestamps are the RUNTIME's clock (see {@link RuntimeInfo.clockOffsetMs}). */
export interface SessionSummary {
    id: SessionId;
    kind: SessionKind;
    status: SessionStatus;
    /**
     * The session's title: generated by the runtime once it has something to summarise, or set by `session.rename`.
     * The runtime's, so every device shows the same one. Absent until one exists; a client falls back to `task`.
     */
    title?: string;
    /** set by `session.rename`: the runtime never re-titles a session someone named */
    renamed?: true;
    /** an agent's initial task, or a chat's first message; capped by the runtime */
    task?: string;
    model?: string | null;
    createdTs: number;
    lastTs: number;
    /** open approval gates, so a list can badge a session that is waiting on a person */
    pendingApprovals: number;
    /** the page the session started on; absent for a chat with no page */
    page?: { url: string; title?: string; tabId?: number };
    /**
     * The page a worker-hosted run's tab moved to after it started, when that is not the page it started on: from the
     * browser's own navigation report, never a page's claim. Kept once the run ends, as the page it was last on.
     * Absent: still on the page it started on, or not known (a page-hosted session, a runtime that does not report it).
     * No title: the report carries none.
     */
    currentPage?: { url: string };
    /**
     * The session this one was forked from (`handle.fork()`, `history.fork()`), when the runtime could check it: the
     * parent was on the same tab. Absent: not a fork, or not known. Not `lineage`, which is a session another
     * session STARTED (a subagent).
     */
    forkedFrom?: SessionId;
    /** survives a restart of the runtime; false for an ephemeral console or page-script session */
    saved: boolean;
    /**
     * Kept whatever the runtime's caps and retention would otherwise drop, set by `session.pin`. Pinning also saves
     * the session, since a pin on something that dies with the worker keeps nothing. Absent: not pinned.
     */
    pinned?: boolean;
    /** who started it. Absent: not known (a console call, a page script). */
    startedBy?: Principal;
    /** set when another session started this one */
    lineage?: Lineage;
    /**
     * The session's background tasks, for a list to mark: `running` are detached calls still running, `waiting` are ended
     * ones whose result no turn has read yet. `noTab` is set when the run has no open tab to start a turn on, so a result
     * waits until the person brings the session to one. Absent when both counts are 0 (never `{ 0, 0 }`) and for a runtime
     * that does not report it; a client that does not know the field ignores it. Never saved: it is the task table's, read
     * again when a runtime starts.
     */
    background?: TaskBackground;
}

/** A change to the index. A subscription opens with one `snapshot` per runtime it covers, then streams changes.
 *  A `snapshot` REPLACES everything the client holds for that runtime (sent again after a reconnect). */
export type SessionIndexUpdate =
    | { type: "snapshot"; runtime: RuntimeId; sessions: SessionSummary[] }
    | { type: "upsert"; session: SessionSummary }
    | { type: "remove"; id: SessionId };

/* ------------------------------ session events ------------------------------ */

/** A position in one session's event stream, to resume a subscription from. */
export interface StreamPosition {
    /** changes whenever the runtime's history for the session was rebuilt (a restart that re-hydrated it); a
     *  cursor means nothing under a different epoch */
    epoch: string;
    /** the last cursor the client applied */
    cursor: number;
}

/** One session event. The payload is the SAME `MlDebugEvent` every surface already reduces (no second event
 *  format), wrapped with a version, the session's global id and a position. A client drops an envelope whose
 *  `event.session.hash` differs from `session.hash`, so no runtime can write into another session's record. */
export interface SessionEventEnvelope {
    v: number;
    session: SessionId;
    epoch: string;
    /** strictly increasing within one epoch, not necessarily contiguous */
    cursor: number;
    /**
     * This event's position in the session's history, counted the way `session.backfill` counts it (0 is its first
     * event). A cursor is a position in a STREAM and says nothing about how much of the session came before it; this
     * does. Absent when the runtime cannot say. A transport that replays a short ring reads it to tell a client
     * where paging back starts.
     */
    pos?: number;
    event: MlDebugEvent;
}

/** What a session subscription delivers.
 *
 *  Opening one (or re-opening it with `since`) always runs the same sequence: an optional `reset`, the backfill as
 *  `event`s, one `backfilled`, then live `event`s. The events after `since` are sent when the runtime still holds
 *  them; otherwise it sends `reset` and everything it holds. `reset` is sent ONLY when the runtime has history to
 *  replace the client's with: a runtime that has lost a session's history (an ephemeral session after a restart)
 *  sends `backfilled` with `truncated: true` and no `reset`, and the client keeps what it already shows.
 *
 *  Delivery may repeat or reorder events around a reconnect, so a client reduces them with a reducer that
 *  converges regardless of order, as the sidebar's does. */
export type SessionStreamMessage =
    | ({ type: "event" } & SessionEventEnvelope)
    | { type: "reset"; session: SessionId; epoch: string }
    | {
        type: "backfilled"; session: SessionId; epoch: string;
        /** the newest cursor sent so far */
        cursor: number;
        /** older events than the first one sent no longer exist on the runtime */
        truncated: boolean;
        /**
         * Where the contiguous run of events this subscription ended with begins in the session's history: a client
         * asks `session.backfill { before: from }` for what precedes it. 0 when the stream starts at the session's
         * first event. Events at lower positions may have been sent as well: a runtime keeps a session's START in a
         * short ring, because without it a reducer has nothing to hang the rest on, so a client drops by `pos` what a
         * page repeats. Absent when the runtime cannot say, or on a resume (the client keeps what it had), and then a
         * client offers no paging from this subscription.
         */
        from?: number;
    }
    /** the session was deleted; the subscription ends */
    | { type: "gone"; session: SessionId }
    /** a live hint, with no cursor, never kept in the session's history, backfill or export: list these open directories
     *  under `/files/` again (shown paths, at most 16), or every open one when `dirs` is absent. It carries no names, no
     *  counts and no bytes; a client that does not know it loses only freshness. */
    | { type: "files-changed"; session: SessionId; dirs?: string[] };

/* ------------------------------ commands ------------------------------ */

/** Where an agent runs. A tab id is local to its runtime. OPEN on the wire: a runtime answers a target kind it does
 *  not offer (a desktop window, an app) with `unsupported`. */
export type AgentTarget =
    | { kind: "tab"; tabId: number }
    | { kind: "blank"; url?: string }
    /** No tab at all (docs/spec/TABLESS_RUN.md): the run's page tools are answered with how it gets a page, and the tools
     *  that need none run. Requires `capabilities.detached` on `agent.start`, `capabilities.detachedResume` on
     *  `session.resume`. `fromTab: true` on `session.resume` detaches a run from the open tab it is on (requires
     *  `capabilities.detachTab`); without it a run on an open tab answers `conflict`. */
    | { kind: "detached"; fromTab?: boolean }
    /** RESERVED: requires `capabilities.headless` */
    | { kind: "headless" };

/** A client-chosen key that makes a command safe to retry. A runtime that has already carried out a command with
 *  this key from the same principal (within its dedupe window, at least ten minutes) returns that first result again
 *  and does nothing else. It exists for commands whose repeat would do something twice: starting a session, or
 *  delivering a message. A caller that retries after `aborted` or a dropped connection reuses the key; a new intent
 *  gets a new one. A relay carries it unchanged. */
export type IdempotencyKey = string;

/** An image a client sends: a `data:image/*` URL. Runtimes cap the count and size and drop anything else. */
export type ImageDataUrl = string;

/**
 * A text file a client sends with a message, on `chat.start`, `agent.start` and `session.send`: its name, its type and
 * its DECODED text (docs/spec/FILE_ATTACHMENTS.md, slice 1). A runtime checks it itself (count, name length, total
 * text: `filesRefusal`, attached-files.ts) and answers `invalid` with the reason; a runtime that does not list
 * `capabilities.attachFiles` would IGNORE the field, so a client sends it only to one that does.
 */
export type { AttachedFile };

/**
 * A PDF a client sends with a message, on `chat.start` and on `session.send` to a chat: its name, `type`
 * "application/pdf" and its BYTES as base64 in `data` (FILE_ATTACHMENTS.md, "Wiring a PDF through the attach path").
 * The runtime reads it page by page; a PDF it cannot read is answered `invalid` with the reason, and the pages past
 * the text a message takes are named in its block as not sent. Only a runtime listing `capabilities.attachPdf` takes one.
 */
export type { AttachedPdf, SentFile };

/**
 * A PDF named by its SHA-256, on a command sent over the hub, once its bytes have arrived in `file.put` chunks
 * (FILE_ATTACHMENTS.md, "Over the hub: chunks in an acknowledged window"). The runtime puts the bytes back in place
 * of the reference before it checks the files; one it does not hold is answered `invalid` ("send it again").
 */
export type { AttachedFileRef, WireFile };

/** Every command a client can send, by `type`. A runtime answers a type it does not know with `unsupported`, so a
 *  newer client talking to an older runtime degrades to a message, never to a guess. The scope each needs is in
 *  {@link COMMAND_SCOPE}. */
export type Command =
    /** A message to a session: steers a running agent (seen at its next step boundary), or starts the next turn of
     *  an idle agent or chat. Text, images, or both. */
    | {
        type: "session.send"; session: SessionId; text: string; images?: ImageDataUrl[]; files?: WireFile[]; elementContext?: ElementContext; idempotencyKey?: IdempotencyKey;
        /** the exemption tokens of the values the person chose to send as is (ruling 39, the composer's chip): honoured
         *  only from this browser's own chat page, ignored from a hub device, whose turn is scrubbed. */
        asIs?: string[];
        /** `true`: the person says the chat's model sees images, so they go to it unprobed. Without it, images for a
         *  model whose vision is not known are refused (`unsupported`) when no reader model is set. A chat's only:
         *  an agent run's vision is decided at `agent.start`. */
        vision?: true;
        /** {@link ClientUi}: what the sending client says it can show. A claim; absent from an older client. */
        ui?: ClientUi;
    }
    | { type: "session.cancel"; session: SessionId }
    /**
     * Continue an agent that stopped at its step cap, with a fresh step budget. `maxSteps` is the budget the person
     * chose for this continuation; omitted means the one the run was started with. It STICKS — a run you had to give
     * 50 steps once does not go back to asking after 2 — which is also why the runtime announces the new cap rather
     * than applying it quietly.
     */
    | { type: "session.continue"; session: SessionId; maxSteps?: number }
    | { type: "session.delete"; session: SessionId }
    /**
     * Release what a run holds in this browser's memory (its Python names, `@tool:` values, background tasks) while the
     * session and its transcript stay: the Stop button of a run whose tab closed (ASYNC_CALLS.md, "A run whose tab
     * closed: the release"). From this browser's own extension pages only; refused while a turn runs.
     */
    | { type: "session.release"; session: SessionId }
    /**
     * Keep a session, or stop keeping it. It is the runtime's because eviction is: a pin kept only on one device
     * cannot stop the runtime dropping the session. Unpinning leaves the session saved, and subject to the usual caps
     * and retention again. The runtime bounds how many sessions may be pinned and answers `conflict` past it.
     */
    | { type: "session.pin"; session: SessionId; pinned: boolean }
    /**
     * Name a session. The runtime trims and caps the title and emits the row as an `upsert`. An empty title returns
     * the session to a generated one. A renamed session is never re-titled by the runtime.
     */
    | { type: "session.rename"; session: SessionId; title: string }
    /**
     * Switch the model a session uses from now on: a chat's next turn, a running agent's next model call (never one
     * already under way), a finished run's next turn. Refused like any other model choice when the runtime does not
     * offer the model or its whitelist excludes it. A runtime that cannot switch this session (its model belongs to
     * the page that runs it) answers `unsupported`; `capabilities.switchModel` says whether it can at all.
     */
    | { type: "session.model"; session: SessionId; model: string }
    /** The models a runtime would accept for `chat.start` / `agent.start`: after its own whitelist, so the whitelist
     *  holds over the contract too. */
    | { type: "models.list"; runtime: RuntimeId }
    /**
     * Sessions a page at a time, newest activity first: those whose `lastTs` is before `before` (exclusive), so a
     * client pages by handing back the last row's `lastTs`. Archived sessions are included, marked, unless `archived`
     * says only them (true) or none of them (false). What the index snapshot holds is the recent part; this reaches
     * the rest.
     */
    | { type: "sessions.list"; runtime: RuntimeId; before?: number; limit?: number; archived?: boolean }
    /** Sessions matching a query, in the same rows and paging as `sessions.list`: every word an archived session's
     *  events hold, and a live session's title, task and page title. */
    | { type: "sessions.search"; runtime: RuntimeId; query: string; before?: number; limit?: number }
    /** Bring an archived session back into the live store, so it can be opened, resumed, pinned or deleted like any
     *  other. Its row then arrives by `upsert`. A session that is not archived answers ok and changes nothing. */
    | { type: "session.unarchive"; session: SessionId }
    /** Where the runtime's saved-session storage goes, now and day by day: what the Storage page draws. */
    | { type: "storage.stats"; runtime: RuntimeId }
    /** Answer an open approval gate, keyed by the pending step's `seq` (and `ask`, for a nested ask inside it). Handed to the runtime's one
     *  `resolveApproval`; nothing new decides a gate. `persist` also remembers the call's egress grants, which the
     *  runtime re-derives from the call itself. */
    | { type: "approval.answer"; session: SessionId; seq: number; decision: "approve" | "deny"; persist?: boolean; feedback?: string;
        /** A NESTED ask inside step `seq` (a call made while the step ran); absent for the step's own gate. */
        ask?: string }
    | {
        type: "chat.start"; runtime: RuntimeId; text: string; images?: ImageDataUrl[]; files?: WireFile[];
        /** the exemption tokens of the values the person chose to send as is (ruling 39, the composer's chip): honoured
         *  only from this browser's own chat page, ignored from a hub device, whose turn is scrubbed. */
        asIs?: string[];
        model?: string; system?: string; think?: boolean | null;
        /** `true`: the person says the model sees images, so they go to it unprobed. Without it, images for a model
         *  whose vision is not known are refused (`unsupported`) when no reader model is set. */
        vision?: true;
        /** absent: the session is saved */
        ephemeral?: true;
        idempotencyKey?: IdempotencyKey;
    }
    | {
        type: "agent.start"; runtime: RuntimeId; task: string; images?: ImageDataUrl[]; files?: WireFile[]; target: AgentTarget;
        /** the exemption tokens of the values the person chose to send as is (ruling 39, the composer's chip): honoured
         *  only from this browser's own chat page, ignored from a hub device, whose turn is scrubbed. */
        asIs?: string[];
        model?: string; maxSteps?: number;
        /** {@link ClientUi}: what the sending client says it can show. A claim; absent from an older client. */
        ui?: ClientUi;
        /** `true` forces native vision on the agent's own model (ml.agent's `vision: true`) */
        vision?: true;
        /** stream the model's thinking and reply live */
        stream?: true;
        /** absent: the session is saved */
        ephemeral?: true;
        /** RESERVED: requires `capabilities.lineage` */
        lineage?: Lineage;
        idempotencyKey?: IdempotencyKey;
    }
    /**
     * Pick a SAVED session up again on another page. From the agent's side this is a navigation — everything in its
     * context describes the page it last ran on — so it names a target the way `agent.start` does rather than going
     * through `session.send`, which would reach a page that no longer holds it.
     *
     * The hash does not change: it stays one conversation on every surface, and the result says so by answering
     * with the same id. What the session keeps and what it loses is in `CHAT_PAGE.md` §Resuming, and the runtime
     * says which in the `session-resumed` event that opens the new turn.
     *
     * `maxSteps` BOTH sets the budget and carries the run on with it, in one command. Without it the run is put
     * back on a page and left where it stopped, for a caller that wants to look before anything moves. There is no
     * third state: a budget set on a run nobody started is a number with nothing to spend it on, and the two-press
     * version of this (resume, then find Continue) is what the field exists to remove.
     */
    | { type: "session.resume"; session: SessionId; target: AgentTarget; maxSteps?: number; idempotencyKey?: IdempotencyKey }
    /**
     * What a runtime IS, asked of the runtime itself.
     *
     * A transport cannot answer this. A hub carries identity and liveness and deliberately nothing else — the moment
     * it holds a claim about what a runtime can do, a client is trusting it for something other than routing — so the
     * four fields here have to come from the runtime, over the same authenticated channel as every other command.
     *
     * A client asks once when a runtime appears and again when it reconnects, because a runtime that restarted may
     * have been upgraded under it.
     */
    /**
     * A page of one session's events, from the runtime itself.
     *
     * A subscription resumes from a position, and a relay's ring is short: a client that subscribes to a session
     * from last Tuesday is answered `truncated` and has nowhere to read the rest. Locally the index serves that
     * in-process, which is why the contract has never needed it; across a relay there is no in-process.
     *
     * It reads the page of events ENDING just before `before`, so a transcript fills upwards the way a person
     * scrolls back. Paged, because one session's events include screenshots and a whole run does not belong in one
     * answer.
     *
     * `before` is a position in the SESSION'S OWN HISTORY — 0 is its first event ever — and is deliberately NOT the
     * stream cursor: a cursor counts across every session on a runtime and is not kept for an event once it is on
     * disk. Absent means "from the end". A client pages by passing back the `from` it was given.
     */
    | { type: "session.backfill"; session: SessionId; before?: number; limit?: number }
    | { type: "runtime.info"; runtime: RuntimeId }
    /**
     * One chunk of a file sent ahead of the message that names it, over the hub only: the chunk's RAW bytes follow
     * this JSON in the sealed body, after a zero byte (file-frame.ts). `index` counts from 0 of `count`; `bytes` is
     * the whole file's size and `sha256` its hash, which the runtime checks once every chunk is in. At most 4 are
     * sent unanswered. A runtime that does not take them answers `unsupported`, and the client sends the file inline.
     */
    | { type: "file.put"; runtime: RuntimeId; sha256: string; index: number; count: number; bytes: number }
    /** Which chunks of a file this runtime holds, so a client that lost its connection sends only the rest. */
    | { type: "file.have"; runtime: RuntimeId; sha256: string }
    | { type: "tabs.list"; runtime: RuntimeId }
    /** The devices paired with this runtime's account, as a person manages them. Needs `admin`, which is granted at
     *  the runtime and never passed on. */
    | { type: "device.list"; runtime: RuntimeId }
    /**
     * Issue a fresh certificate for a device that still holds a valid one. A device past its expiry cannot be renewed
     * — it can no longer prove who it is — and pairs again instead; the runtime answers `conflict`.
     *
     * A DEVICE RENEWS ITSELF, and `principal` is therefore its own: the answer carries the new chain, so the asker
     * being the recipient is what makes delivery possible at all. Renewing somebody ELSE's certificate would need a
     * way to push credential material at a device that never asked for it, which is both a larger attack surface and
     * a piece of protocol that does not exist. The runtime answers `forbidden` for any other principal.
     *
     * It grants nothing: a renewal re-issues the SAME subject, agreement key, role, scopes and `may_pair`, and only
     * the window differs (window-ml-hub `docs/design/revocation.md`). What it costs is that a device can no longer be
     * removed by letting it lapse, since one that keeps connecting keeps itself current — which is why the allowlist
     * rather than expiry is the authoritative act, and why a device not seen for a long time is worth surfacing.
     */
    | { type: "device.renew"; runtime: RuntimeId; principal: PrincipalId; idempotencyKey?: IdempotencyKey }
    /** Unpair a device: it stops being answered at once, and the stream keys it held are rotated. Revoking the
     *  device this client IS logs this client out, which a UI says before it happens. */
    | { type: "device.revoke"; runtime: RuntimeId; principal: PrincipalId; idempotencyKey?: IdempotencyKey }
    /**
     * NARROW what a device may do. Widening is refused with `forbidden`: a delegate may issue only scopes it holds
     * and a runtime holds none, so the wider certificate comes from the root device, and a renewal re-issues the
     * same scopes by definition. Narrowing needs no certificate — it is enforced from the runtime's allowlist, and
     * takes effect at once on THAT RUNTIME. Answers what the device may do now.
     *
     * ITS REACH IS THE RUNTIME THAT HOLDS THE ALLOWLIST, and anything built on this has to say so. A peer that
     * authorises off the certificate alone does not see a narrowing, because the certificate still says what it
     * always said: a box connector reads the scopes from the chain it verifies, so a device narrowed here keeps its
     * old reach there. Revocation has the identical gap and closes it by publishing a SIGNED LIST the connector
     * verifies for itself; narrowing has no such list yet, and giving it one is a hub schema change plus a connector
     * change rather than anything a client can do.
     *
     * So: no screen may describe this as taking something away from a device everywhere. There is no such screen
     * today, which is the cheap moment to write this down rather than the expensive one.
     */
    | { type: "device.scopes"; runtime: RuntimeId; principal: PrincipalId; scopes: Scope[] }
    /**
     * Bring a tab, and the window holding it, to the front. What a person at the machine is LOOKING AT, which is why
     * it is `drive` and not `view`: watching a runtime should not be able to move its windows.
     *
     * Only a tab `tabs.list` would show, i.e. an http(s) one. A client can only have GUESSED any other id, so it is
     * answered `not-found` rather than `forbidden`, which would confirm that the tab exists.
     */
    | { type: "tab.focus"; runtime: RuntimeId; tabId: number }
    /** A screenshot on demand, never streamed. `maxBytes` is a ceiling the runtime may lower. */
    | { type: "tab.screenshot"; runtime: RuntimeId; target: { tabId: number } | { session: SessionId }; maxBytes?: number }
    /** Outline an element (`selector`) or a canvas point/box (`token`) on the session's page; `null` clears it. */
    | { type: "page.highlight"; session: SessionId; ref: { selector: string } | { token: string } | null }
    /**
     * Add or remove a hiding rule for a session's files (POLICIES.md, "Hiding files", ruling 34): `hide` holds what its
     * pattern matches, `show` releases a default hold or a lower `hide`. One command and one handler for every renderer
     * (the extension's, the file browser's, a remote host's). Adding a `show` widens and IS the approval, so the renderer
     * shows the entry and what it releases first; removing a `hide` widens and is refused until `confirm` says the renderer
     * showed the entry and what becomes readable. Refused patterns answer `invalid` with the reason.
     */
    | { type: "policy.files"; session: SessionId; op: "add"; effect: "hide" | "show"; source: string; scope: "session" | "global" }
    | { type: "policy.files"; session: SessionId; op: "remove"; id: string; confirm?: boolean }
    /** One page of one directory under a session's `/files/` (FILE_ATTACHMENTS.md, "The file browser shows the mounts, and
     *  its menu sends commands"): `path` is a shown path with no leading slash (`""` the root, `attached`, `agent/out`);
     *  `cursor` is the opaque `next` of the page before; `limit` at most 500; `mount` defaults to `files`. From the
     *  person's own clients only. */
    | { type: "files.list"; session: SessionId; path: string; cursor?: string; limit?: number; mount?: string }
    /** A small model call on the client's behalf, for work the UI does about a session: its title, a block
     *  summary, `explain` notes. The runtime always uses its UTILITY model profile and caps `maxTokens`; the client
     *  cannot choose a model, so this cannot become a way to run arbitrary generations on someone's main model. */
    | {
        type: "side.call"; runtime: RuntimeId; purpose: "title" | "summary" | "explain";
        /** the session the call is about, recorded on the request hint */
        session?: SessionId;
        messages: NeutralMessage[]; schema?: JsonSchema; maxTokens: number;
    };

/** One entry of a `files.list` page, under its SHOWN name: two entries of a page may share one, so a client keys rows
 *  by position, never by name. */
export interface FileListEntry {
    name: string;
    kind: "file" | "dir";
    /** bytes, from stored metadata: a hidden entry's bytes are never read */
    size: number;
    mtimeMs: number;
    hidden: boolean;
    readonly: boolean;
    /** The stored name where it differs from `name` (what the model sees it as), only to the extension's own pages on
     *  this device, never to a hub client. Absent: `name` is the stored one, or the listing is not this browser's. */
    realName?: string;
    /** A hidden entry's deciding rule (a policy id, or a default's `default:<name>`; for an entry under a hidden directory,
     *  that directory's rule), to this browser's own pages only, as `realName`. */
    hiddenBy?: string;
    /** A hidden entry's way out, beside `hiddenBy`: `remove` that rule when it is a session `hide` on exactly this path,
     *  else `show` (a session `show` on this path wins over it). */
    unhide?: "remove" | "show";
    /** On a `dir` listed directly under `attached/` (a handle folder) that holds exactly one entry, a file: that file,
     *  gated as any entry (over the hub its shown `name` alone), never with an `only` of its own. A client draws the pair
     *  as ONE row, the file's. Absent: the folder is drawn as a folder. Only `files.list` sets it, never a listing code reads. */
    only?: Omit<FileListEntry, "only">;
}

/** The answer to `files.list`: at most 500 entries and 256 KiB of JSON a page. */
export interface FilesListing {
    entries: FileListEntry[];
    /** Set only on a page listed for this browser's own pages, whose entries carry `realName`, `hiddenBy` and `unhide`:
     *  the file browser offers its hide and show menu on such a page alone, since a rule matches stored paths. */
    detail?: true;
    /** an opaque cursor for the next page; absent on the last */
    next?: string;
    /** the root (`path: ""`) only: how many files the session holds. A client never presents `attached` alone as the
     *  total; `agent` is absent where this runtime does not count the files a run made. */
    count?: { attached: number; agent?: number };
}

export type CommandType = Command["type"];

/** Who sent a command, as the TRANSPORT knows it, never as the command says: this browser's own pages over the local
 *  port, or a device over the hub whose seal the hub runtime verified (hub-runtime.ts). `scopes`, for a hub sender:
 *  its verified certificate's scopes narrowed by this runtime's allowlist, the set every one of its commands is
 *  checked against. Absent for this browser, which holds every scope, and from a caller that did not say. */
export interface CommandFrom { via: "this browser" | "hub"; scopes?: readonly Scope[] }

/** The names of the optional things a chat client can show (`ClientPlatform`'s optional members, platform.ts), as the
 *  client itself reports them on a message it sends. A CLAIM: it decides how an answer is presented, never a gate. */
export type ClientUi = string[];

/** The scope each command needs. The runtime enforces this; a client uses it to decide what to offer. */
export const COMMAND_SCOPE: { readonly [T in CommandType]: Scope } = {
    "session.send": "drive",
    "session.cancel": "drive",
    "session.continue": "drive",
    "session.delete": "drive",
    "session.release": "drive",
    "session.pin": "drive",
    "session.rename": "drive",
    "session.model": "drive",
    "models.list": "view",
    "storage.stats": "view",
    "sessions.list": "view",
    "sessions.search": "view",
    "session.unarchive": "drive",
    "approval.answer": "approve",
    "chat.start": "drive",
    "agent.start": "drive",
    "session.resume": "drive",
    "session.backfill": "view",
    "runtime.info": "view",
    // Sending a file is part of sending the message that names it, so it needs what `session.send` needs. A scope of
    // its own would be missing from every certificate already issued.
    "file.put": "drive",
    "file.have": "drive",
    "tabs.list": "drive",
    "device.list": "admin",
    // NOT `admin`: a device renews ITSELF, so gating it on an administrative scope would lock the devices most likely
    // to need it — a phone, a watch-only tablet — out of staying in the account at all. The runtime enforces that the
    // principal is the asker's own, and a renewal cannot widen what the certificate already carries.
    "device.renew": "view",
    "device.revoke": "admin",
    "device.scopes": "admin",
    "tab.focus": "drive",
    "tab.screenshot": "screen",
    "page.highlight": "drive",
    // A `show` releases a held file to the model, so changing the list is answering for the person: `approve`, not `drive`.
    "policy.files": "approve",
    "files.list": "view",
    "side.call": "drive",
};

/** A principal's id: SHA-256 of its identity public key, as LOWERCASE hex. Stable across renewal, because a renewed
 *  certificate is a new certificate over the SAME key — so a client tells its own row from the others by comparing
 *  this with the id it computes from its own key, and a row that vanishes and reappears is a device that regenerated
 *  its key rather than a rename the list failed to notice.
 *
 *  The case is part of the contract because that comparison is `===`: a runtime sending `0A3F…` to a client holding
 *  `0a3f…` shows no "this device" row and no logout warning, with nothing wrong to see in either value. */
export type PrincipalId = string;

/**
 * Is this runtime id ABSOLUTE — one that denotes the same machine wherever it is read?
 *
 * A principal id is SHA-256 of an identity key, so it does. `local` does not: it is the one RELATIVE name in this
 * namespace, and it means whoever is holding it. That is harmless while it stays on one machine and is a name
 * collision the moment it does not — two browsers each holding `local:a1b2c3d4` are two different sessions with one
 * name, and the runtime id is the thing that was supposed to prevent exactly that (a hash is 8 hex and unique only
 * within its runtime).
 */
export const isAbsoluteRuntimeId = (id: unknown): boolean => typeof id === "string" && /^[0-9a-f]{64}$/.test(id);

/**
 * May this session key LEAVE the machine that minted it — into a signed grant, a lineage another runtime walks, or a
 * link somebody opens elsewhere?
 *
 * Aliases are RECOGNISED, never emitted. A runtime answers to every name it has had, because a page open across a
 * pairing and a key kept on disk still use the old one; but what it writes down is always the absolute id. Without
 * that rule the alias stops being a migration that drains and becomes a second name that accumulates users.
 *
 * The three places this protects, none of which is built yet, which is why the rule is written now:
 * - `Grant.sessions`: a session list inside a SIGNED certificate, read by a different device and un-editable for up
 *   to the certificate's life. A relative name in a capability means one session to the granter and something else
 *   to the holder.
 * - `Lineage.parent`, which the contract says may be on another runtime, and which the runtime WALKS to decide
 *   whether a `started` grant covers a session. A stale `local:` fails that walk on a runtime now called something
 *   else — access denied where it should be granted, which is the safe direction and still a bug — while a matching
 *   one grants access across a name collision, which is not the safe direction.
 * - Anything meant to be opened elsewhere: `#s=local:<hash>` on a phone names the phone.
 */
export const isPortableSessionKey = (key: string): boolean => {
    const id = parseSessionKey(key);
    return !!id && isAbsoluteRuntimeId(id.runtime) && !!id.hash;
};

/** Is this the same principal? The contract says lowercase hex, and this compares as though it might not be: the one
 *  place the answer matters is "is this row the device I am using", where being wrong hides a logout warning and
 *  shows nothing wrong in either value. Strict in what a runtime sends, forgiving in what a client believes. */
export const samePrincipal = (a: PrincipalId | undefined, b: PrincipalId | undefined): boolean =>
    !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** What a device still owes, for a list that has to be honest about a revocation that has not finished.
 *
 *  Revoking rotates the stream keys the device held, which the RUNTIME does, so a runtime that is offline has not
 *  done it yet. Both numbers are the runtime's own state, not the relay's. */
export interface RotationOwed {
    /** streams whose keys have not been rotated away from this device yet */
    streams: number;
    /** epoch ms ON THE RUNTIME'S CLOCK when the oldest of them became owed */
    oldestOwedMs: number;
}

/** One device paired with a runtime's account.
 *
 *  There is deliberately no "may this client administer" field: that is `COMMAND_SCOPE` against the grants the
 *  runtime already reported, which is the one table both sides read. Two answers to one question disagree
 *  eventually, and a `forbidden` from `device.*` should stay a bug rather than becoming a normal answer. */
export interface DeviceInfo {
    principal: PrincipalId;
    /** what a person called this device when pairing it (untrusted text) */
    label: string;
    /** OPEN on the wire: a runtime may report a role this client does not know, rendered as a generic device */
    role: "client" | "runtime" | "box-connector";
    kind: "browser" | "phone" | "desktop" | "headless";
    scopes: Scope[];
    /** May this device issue certificates of its own — pair another device, by itself, without `admin` and without
     *  asking the runtime? It is a field of the certificate rather than a scope, so `scopes` cannot carry it, and it
     *  is the distinction a person revoking a device most needs: a phone that can pair another phone is not the same
     *  thing as a phone that can drive a run. Absent means no. */
    mayPair?: boolean;
    /**
     * May this device SIGN revocations for the account? Held by exactly one principal at a time, granted at the
     * root, and never delegable.
     *
     * A list shows it because revoking this row removes the account's ability to revoke ANYTHING until the root
     * grants the power again — so it is not "this device has a power", it is "do not revoke this one casually, and
     * fetch the root device first if you mean to". It is not a flag that is always true of the same row either: the
     * reason for holding it here rather than holding the root is that a lost laptop is survivable, and surviving
     * one means the root moves this to another runtime.
     */
    mayRevoke?: boolean;
    /** epoch ms, the runtime's clock. A device past this cannot renew itself and pairs again. */
    notAfterMs: number;
    /** epoch ms, the runtime's clock. The only thing that makes a forgotten device visible, since a runtime renews
     *  everything on its allowlist: expiry therefore bounds "this runtime stopped running", not "somebody forgot
     *  this device". Absent: never seen since pairing. */
    lastSeenMs?: number;
    /** the principal that issued this device's certificate, so a delegated device shows whose it is */
    grantedBy?: PrincipalId;
    /** absent when nothing is owed */
    rotation?: RotationOwed;
}

/** A browser tab on a runtime. */
export interface TabInfo {
    tabId: number;
    url: string;
    title: string;
    active: boolean;
    windowId?: number;
    /** its position in its window's tab strip */
    index?: number;
    /** the tab group it is in; absent when it is in none. Names and colours come in `tabs.list`'s `groups`. */
    groupId?: number;
    /** when the person last had this tab in front, in ms since the epoch (Chrome's `lastAccessed`); absent when the runtime cannot say, never 0 */
    lastAccessed?: number;
    /**
     * A small icon as a `data:image/…` URL the RUNTIME fetched, never the site's own icon URL: a client loading that
     * would tell each site, and the client's network, what the runtime has open. Absent when there is none.
     */
    favicon?: string;
}

/** A tab group, for a picker that draws tabs the way the browser's strip does. */
export interface TabGroupInfo {
    id: number;
    title?: string;
    /** the browser's colour name (`blue`, `red`, …); a client maps it to its own palette */
    color?: string;
    /** collapsed in the browser's own tab strip; a picker starts it the same way */
    collapsed?: boolean;
}

export type { StorageReport, StorageSnapshot } from "./session-storage-stats";
export type { FolderState } from "../archive/archive-folder";
import type { StorageReport } from "./session-storage-stats";

/** A session as a paged list or a search shows it: its index row, marked when it is in the long-term archive. */
export type ListedSession = SessionSummary & {
    /** in the archive, not the live store: `session.unarchive` brings it back before it is opened */
    archived?: true;
    /** on a search: where it matched, plain text, the match in «guillemets» */
    match?: { snippet: string };
};

/** One model a runtime offers, for a picker. */
export interface ModelChoice {
    id: string;
    kinds?: string[];
    default?: true;
    /** where it runs: on the runtime's own Ollama, or a cloud model its backend passes through. Absent: not known */
    where?: "local" | "cloud";
}

/** What a successful command returns, by type. */
export interface CommandResultData {
    /** `steer`: queued into the running loop; `turn`: started the next turn */
    "session.send": { mode: "steer" | "turn" };
    "session.cancel": Record<string, never>;
    /** the cap the run is carrying on under, which is the one asked for unless the runtime lowered it */
    "session.continue": { maxSteps?: number };
    "session.delete": Record<string, never>;
    "session.release": Record<string, never>;
    /** the row changes through the index, as an `upsert`, like every other change to a session */
    "session.pin": Record<string, never>;
    /** the title as the runtime stored it (trimmed and capped); empty when it went back to being generated */
    "session.rename": { title: string };
    /** the model now in use, and when it takes effect: `next-step` for a run whose loop is running, else `next-turn` */
    "session.model": { model: string; applies: "next-step" | "next-turn" };
    /**
     * Each model the runtime would accept. `kinds` are its capabilities where the backend reports them
     * (`completion`, `tools`, `vision`, `thinking`, `embedding`), absent when unknown, which is not "none". `default`
     * marks the one a start command gets when it names no model. Empty when the backend could not be reached: a
     * picker then shows the default and sends no `model`.
     */
    /** `filtered`: the runtime's model access filter is on and hid `hidden` of its backend's models. Only that it is
     *  on and how many, never the filter itself, which no client reads. */
    "models.list": { models: ModelChoice[]; filtered?: { hidden: number } };
    /** `unsupported` from a runtime that saves nothing. Sizes are serialized bytes, the measure the budget uses. */
    "storage.stats": StorageReport;
    /** `more`: another page exists below this one */
    "sessions.list": { sessions: ListedSession[]; more: boolean };
    "sessions.search": { sessions: ListedSession[]; more: boolean };
    "session.unarchive": { session: SessionId };
    /** `false`: the gate was already closed (answered on another surface, or the run was cancelled). Not an error:
     *  every surface shows the outcome from the session's events either way. */
    "approval.answer": { resolved: boolean };
    "chat.start": { session: SessionId };
    "agent.start": { session: SessionId };
    /** The same session, because resuming is not starting a new one; `maxSteps` when the resume also carried it on. */
    "session.resume": { session: SessionId; maxSteps?: number };
    /**
     * Older events, OLDEST-FIRST within the page so a client applies them in stream order, from a page that ends
     * just before `before`.
     *
     * `from` is this page's first event's position, which is what a client passes back as the next `before`.
     * `epoch` is the runtime's, and a client holding a different one throws away what it has rather than stitching
     * two histories together. `more` says another page exists BELOW this one; `truncated` says it does not exist
     * anywhere any more, which is a different sentence and the one a reader has to be told.
     */
    "session.backfill": { session: SessionId; epoch: string; events: MlDebugEvent[]; from: number; more: boolean; truncated: boolean };
    /** What a transport cannot know about a runtime, from the runtime. `nowMs` is its OWN clock at the moment it
     *  answered, which is how `clockOffsetMs` is estimated: the round trip bounds the error. */
    "runtime.info": { kind: RuntimeInfo["kind"]; contractVersion: number; capabilities: RuntimeCapabilities; nowMs: number };
    /** Windows in order, the focused one first; each window's tabs in strip order. `groups` only where the runtime
     *  can name them (in this browser, after the optional `tabGroups` permission was granted). */
    /** `withheld`: open tabs left out because this runtime may not read them (site access limited to "on click" or
     *  some sites). Absent or 0 when it may read every site; a browser's own pages are left out without being counted. */
    "tabs.list": { tabs: TabInfo[]; groups?: TabGroupInfo[]; withheld?: number };
    "device.list": { devices: DeviceInfo[] };
    /** `complete`: every chunk is in and the bytes hash to `sha256`; `held`: how many chunks the runtime holds */
    "file.put": { held: number; complete: boolean };
    /** the chunk indices held, and the count they were sent as (0 and none when it holds nothing of the file) */
    "file.have": { held: number[]; count: number; complete: boolean };
    /** The new window, so a list can say when it next needs attention without asking again, and the new CHAIN, which
     *  is the renewal itself: each certificate base64 of its protobuf encoding, leaf first, as a keyring holds one. A
     *  certificate carries only public keys, so this is not secret material; it travels sealed because every answer
     *  does. Absent from an older runtime that answered the window alone, which a client reads as "nothing to store". */
    "device.renew": { notAfterMs: number; chain?: string[] };
    "device.revoke": Record<string, never>;
    "device.scopes": { scopes: Scope[] };
    "tab.focus": Record<string, never>;
    "tab.screenshot": { image: ImageDataUrl; width: number; height: number; ts: number };
    "page.highlight": Record<string, never>;
    /** `add`: the entry's id. `remove`: `removed`, or `confirm` with the ids a widening removal would let decide, when
     *  `confirm` was not sent. */
    "policy.files": { id: string } | { removed: true } | { removed: false; confirm: { exposes: string[] } };
    "files.list": FilesListing;
    /** `structured` is the parsed JSON when a `schema` was sent */
    "side.call": { content: string; structured?: unknown; usage?: TokenUsage | null };
}

export interface CommandError {
    /**
     * - `unsupported`: the runtime does not know or offer this command (or this option, such as a headless target)
     * - `forbidden`: this client lacks the scope, or the grant does not cover the session
     * - `not-found`: no such session, gate, tab or runtime
     * - `invalid`: malformed arguments
     * - `conflict`: not possible in the session's current state (continue on a run that is not capped)
     * - `unavailable`: the runtime is offline or unreachable
     * - `aborted`: the caller's signal fired first; the command may still have been delivered
     * - `failed`: it ran and failed; `message` says why
     */
    code: "unsupported" | "forbidden" | "not-found" | "invalid" | "conflict" | "unavailable" | "aborted" | "failed";
    /** untrusted text from the runtime */
    message: string;
}

export type CommandResult<T extends CommandType> =
    /** `note` is something the person should be told about a command that succeeded: a hub client sends images as a
     *  smaller copy when the originals would not fit the hub's message limit. */
    | { ok: true; data: CommandResultData[T]; note?: string }
    | { ok: false; error: CommandError };

/* ------------------------------ the host ------------------------------ */

export type Unsubscribe = () => void;

/** The host's own connection. The local host is always `online`. */
export type HostStatus =
    | { state: "connecting" }
    | { state: "online" }
    | { state: "offline"; reason?: string; retryAt?: number };

/** How far one attached file's upload has got, for a host that sends files ahead in chunks (the hub's `file.put`):
 *  `fraction` is the share of its chunks the runtime has accepted, 0 to 1 (`uploadFraction`, file-frame.ts). `index` is
 *  the file's position among the files of the command being sent (0-based): names can repeat, positions cannot. */
export interface FileProgress { name: string; index: number; fraction: number }

/** What a send may carry beside its command: a cancel, and where a file's upload reports how far it has got. A host
 *  that sends files inline reports nothing. */
export interface SendOptions { signal?: AbortSignal; progress?: (p: FileProgress) => void }

/** A source of sessions. The chat page's local host and the hub host implement it; the UI depends on nothing else.
 *
 *  Subscriptions deliver their current state first and then changes. A listener is never called synchronously
 *  from inside the subscribing call, and never again after its `Unsubscribe` returns. */
export interface SessionHost {
    /** who this client is to the runtimes it reaches */
    readonly self: Principal;
    status(listener: (status: HostStatus) => void): Unsubscribe;
    /** every runtime this client can see, as a whole list on each change (it is short) */
    runtimes(listener: (runtimes: RuntimeInfo[]) => void): Unsubscribe;
    /** the session index, for every runtime or one */
    sessions(listener: (update: SessionIndexUpdate) => void, opts?: { runtime?: RuntimeId }): Unsubscribe;
    /** one session's events, from `since` when the client already holds part of the stream */
    events(session: SessionId, listener: (message: SessionStreamMessage) => void, opts?: { since?: StreamPosition }): Unsubscribe;
    /** Send a command. Never rejects: every failure, abort included, resolves as `{ ok: false }`. */
    send<C extends Command>(command: C, opts?: SendOptions): Promise<CommandResult<C["type"]>>;
    /**
     * Is this runtime the one this client runs IN: the browser whose own page this is? The HOST's knowledge, never
     * the runtime's report, so it is not a field of `RuntimeInfo`: a runtime reached through a hub that said it was
     * local would be claiming the client's default for itself. Absent, or false: not this client.
     */
    isLocal?(runtime: RuntimeId): boolean;
}
