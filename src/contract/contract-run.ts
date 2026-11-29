// contract-run.ts — a RUN's identity and provenance: its hash, who is waiting on it, and what it can resume.
//
// shortHash is the single definition of the session hash format -- the thing HASH_RE validates and the
// `ml_session_<hash>` storage key is built from, so it is session identity rather than a string helper.
// RequestHint and wireHint are the other half: what the patched Ollama is told about WHO waits for each
// generation and which session it belongs to, so placement and keep-alive can later be learned from real
// use. An absent `use` means unknown, and wireHint never invents one for a caller that did not say.
//
// pushReplay and bgRunResumable are about a background run outliving the worker that started it, which is
// why STALE_BGRUN_MS is here and not a magic number at a call site.

/** WHO WAITS FOR THE OUTPUT of a request, which is the rule the server's hints are built on: a person reading it
 *  (`interactive`), a program that cannot continue without it (`agent`), nothing urgent (`utility`), throughput
 *  with nobody waiting (`batch`). */
export type RequestUse = "interactive" | "agent" | "utility" | "batch";

/**
 * WHAT A REQUEST IS FOR, told to a patched ollama (`ollama-slop:hints`, docs/FORKED-BACKENDS.md). It is recorded
 * on the server's `gen.end` beside that request's measured timings, so placement and keep-alive can be learned
 * from real usage; it never changes an answer, and a server that does not know it ignores it. Every field is
 * optional, and an ABSENT `use` means unknown — nothing is guessed on the caller's behalf.
 */
export interface RequestHint {
    use?: RequestUse;
    /** Shared by every request of one conversation or agent run: `wml-` + the session hash ({@link hintSession}).
     *  Never per message, which would make every request its own session. */
    session?: string;
    /** What this session waited on since its previous request: a person deciding (an approval gate, a follow-up
     *  turn) or a tool running. Labels the gap before this request, so "a person is deciding" is not read as "the
     *  model is no longer wanted". */
    after?: "human" | "tool";
}

/** The `session` for a window.ml session hash. The prefix tells our traffic apart from Open WebUI's own `owui-`. */
export const hintSession = (hash: string): string => `wml-${hash}`;

/**
 * The `hint` object a request carries on the wire, from what the caller said plus what only the service worker
 * knows (our per-request `request` id, and whether this browser's traffic is synthetic). Pure; the one place the
 * server's limits are applied (`use`/`after` 32 characters, `session` 128, `request` 64), so a
 * page cannot send more than the spec allows. `extend: "utility"` is a side task by construction, so it defaults
 * `use` to `utility`; anything else without a `use` stays unknown. `synthetic` marks generated traffic (benchmark
 * sweeps): served exactly like real traffic, kept out of what the server learns from.
 */
export function wireHint(hint: RequestHint | null | undefined, opts: { extend?: string | null; synthetic?: boolean; request?: string } = {}): Record<string, unknown> | null {
    const str = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
    const use = str(hint?.use, 32) ?? (opts.extend === "utility" ? "utility" : undefined);
    const session = str(hint?.session, 128);
    const after = hint?.after === "human" || hint?.after === "tool" ? hint.after : undefined;
    const request = str(opts.request, 64);
    const out: Record<string, unknown> = {
        ...(use ? { use } : {}), ...(session ? { session } : {}), ...(request ? { request } : {}), ...(after ? { after } : {}),
        ...(opts.synthetic ? { synthetic: true } : {}),
    };
    return Object.keys(out).length ? out : null;
}

/** Append a debug event to a per-tab HUD replay ring, dropping the oldest past `cap` — but NEVER dropping a
 *  run's `agent` START event. A re-adopting page (cross-page / cross-DOMAIN nav) rebuilds its corner card from
 *  this replay; without the start the reducer can't CREATE the session, so every replayed step orphans and the
 *  card renders EMPTY ("the HUD never appears after a navigate"). This bit the cross-domain case because a LONG
 *  prior session overflowed the ring and evicted the start. Re-pin any dropped start at the head (usually 0-1).
 *  Mutates `buf`. Pure — unit-tested in tests/replay.test.mjs. */
export function pushReplay(buf: unknown[], event: unknown, cap: number): void {
    buf.push(event);
    if (buf.length <= cap) return;
    const dropped = buf.splice(0, buf.length - cap);
    const lostStarts = dropped.filter(e => (e as { kind?: string })?.kind === "agent");
    if (lostStarts.length) buf.unshift(...lostStarts);   // the session-creating events survive the cap
}

/** How stale a persisted background-run snapshot may be and still auto-resume. A real MV3 eviction respawns
 *  within seconds and each step re-stamps the snapshot, so a live run's snapshot is always fresh; anything
 *  older than this is a zombie (the SW died and never came back for it) and must NOT be silently resumed. */
export const STALE_BGRUN_MS = 5 * 60 * 1000;

