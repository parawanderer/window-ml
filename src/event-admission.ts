// event-admission.ts — which session events a page may add to a session the worker also speaks for.

import type { SiteRunEvent } from "./contract/contract-debug";

/** What a receiver knows about the session a page's event names: the worker has not spoken for it (`none`), it hosts
 *  a run the page built (`hosts`), or it built the run or emits its whole lifecycle itself (`owns`). */
export type WorkerClaim = "none" | "hosts" | "owns";

/** The events the page side of a page-built run emits itself while the worker hosts the loop: the start, and the
 *  result it assembles from the page's own run record. Not a follow-up message (`agent-say`): the worker shows every
 *  turn of a run it hosts itself, a page's with the site's name and the person's as theirs (Q2a), so a page cannot draw
 *  its own message as the person's. Every other event about such
 *  a run (a step, a gate, a stream, a turn) is produced only by the worker. */
const PAGE_LIFECYCLE: ReadonlySet<string> = new Set(["agent", "agent-result"]);

/** The kinds only the worker writes about a site's agent (contract-debug.ts `SiteRunEvent`): a start card, its outcome,
 *  the mark that a run is a site's, the site's turns shown with its name, a detached call's result, its wait for the
 *  person, a quiet note. A page
 *  that could write one could draw a start card the worker never raised, or a turn the person never sent. */
export const WORKER_ONLY_KINDS: ReadonlySet<SiteRunEvent["kind"]> = new Set<SiteRunEvent["kind"]>(["agent-start-ask", "agent-start-decided", "agent-site", "agent-person", "agent-wait", "agent-site-say", "agent-task-say", "agent-tasks", "agent-note"]);

/**
 * Whether a page-sent event may enter a session. A page that could write into a run the worker hosts could draw a step
 * the run never took, rewrite the call an approval prompt shows, or finish a run that is still waiting
 * (docs/spec/SITE_ACCESS.md, attacks 15 and 16). The shell asks this before an event reaches the card or the sidebar,
 * and the worker before one reaches the session index or a DevTools panel; each answers `claim` from what it saw.
 * @param kind the event's `kind`
 * @param claim what the receiver knows about the worker's part in the session
 * @returns true when the page may add it
 */
export function pageMayWrite(kind: unknown, claim: WorkerClaim): boolean {
    if (typeof kind === "string" && WORKER_ONLY_KINDS.has(kind as SiteRunEvent["kind"])) return false;
    if (claim === "owns") return false;
    if (claim === "hosts") return typeof kind === "string" && PAGE_LIFECYCLE.has(kind);
    return true;
}

/** A PAGE's event with the fields only the worker may say removed: why a call asks (`askWhy`, a nested ask's `why`) is
 *  the extension's voice, so a page cannot write it onto its own run's card either. A copy; the event is untouched. */
export function withoutPageWhy<T>(ev: T): T {
    const e = withoutPageCuts(ev) as { askWhy?: unknown; asks?: unknown } | null;
    if (!e || typeof e !== "object" || (!("askWhy" in e) && !Array.isArray(e.asks))) return e as T;
    const { askWhy: _w, ...rest } = e;
    return { ...rest, ...(Array.isArray(rest.asks) ? { asks: rest.asks.map((a) => { if (!a || typeof a !== "object") return a; const { why: _y, ...r } = a as { why?: unknown }; return r; }) } : {}) } as T;
}

/** A PAGE's event with the scrub's cuts removed (a step's `redactions` and `strippedInside`, a turn's `display.cuts`): only the worker's scrub says where it cut, and a view
 *  draws a pill there, so a page that could supply one could dress its own `[REDACTED:<NAME>]` as the extension's
 *  (SECRET_HANDLES.md, "Where the scrub cut"). A copy when anything is removed; the event is untouched. */
export function withoutPageCuts<T>(ev: T): T {
    const e = ev as { redactions?: unknown; strippedInside?: unknown; display?: unknown } | null;
    if (!e || typeof e !== "object") return ev;
    const d = e.display as { cuts?: unknown } | null | undefined;
    const displayCut = !!d && typeof d === "object" && "cuts" in d;
    if (!("redactions" in e) && !("strippedInside" in e) && !displayCut) return ev;
    const { redactions: _r, strippedInside: _s, ...rest } = e;
    if (displayCut) { const { cuts: _c, ...dr } = d!; (rest as { display?: unknown }).display = dr; }
    return rest as T;
}

/** The session an event belongs to: its `session.hash`, or its `id` for an event that carries no session. */
export function eventSession(ev: unknown): string | undefined {
    const e = ev as { id?: unknown; session?: { hash?: unknown } } | null;
    const h = e?.session?.hash ?? e?.id;
    return typeof h === "string" ? h : undefined;
}
