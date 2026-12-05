// sw-privacy.ts — privacy mode: which tabs no run may see or act on, read by every worker choke point (docs/spec/PRIVACY_MODE.md).

import { defineState } from "../state-registry";
import { noteRunMechanic } from "./sw-runs";
import { recordRunLog } from "./sw-run-log";

/** The one `chrome.storage.local` key. No key means off. */
export const PRIVACY_KEY = "privacyMode";

/** Where the salt for the URL hashes is kept (`chrome.storage.local`), so the switch never holds a URL in the clear. */
export const PRIVACY_SALT_KEY = "privacyModeSalt";
/** The `chrome.storage.session` marker that says this browser session has been seen: absent means a new one (a
 *  restart, or the extension reloaded), which is when "this tab" entries are matched again by URL. */
export const PRIVACY_SESSION_KEY = "privacyModeSession";

/**
 * What the switch holds: "all tabs", or the tabs "this tab" was set on. Each such tab's current URL is kept as a salted
 * hash (`urls`, by tab id), so that after a restart, when tab ids are new, the tab restored on that URL is covered again
 * (`pending`: the hashes of entries not yet matched in this browser session).
 */
export interface PrivacyState { all: boolean; tabs: number[]; urls: Record<string, string>; pending: string[] }

/** The choke point that refused a call, as the run log names it (docs/spec/PRIVACY_MODE.md, "The choke points"). */
export type PrivacyGate = "delegate" | "cdp" | "capture" | "isolated-exec" | "inject" | "page-identity" | "placement" | "session-fetch";

/** What the model reads for every call gates 1 to 8 refuse. It names no tab, URL, title or gate. */
export const PRIVACY_REFUSAL = "Privacy mode is on: the person has paused your access to this. Do not retry it or reach it another way. Continue without it, or finish and say what you could not do.";

const OFF: PrivacyState = { all: false, tabs: [], urls: {}, pending: [] };
/** What a value that cannot be read as the switch counts as: on, everywhere. The switch fails closed. */
const CLOSED: PrivacyState = { all: true, tabs: [], urls: {}, pending: [] };
/** A hash as {@link urlHash} writes it. */
const HASH = /^[0-9a-f]{64}$/;

/**
 * The stored value as the switch. Absent is off; anything present that is not the switch's shape is ON for every tab,
 * since a gate that answers "open" on a value it could not read is the bug this switch exists to prevent.
 * @param v what storage holds under the key
 * @returns the switch
 */
export function parsePrivacy(v: unknown): PrivacyState {
    if (v === undefined) return OFF;
    if (!v || typeof v !== "object") return CLOSED;
    const o = v as { all?: unknown; tabs?: unknown; urls?: unknown; pending?: unknown };
    if (typeof o.all !== "boolean" || !Array.isArray(o.tabs) || !o.tabs.every((t) => Number.isInteger(t))) return CLOSED;
    // The restart's fields are optional (a value written before them has neither), but present they must be readable.
    const urls = o.urls === undefined ? {} : o.urls, pending = o.pending === undefined ? [] : o.pending;
    if (!urls || typeof urls !== "object" || Array.isArray(urls) || !Object.values(urls).every((h) => typeof h === "string" && HASH.test(h))) return CLOSED;
    if (!Array.isArray(pending) || !pending.every((h) => typeof h === "string" && HASH.test(h))) return CLOSED;
    const tabs = [...new Set(o.tabs as number[])];
    return { all: o.all, tabs, urls: Object.fromEntries(Object.entries(urls as Record<string, string>).filter(([k]) => tabs.includes(Number(k)))), pending: [...new Set(pending as string[])] };
}

// state: cache — the worker's copy of the stored switch, kept current by storage.onChanged; the store is declared below.
let copy: PrivacyState | null = null;
// state: plumbing — the first read on a cold worker, which every gate waits for.
let loading: Promise<PrivacyState> | null = null;