/** Decide whether a persisted background-run snapshot may be RESUMED on SW startup, or must be invalidated.
 *  A snapshot from a DIFFERENT extension version (a reload/update happened between writing and reading it —
 *  its code may be incompatible, and a reload is often how you kill a runaway) or a STALE one (older than a
 *  live eviction-respawn would ever be) is dropped, never resumed. An un-stamped legacy snapshot (no version)
 *  fails the version check and is purged — the self-heal for zombies written before this guard shipped.
 *  Pure — unit-tested (`tests/bgrun.test.mjs`); the SW deletes the storage key when this returns false. */
export function bgRunResumable(snap: { version?: string; ts?: number }, currentVersion: string, now: number): boolean {
    if ((snap.version || "") !== currentVersion) return false;              // cross-version → a reload/update invalidates it
    if (snap.ts != null && now - snap.ts > STALE_BGRUN_MS) return false;    // stale → no live respawn is ever this old
    return true;
}

/** How many images one message may carry, on every surface and runtime: past it a message is refused, never cut. */
export const TURN_IMAGES_MAX = 8;

/** Why a message with `n` images cannot be sent, or null: the sentence a composer shows and a runtime answers with. */
export function imagesRefusal(n: number): string | null {
    return n > TURN_IMAGES_MAX ? `a message takes up to ${TURN_IMAGES_MAX} images; remove ${n - TURN_IMAGES_MAX}` : null;
}

/** Sanitize composer image attachments relayed from the sidebar app (a pasted/uploaded screenshot):
 *  keep only `data:image/*` strings, size-capped so a runaway paste can't bloat a postMessage. The count is
 *  NOT cut: past `TURN_IMAGES_MAX` the worker refuses the message (`imagesRefusal`). Returns undefined when
 *  there's nothing valid (keeps the relayed message clean). Pure; shared by the overlay shell and the
 *  DevTools panel relays so both validate identically. */
