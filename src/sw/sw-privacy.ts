// sw-privacy.ts — privacy mode: which tabs no run may see or act on, read by every worker choke point (docs/spec/PRIVACY_MODE.md).

import { defineState } from "../state-registry";
import { noteRunMechanic } from "./sw-runs";
import { recordRunLog } from "./sw-run-log";

/** The one `chrome.storage.local` key. No key means off. */
export const PRIVACY_KEY = "privacyMode";

/** What the switch holds: "all tabs", or the tabs "this tab" was set on. */
export interface PrivacyState { all: boolean; tabs: number[] }

/** The choke point that refused a call, as the run log names it (docs/spec/PRIVACY_MODE.md, "The choke points"). */
export type PrivacyGate = "delegate" | "cdp" | "capture" | "isolated-exec" | "inject" | "page-identity" | "placement" | "session-fetch";

/** What the model reads for every call gates 1 to 8 refuse. It names no tab, URL, title or gate. */
export const PRIVACY_REFUSAL = "Privacy mode is on: the person has paused your access to this. Do not retry it or reach it another way. Continue without it, or finish and say what you could not do.";

const OFF: PrivacyState = { all: false, tabs: [] };
/** What a value that cannot be read as the switch counts as: on, everywhere. The switch fails closed. */
const CLOSED: PrivacyState = { all: true, tabs: [] };

/**
 * The stored value as the switch. Absent is off; anything present that is not the switch's shape is ON for every tab,
 * since a gate that answers "open" on a value it could not read is the bug this switch exists to prevent.
 * @param v what storage holds under the key
 * @returns the switch
 */
export function parsePrivacy(v: unknown): PrivacyState {
    if (v === undefined) return OFF;
    if (!v || typeof v !== "object") return CLOSED;
    const o = v as { all?: unknown; tabs?: unknown };
    if (typeof o.all !== "boolean" || !Array.isArray(o.tabs) || !o.tabs.every((t) => Number.isInteger(t))) return CLOSED;
    return { all: o.all, tabs: [...new Set(o.tabs as number[])] };
}

// state: cache — the worker's copy of the stored switch, kept current by storage.onChanged; the store is declared below.
let copy: PrivacyState | null = null;
// state: plumbing — the first read on a cold worker, which every gate waits for.
let loading: Promise<PrivacyState> | null = null;

/**
 * The switch as it stands. On a cold worker this waits for the first read of storage before it answers, and a read
 * that fails answers ON for every tab.
 * @returns the switch
 */
export function privacyState(): Promise<PrivacyState> {
    if (copy) return Promise.resolve(copy);
    loading ??= (async () => {
        try {
            const got = await chrome.storage.local.get(PRIVACY_KEY);
            // A change that landed while the read was in flight is newer than what the read returned.
            copy ??= parsePrivacy(got?.[PRIVACY_KEY]);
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
    if (s.all) return "Privacy mode is on for all tabs: no run can use a tab until it is turned off.";
    return tabId != null && s.tabs.includes(tabId) ? "Privacy mode is on for this tab: no run can use it until it is turned off." : null;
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

// state: plumbing — writes the worker makes itself (a closed tab, a swapped id, an opened link), one at a time.
let writes: Promise<unknown> = Promise.resolve();
/**
 * Change the "this tab" list from the worker's own events. The worker never turns the switch on or off; it only keeps
 * the person's choice attached to the same tabs.
 * @param edit the new list from the old, or null for no change
 * @returns when it is stored
 */
function editTabs(edit: (tabs: number[]) => number[] | null): Promise<void> {
    const run = writes.then(async () => {
        const s = parsePrivacy((await chrome.storage.local.get(PRIVACY_KEY))?.[PRIVACY_KEY]);
        if (s === CLOSED) return;   // never rewrite a value we cannot read: it stays closed until the person sets it
        const next = edit(s.tabs);
        if (!next) return;
        copy = { all: s.all, tabs: next };
        await chrome.storage.local.set({ [PRIVACY_KEY]: copy });
    });
    writes = run.catch(() => undefined);
    return run;
}

/** A closed tab's id is dropped: "this tab" ends when the tab closes. */
export const privacyTabClosed = (tabId: number): Promise<void> => editTabs((t) => t.includes(tabId) ? t.filter((x) => x !== tabId) : null);
/** Chrome swapped the tab's id (a prerendered page put in, a discarded tab restored): the cover moves with the tab. */
export const privacyTabReplaced = (added: number, removed: number): Promise<void> =>
    editTabs((t) => t.includes(removed) ? [...t.filter((x) => x !== removed && x !== added), added] : null);
/** A tab opened from a covered tab inherits the cover: a link opened from the bank's page is the bank's page. */
export const privacyTabOpened = (tabId: number, opener: number | undefined): Promise<void> =>
    opener == null ? Promise.resolve() : editTabs((t) => t.includes(opener) && !t.includes(tabId) ? [...t, tabId] : null);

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
    });
    // Every tab event would otherwise cost a storage read; only one that touches a listed tab is written.
    const listed = async (tabId: number | undefined): Promise<boolean> => tabId != null && (await privacyState()).tabs.includes(tabId);
    chrome.tabs?.onRemoved?.addListener((tabId) => { void listed(tabId).then((y) => { if (y) return privacyTabClosed(tabId); }); });
    chrome.tabs?.onReplaced?.addListener((added, removed) => { void listed(removed).then((y) => { if (y) return privacyTabReplaced(added, removed); }); });
    chrome.tabs?.onCreated?.addListener((tab) => { if (tab.id != null) void listed(tab.openerTabId).then((y) => { if (y) return privacyTabOpened(tab.id!, tab.openerTabId); }); });
}

defineState({
    id: "privacy.mode", scope: "browser", realm: "worker", audience: "human", lostOn: [],
    describe: "Privacy mode: \"all tabs\", or the tabs \"this tab\" was set on. No run sees or acts on a covered tab until the person turns it off.",
    read: async () => { const s = await privacyState(); return s.all || s.tabs.length ? s : undefined; },
});

/** Forget the worker's copy, as an eviction does. Tests only. */
export const __resetPrivacyCopy = (): void => { copy = null; loading = null; };