// state: plumbing — writes the worker makes itself (a closed tab, a swapped id, an opened link), one at a time.
let writes: Promise<unknown> = Promise.resolve();
// state: plumbing — how many of those writes are queued or running; with none, a gate answers without touching the queue.
let queued = 0;
/**
 * The switch as it stands. On a cold worker this waits for the first read of storage before it answers, and a read
 * that fails answers ON for every tab.
 * @returns the switch
 */
export function privacyState(): Promise<PrivacyState> {
    // A tab event's write already queued (a link opened from a covered tab, a restored tab matched by URL) lands first:
    // a gate that answered from before it would leave that tab open for as long as the write takes. With nothing queued
    // the gate does not wait on the queue at all: a gate adds no turn to the path it sits on that the read itself does
    // not, so turning the gates on reorders nothing on a run's start or end (PRIVACY_MODE.md, "State").
    return queued ? writes.then(current) : current();
}

/**
 * The switch without waiting for the worker's queued writes (which themselves run inside that queue).
 * @returns the switch
 */
function current(): Promise<PrivacyState> {
    if (copy) return Promise.resolve(copy);
    loading ??= (async () => {
        try {
            // A new browser session is matched by URL first: the gate waits for it, as for the read itself.
            const matched = await startOfSession();
            // A change that landed while the read was in flight is newer than what the read returned.
            copy ??= matched;
        } catch { copy ??= CLOSED; }
        return copy;
    })().finally(() => { loading = null; });
    return loading;
}

/**
 * Whether no run may see or act on this tab: "all tabs", or "this tab" set on it.
 * @param tabId the tab; none (a tabless run's call) is covered only by "all tabs"
 * @returns true when the call must be refused
 */
export async function tabCovered(tabId: number | null | undefined): Promise<boolean> {
    const s = await privacyState();
    return s.all || (tabId != null && s.tabs.includes(tabId));
}

/**
 * Whether the person's browser session is closed to runs: "all tabs" only (no rendered or credentialed fetch, no
 * Sheets read with their cookies).
 * @returns true when "all tabs" is on
 */
export async function sessionCovered(): Promise<boolean> {
    return (await privacyState()).all;
}

/**
 * Record a refusal in the run log (the tab id and the gate, never the URL) and return the fixed text the model reads.
 * @param gate the choke point
 * @param at the tab the call was for, and the run when the caller knows it
 * @returns {@link PRIVACY_REFUSAL}
 */
export function privacyRefusal(gate: PrivacyGate, at: { tabId?: number | null; runId?: string | null } = {}): string {
    const report = { subsystem: "privacy", kind: "refused", reason: gate, ...(at.tabId != null ? { detail: { tab: at.tabId } } : {}) };
    if (at.runId) recordRunLog(at.runId, report);
    else if (at.tabId != null) noteRunMechanic(at.tabId, report);
    return PRIVACY_REFUSAL;
}

/**
 * What the PERSON reads when a run would be placed on a covered tab (gate 7): their own switch, named, since it is
 * theirs to turn off. Never shown to a model or a page.
 * @param tabId the tab, or none (a run that would open one)
 * @returns the sentence, or null when nothing covers it
 */
export async function placementRefusal(tabId: number | null): Promise<string | null> {
    const s = await privacyState();
    if (s.all) return PLACEMENT_ALL;
    return tabId != null && s.tabs.includes(tabId) ? PLACEMENT_TAB : null;
}
const PLACEMENT_ALL = "Privacy mode is on for all tabs: no run can use a tab until it is turned off.";
const PLACEMENT_TAB = "Privacy mode is on for this tab: no run can use it until it is turned off.";

/**
 * The person's sentence for something a gate already refused: {@link placementRefusal}, or the tab's sentence when the
 * switch was turned off since (the refusal happened; it is still said, never dropped).
 * @param tabId the tab, or none
 * @returns the sentence
 */
export async function placementText(tabId: number | null | undefined): Promise<string> {
    return (await placementRefusal(tabId ?? null)) ?? PLACEMENT_TAB;
}