export function cleanImages(v: unknown): string[] | undefined {
    if (!Array.isArray(v)) return undefined;
    const out = v.filter((x): x is string => typeof x === "string" && /^data:image\//.test(x) && x.length <= 8_000_000);
    return out.length ? out : undefined;
}

/** The clean, token-efficient context payload for a right-click "ask about this" — what it sends instead
 *  of a screenshot or raw HTML. Block-structured visible TEXT + the media/links the model would otherwise
 *  miss + a `selector` scope handle so the agent's DOM tools (click/read/findByText) keep working inside
 *  the resolved container. Built page-side by domToContext; travels the bus to the Commander pill. */
export interface ElementContext {
    selector: string;                              // the container's scope handle (clickSelector)
    role: string;                                  // ARIA role (roleOf) — "article", "listitem", …
    text: string;                                  // clean block-structured visible text (capped)
    anchorText?: string;                           // the leaf the user actually right-clicked
    media: { src: string; alt: string }[];
    links: { text: string; href: string }[];
}

/** Something a person attached to a message that was folded into the TEXT the model got, kept structured so the UI
 *  can draw it as an object beside their words instead of as text they never typed. Today only a right-clicked element;
 *  a `kind` so a selection or a tab can join it. A `file` is a text file's DESCRIPTOR only (docs/spec/FILE_ATTACHMENTS.md):
 *  its text is in the message's own `text` as a `<file>` block, so it is not carried twice. A PDF's descriptor too. */
export type PromptContext = PromptElementContext | PromptFileContext;
/** A right-clicked element, folded into a message. */
export interface PromptElementContext { kind: "element"; element: ElementContext }
/** A text file attached to a message. */
export interface PromptFileContext { kind: "file"; file: AttachedFileInfo }

/** A text file a person attached to a message, as a client sends it (slice 1 of docs/spec/FILE_ATTACHMENTS.md carries
 *  the DECODED text). `type` is the browser's MIME type for the file, "text/plain" when it names none. */
export interface AttachedFile { name: string; type: string; text: string }

/** A PDF a person attached to a message, as a client sends it: its BYTES as base64 (the channel is JSON), which the
 *  runtime reads page by page (FILE_ATTACHMENTS.md, "Wiring a PDF through the attach path"). Only a chat takes one. */
export interface AttachedPdf { name: string; type: string; data: string }

/** A file as a command carries it: a text file's text, or a PDF's bytes. */
export type SentFile = AttachedFile | AttachedPdf;

/** A PDF sent ahead in `file.put` chunks and named by its hash (FILE_ATTACHMENTS.md, "Over the hub: chunks in an
 *  acknowledged window"): the runtime puts its bytes back before it reads the files. */
export interface AttachedFileRef { name: string; type: string; sha256: string; bytes: number }

/** A file as a command may carry it on the wire: inline, or by reference to the chunks it was sent in. */
export type WireFile = SentFile | AttachedFileRef;

/** What a transcript keeps of an attached file: everything but the text, which the message holds. A PDF has `pages`
 *  (the count the file states) and `lines` 0. */
export interface AttachedFileInfo { name: string; type: string; bytes: number; lines: number; pages?: number }

/** How a person's message is SHOWN when the text the model got is not what they typed: their own words, and what they
 *  attached. Present only when the two differ; the message's `text`/`task` stays exactly what the model saw, which is
 *  the "raw" view and what both exports carry. */
export interface PromptDisplay {
    /** what the person typed; may be "" (an element sent with no words) */
    typed: string;
    context: PromptContext[];
    /** the names of the registered values the person sent as is ("send as is" on the composer's chip): the value is in
     *  the message, as the model read it, and this marks it by name */
    asIs?: string[];
    /** where the worker's turn scrub cut in `typed`, `[start, name]` (`start` in UTF-16 code units): the only places the
     *  bubble draws a redaction pill (SECRET_HANDLES.md, "Where the scrub cut"). Set by the worker, removed from a page's */
    cuts?: [number, string][];
}

/**
 * The words a LIST or a TITLE shows for a person's message: what they typed, or, sent with no words, what they
 * attached ("About a selected article"). Never the framed text, which opens with the attachment's whole content.
 * @param text the message as the model got it
 * @param display how it is shown, when that differs
 */
export function promptLine(text: string, display?: PromptDisplay | null): string {
    if (!display) return text;
    if (display.typed) return display.typed;
    const el = display.context.find((c) => c.kind === "element");
    if (el) return `About a selected ${el.element.role || "element"}`;
    const files = display.context.filter((c): c is Extract<PromptContext, { kind: "file" }> => c.kind === "file");
    if (files.length) return files.length === 1 ? `About ${files[0].file.name}` : `About ${files.length} files`;
    return text;
}

/** How many hex characters of a session hash are SHOWN. The rest is still copied, and still what resumes it. */
export const HASH_SHOWN = 8;

/**
 * Stable hex id per session (crypto.getRandomValues, Math.random fallback). Used to resume a conversation, to key
 * its stored record, and to name it in an archive that outlives every index it was ever in.
 *
 * SIXTEEN BYTES, shown as the first {@link HASH_SHOWN}. It was four, which is the whole of git's trick — a short
 * name you can say out loud — without git's safety net, because there was no longer form to fall back to: eight hex
 * characters WERE the identifier. Two things made that thin. The live index evicts, but the archive does not, and it
 * is keyed by this; at 32 bits a collision is around a percent by ten thousand sessions and a quarter by fifty, over
 * a store meant to hold years. And a saved session is readable by anything that knows its hash (docs/API.md), which
 * makes the number a guess budget as well as a name.
 *
 * Older ids stay valid: nothing reads a fixed width, and `HASH_RE` (session-index.ts) has always accepted up to 64.
 */
export const shortHash = (): string => {
    try {
        const b = new Uint8Array(16); crypto.getRandomValues(b);
        return [...b].map(x => x.toString(16).padStart(2, "0")).join("");
    } catch { return Array.from({ length: 4 }, () => Math.random().toString(16).slice(2, 10)).join(""); }
};

/** A session hash as runtimes mint them. No `:`, so it composes into a SessionKey. */
export const HASH_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * WHERE A PROMPT WAS TYPED — recorded per message, because one session can be driven from several places: a run
 * started from the Commander HUD and followed up from the chat app is the ordinary case, not a corner one.
 *
 * It is deliberately NOT the debug surface (`"overlay" | "devtools" | "off"`, which says where the
 * INSTRUMENTATION is). The two disagree routinely — a chat-app prompt arrives while `debugMode` is "off" — and
 * one field meaning both is how a surface ends up described by where its logs happen to be going.
 *
 * STAMPED FROM THE CHANNEL the message arrived on, never read from a field the sender set: the content shell
 * knows its own mode, the panel knows it is the panel, and a session command knows it came over the port. A
 * value a page could choose would be worth nothing, and deriving it costs nothing.
 */
export type PromptSurface =
    /** the Commander HUD's composer, in a corner card on the page itself */
    | "hud"
    /** the sidebar panel open over the page */
    | "overlay"
    /** the DevTools panel */
    | "devtools"
    /** the chat app — this browser's own page, or a client on another device (`remote`) */
    | "chat"
    /** a direct `ml.agent()` call, from a console or a userscript */
    | "console";

/** Where a prompt came from, and whether that place is on another device. `remote` only means anything for
 *  `"chat"`; every other surface is, by construction, the browser the run is in. `scopes` and `ui` describe the SENDER
 *  of a command that carried it (session-commands.ts `commandOrigin`): what its channel lets it do, and what it says it
 *  can show. `ml.current.client` is read from them (current-client.ts). */
export interface PromptOrigin {
    surface: PromptSurface; remote?: boolean;
    scopes?: readonly import("../session/session-host").Scope[];
    ui?: readonly string[];
}
