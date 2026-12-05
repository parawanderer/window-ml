// no-tab.ts — the one tab id a run with NO tab is filed under (docs/spec/TABLESS_RUN.md, "How it would work"), and the
// predicate every tab-keyed helper asks before it pins, buffers, sends or attaches anything.

import { builtinTool } from "../tools/tool-registry";
import { nsResetLine } from "../python/ns-reset";

/**
 * The tab id of a run that has no tab: the browser's own `chrome.tabs.TAB_ID_NONE`, which no tab ever has. A number, so
 * `bgRuns`, its snapshot and the turn's tab cell keep their type; a sentinel host rather than `tabId: number | null`,
 * which would put a guard on every send. Spelled as the value, so a module that loads with no `chrome` still has it.
 */
export const NO_TAB = -1;

/**
 * Whether a tab id is the no-tab sentinel. Every helper filed by tab asks this first: a pin, a replay ring, a debugger,
 * an arrival watcher or a page send for {@link NO_TAB} has no tab to act on.
 * @param tabId the tab id a run is filed under
 * @returns true for the sentinel
 */
export const isNoTab = (tabId: number | undefined): boolean => tabId === NO_TAB;

/**
 * Whether a tool call needs the run's page: every page-realm builtin and every tool a site registered (an undeclared
 * name), and `look`/`locate` unless they look at an attached file's pages, which the worker drew. The worker's own
 * tools (`python_exec`, `fetch_url`, `task`, ...), a server's remote tools and `chat_metadata`, which the loop answers,
 * need none, and nor does `navigate`, which from no tab opens the tab the run moves onto (no-tab-nav.ts).
 * @param name the tool's name
 * @param args the call's arguments
 * @param remote whether the run's tool of that name is a server's remote tool
 * @returns true when a run with no tab cannot run it
 */
export function needsPage(name: string, args?: Record<string, unknown>, remote = false): boolean {
    if (remote) return false;
    // The loop answers chat_metadata itself (agent-loop.ts, the `meta` capability), above the dispatch: no page is involved.
    if (name === "chat_metadata") return false;
    if (name === "navigate") return false;
    if (name === "look" || name === "locate") return !Array.isArray(args?._images);
    const realm = builtinTool(name)?.realm;
    return realm === undefined || realm === "page";
}

/**
 * What the model reads for a page tool called by a run with no tab: the tool stays listed, and the result says why it
 * did not run and how the run gets a page.
 * @param name the tool's name
 * @param canNavigate whether the run has `navigate`, which from no tab opens a tab (no-tab-nav.ts)
 * @returns the tool result's text
 */
export const noPageText = (name: string, canNavigate = false): string =>
    `Error: "${name}" needs a page, and this run has no tab. The tools that need no page still work. ` +
    (canNavigate ? "A `navigate` to an absolute http(s) URL opens a tab once the person approves, or the person can bring this session to a tab." : "The person can bring this session to a tab.");

/** Appended to {@link NO_TAB_CONTEXT} for a run that has `navigate`, which from no tab opens a tab (no-tab-nav.ts). */
export const NO_TAB_NAV_CLAUSE = " `navigate` to an absolute http(s) URL opens a tab there once the person approves, and the run goes on there.";

/** The most characters of a URL a worker note gives the model; the rest is cut and the cut said. */
export const NOTE_URL_MAX = 300;

/**
 * A tab's URL as a worker note gives it to the model (MOVE_RUN.md, "What the model is told"): the browser's URL, never
 * the page's title, with its brackets and parentheses percent-encoded so it can close neither the note nor the `(…)` a
 * note puts it in, and cut to {@link NOTE_URL_MAX} characters with the cut stated, since a query string is the page's
 * words too. The cut never ends inside an escape: a `%` or `%X` left at the end goes with the cut part.
 * @param url the URL as the browser reports it
 * @returns the URL as the note prints it
 */
export const noteUrl = (url: string): string => {
    const u = url.replace(/[()[\]]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    if (u.length <= NOTE_URL_MAX) return u;
    const kept = u.slice(0, NOTE_URL_MAX).replace(/%[0-9A-Fa-f]?$/, "");
    return `${kept}…(${u.length - kept.length} more characters)`;
};

/** What a run resumed with no tab is told of its Python names when its namespace is gone (offscreen.ts `PY_HAS_RUN`). */
const NS_GONE_CLAUSE = " Its Python namespace was not kept: names defined in earlier cells are gone.";

/**
 * {@link NS_GONE_CLAUSE} naming the loss the session's record holds, which the run was not told: the cell line's own
 * words (`nsResetLine`), so the note and the line read alike.
 * @param loss the stored loss
 * @returns the clause
 */
const nsGoneClause = (loss?: { at: number; reason: string }): string =>
    loss ? ` Its Python namespace was not kept (${nsResetLine(loss.at, loss.reason).replace(/^namespace /, "")}): names defined in earlier cells are gone.` : NS_GONE_CLAUSE;

/**
 * The note a run resumed with NO tab reads at the head of its next turn (TABLESS_RUN.md, "Resuming with no page"): its
 * page context still describes the page it was on, so it is told that tab is not open. A system message, the
 * worker's words, through the moved-note slot (move-run.ts `takeMovedNote`).
 * @param o the page it ran on (its URL, printed by {@link noteUrl}), whether its Python namespace is gone, the stored
 *   loss it was not told of (named in the clause), and whether it has `navigate`
 * @returns the note
 */
export const resumedNoTabNote = (o: { fromUrl?: string; nsGone: boolean; nsLoss?: { at: number; reason: string }; navigate: boolean }): string =>
    `[this session was resumed with no tab: the tab it ran on${o.fromUrl ? ` (${noteUrl(o.fromUrl)})` : ""} is not open. The tools that need a page answer that they need one; the others work.${o.nsGone ? nsGoneClause(o.nsLoss) : ""}${o.navigate ? NO_TAB_NAV_CLAUSE : ""}]`;

/**
 * A payload without the no-tab note it last gave the model (`StartRunPayload.noTabTold`): what every way onto a tab
 * stores, so a run that had a tab and lost it is told again.
 * @param p the payload
 * @returns `p` itself when it holds none, else a copy without it
 */
export function offNoTab<T extends { noTabTold?: string }>(p: T): T {
    if (p.noTabTold === undefined) return p;
    const { noTabTold: _told, ...rest } = p;
    return rest as T;
}