/** A call refused by privacy mode. Its message is the fixed text, so a caller that hands an error's message to the
 *  model hands it exactly that. */
export class PrivacyRefused extends Error {
    constructor(readonly gate: PrivacyGate) { super(PRIVACY_REFUSAL); this.name = "PrivacyRefused"; }
}

/**
 * Throw {@link PrivacyRefused} (and log it) when the tab is covered.
 * @param gate the choke point
 * @param tabId the tab the call is for
 * @param runId the run, when the caller knows it
 */
export async function refuseIfCovered(gate: PrivacyGate, tabId: number | null | undefined, runId?: string | null): Promise<void> {
    if (!await tabCovered(tabId)) return;
    privacyRefusal(gate, { tabId, runId });
    throw new PrivacyRefused(gate);
}

/**
 * Change the switch from the worker's own events. The worker never turns it on or off; it only keeps the person's
 * choice attached to the same tabs.
 * @param edit the new value from the stored one, or null for no change (it may await: a hash)
 * @returns when it is stored
 */
function editState(edit: (s: PrivacyState) => PrivacyState | null | Promise<PrivacyState | null>): Promise<void> {
    queued++;
    const run = writes.then(async () => {
        // On a cold worker the restart match runs first: an event's write must not stand in for it.
        await current();
        const s = parsePrivacy((await chrome.storage.local.get(PRIVACY_KEY))?.[PRIVACY_KEY]);
        if (s === CLOSED || s === OFF) return;   // never rewrite a value we cannot read, nor write one where there was none
        const next = await edit(s);
        if (!next) return;
        copy = next;
        await chrome.storage.local.set({ [PRIVACY_KEY]: next });
    }).finally(() => { queued--; });
    writes = run.catch(() => undefined);
    return run;
}

/** The value with `tabId` bound to a URL hash (listed, with its hash kept). */
const bind = (s: PrivacyState, tabId: number, hash: string | null): PrivacyState => ({
    ...s, tabs: s.tabs.includes(tabId) ? s.tabs : [...s.tabs, tabId], urls: hash ? { ...s.urls, [tabId]: hash } : s.urls,
});
/** The value without `tabId`. */
const unbind = (s: PrivacyState, tabId: number): PrivacyState => {
    const urls = { ...s.urls };
    delete urls[tabId];
    return { ...s, tabs: s.tabs.filter((x) => x !== tabId), urls };
};

/** A closed tab's id is dropped: "this tab" ends when the tab closes. */
export const privacyTabClosed = (tabId: number): Promise<void> => editState((s) => s.tabs.includes(tabId) ? unbind(s, tabId) : null);
/** Chrome swapped the tab's id (a prerendered page put in, a discarded tab restored): the cover moves with the tab. */
export const privacyTabReplaced = (added: number, removed: number): Promise<void> =>
    editState((s) => s.tabs.includes(removed) ? bind(unbind(unbind(s, removed), added), added, s.urls[removed] ?? null) : null);
/** A tab opened from a covered tab inherits the cover: a link opened from the bank's page is the bank's page. */
export const privacyTabOpened = (tabId: number, opener: number | undefined): Promise<void> =>
    opener == null ? Promise.resolve() : editState((s) => s.tabs.includes(opener) && !s.tabs.includes(tabId) ? bind(s, tabId, null) : null);

/**
 * A tab showing a URL: a listed tab's hash is kept current (the URL a restart restores is the last one it showed), and
 * an unlisted tab whose URL matches a pending entry is covered under its id (a late restore). A pending entry stays
 * for the rest of the browser session, so two tabs restored on the same URL are both covered.
 * @param tabId the tab
 * @param url the URL it shows or is about to load
 * @returns when stored
 */
export const privacyTabAt = (tabId: number, url: string): Promise<void> => editState(async (s) => {
    const listed = s.tabs.includes(tabId);
    if (!listed && !s.pending.length) return null;
    const h = await urlHash(url);
    if (listed) return s.urls[tabId] === h ? null : bind(s, tabId, h);
    return s.pending.includes(h) ? bind(s, tabId, h) : null;
});

/**
 * A tab the person just covered gets its URL hash now, not only at its next navigation, or a restart before that would
 * lose it. Queued with the tab events, so a restart match never reads the value without it.
 * @param tabId the tab
 * @returns when stored
 */
const privacyTabFill = (tabId: number): Promise<void> => editState(async (s) => {
    if (!s.tabs.includes(tabId) || s.urls[tabId]) return null;
    const t = await Promise.resolve(chrome.tabs.get(tabId)).catch(() => null);
    const url = t ? urlOf(t) : "";
    return url ? bind(s, tabId, await urlHash(url)) : null;
});

// state: cache — the salt, read once per worker.
let salt: string | null = null;
/**
 * A URL as the switch keeps it: SHA-256 of a per-profile salt and the URL, so the stored value names no page. The salt
 * is made on first use and kept in `chrome.storage.local`.
 * @param url the URL
 * @returns the hex digest
 */
export async function urlHash(url: string): Promise<string> {
    if (!salt) {
        const got = (await chrome.storage.local.get(PRIVACY_SALT_KEY))?.[PRIVACY_SALT_KEY];
        if (typeof got === "string" && got.length >= 32) salt = got;
        else {
            salt = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
            await chrome.storage.local.set({ [PRIVACY_SALT_KEY]: salt });
        }
    }
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}\n${url}`));
    return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A tab's URL, the restored one included while it has not loaded (`pendingUrl` before `url`, measured). */
const urlOf = (t: { url?: string; pendingUrl?: string }): string => t.pendingUrl || t.url || "";

/**
 * The switch as stored, matched again by URL when this is a new browser session (no marker in `chrome.storage.session`:
 * a restart, or the extension reloaded). A listed tab still open on the URL it was hashed at keeps its id (a reload
 * keeps tab ids); every other entry becomes pending, and the pending entries of the session before are dropped. Then
 * every open tab on a pending URL is covered under its id. Measured: restored tabs exist, with their URL, by the time
 * the worker runs; one restored later (a crash restore) is caught by `onCreated`/`onUpdated`.
 * @returns the switch, matched
 */
async function startOfSession(): Promise<PrivacyState> {
    const s = parsePrivacy((await chrome.storage.local.get(PRIVACY_KEY))?.[PRIVACY_KEY]);
    // A marker that cannot be read counts as a new browser session: skipping the match would leave a restored tab
    // uncovered. The entries already pending are then kept too, so a session that was not new loses nothing.
    let unread = false;
    const seen = await Promise.resolve(chrome.storage.session?.get(PRIVACY_SESSION_KEY)).then((r) => !!r?.[PRIVACY_SESSION_KEY], () => { unread = true; return false; });
    if (seen || s === CLOSED || s === OFF) return s;
    await Promise.resolve(chrome.storage.session.set({ [PRIVACY_SESSION_KEY]: true })).catch(() => undefined);
    if (!s.tabs.length) {
        if (!s.pending.length || unread) return s;
        const cleared = { ...s, pending: [] };
        await chrome.storage.local.set({ [PRIVACY_KEY]: cleared });
        return cleared;
    }
    const open = await chrome.tabs.query({}).catch(() => [] as chrome.tabs.Tab[]);
    const hashed = await Promise.all(open.filter((t) => t.id != null && urlOf(t)).map(async (t) => ({ id: t.id!, h: await urlHash(urlOf(t)) })));
    let next: PrivacyState = { ...s, tabs: [], urls: {}, pending: [] };
    const pending = new Set<string>(unread ? s.pending : []);
    for (const id of s.tabs) {
        const h = s.urls[id];
        const still = hashed.find((t) => t.id === id);
        // The same tab (an extension reload): kept, whatever its URL hash says. A hash-less entry with no live id is lost:
        // there is nothing to match it by.
        if (still) next = bind(next, id, still.h);
        else if (h) pending.add(h);
    }
    for (const t of hashed) if (pending.has(t.h)) next = bind(next, t.id, t.h);
    next = { ...next, pending: [...pending] };
    await chrome.storage.local.set({ [PRIVACY_KEY]: next });
    return next;
}

// state: plumbing — what each choke point that HOLDS something on a tab (the debugger, an isolated exec) lets go of when
// the switch covers it.
const onChange = new Set<(s: PrivacyState) => void>();
/**
 * Be told each time the switch changes, with its new value: how a choke point that holds a tab lets go of it at once.
 * @param fn the listener
 * @returns a function that removes it
 */
export function onPrivacyChange(fn: (s: PrivacyState) => void): () => void { onChange.add(fn); return () => onChange.delete(fn); }
/**
 * Whether a tab is covered by the copy this worker holds now, with no wait: for a path that cannot await (a stream's
 * chunk). Before the first read it answers covered, which fails closed.
 * @param tabId the tab
 * @returns true when covered, or not yet known
 */
export const coveredNow = (tabId: number): boolean => !copy || coveredBy(copy, tabId);
/**
 * A tab's URL as the MODEL may read it (gate 6): none for a covered tab, which reads as no page. With no wait, so a
 * relative URL resolved against it fails rather than resolving against the covered page.
 * @param tabId the tab
 * @param url its URL as the worker knows it
 * @returns the URL, or "" when the tab is covered (or before the first read)
 */
export const shownUrl = (tabId: number, url: string): string => (coveredNow(tabId) ? "" : url);
/** Whether a tab is covered under a given value of the switch, with no read. */
export const coveredBy = (s: PrivacyState, tabId: number): boolean => s.all || s.tabs.includes(tabId);

if (typeof chrome !== "undefined") {
    chrome.storage?.onChanged?.addListener((changes, area) => {
        if (area !== "local" || !(PRIVACY_KEY in changes)) return;
        copy = parsePrivacy(changes[PRIVACY_KEY].newValue);
        for (const fn of onChange) try { fn(copy); } catch { /* one listener's failure is not another's */ }
        // A tab the person just covered has no hash yet: it gets one now, not only at its next navigation, or a restart
        // before that would lose it.
        for (const id of copy.tabs) if (!copy.urls[id]) privacyTabFill(id).catch(() => undefined);
    });
    // A tab event is queued at once, in the listener, so a gate asked after it waits for it (privacyState). Each edit
    // decides inside the queue whether it applies; with the switch known to cover no tab and match no URL, nothing is
    // queued and no storage is read.
    const mayEdit = (): boolean => !copy || copy.tabs.length > 0 || copy.pending.length > 0;
    const quiet = (p: Promise<void>): void => { p.catch(() => undefined); };
    chrome.tabs?.onRemoved?.addListener((tabId) => { if (mayEdit()) quiet(privacyTabClosed(tabId)); });
    chrome.tabs?.onReplaced?.addListener((added, removed) => { if (mayEdit()) quiet(privacyTabReplaced(added, removed)); });
    chrome.tabs?.onCreated?.addListener((tab) => {
        if (tab.id == null || !mayEdit()) return;
        const url = urlOf(tab);
        quiet(privacyTabOpened(tab.id, tab.openerTabId));
        if (url) quiet(privacyTabAt(tab.id, url));
    });
    chrome.tabs?.onUpdated?.addListener((tabId, change) => { if (change.url && mayEdit()) quiet(privacyTabAt(tabId, change.url)); });
}

defineState({
    id: "privacy.mode", scope: "browser", realm: "worker", audience: "human", lostOn: [],
    describe: "Privacy mode: \"all tabs\", or the tabs \"this tab\" was set on. No run sees or acts on a covered tab until the person turns it off.",
    read: async () => { const s = await privacyState(); return s.all || s.tabs.length ? s : undefined; },
});

/** Forget the worker's copy, as an eviction does. Tests only. */
export const __resetPrivacyCopy = (): void => { copy = null; loading = null; salt = null; };
