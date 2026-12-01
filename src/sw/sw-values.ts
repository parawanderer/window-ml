// sw-values.ts — the service worker's side of the value store (docs/spec/POINTER_VALUES.md, slice 4): what gets stored,
// who holds it, when it goes, and how large the store may grow.
//
// `value-store.ts` is the mechanism and knows nothing about the extension. This module binds it: the budget comes from
// the `valueStoreBudgetMB` setting, capped under the browser's own quota; every eviction is written to the housekeeping
// log; a background run claims the values its pointers name and releases them when its session is dropped; and the idle
// sweep runs when the worker starts and on an alarm, because nothing else is awake to run it.

import { ValueStore, ValueTooLarge, ValueMissing, type ValueFormat, type ValueRow } from "../pointers/value-store";
import type { StoredReadPlan } from "../table/table-plan";
import { cachedStoredColumns } from "../table/table-decode-cache";
import { fakeValue, type FakedForm } from "../secret-fake";
import type { FetchedBody } from "./sw-fetch";
import { recordHousekeeping } from "./sw-housekeeping";
import { DEFAULT_CONFIG } from "../contract/contract-config";
import { defineState } from "../state-registry";
import { defineJob } from "../job-registry";

defineState({
    id: "run.values", scope: "session", realm: "worker", audience: "model", lostOn: [],
    describe: "Large values the run holds in the value store (whole fetched tables and fetched text bodies past their preview): size, format, where each came from, and whether another session holds it too.",
    read: async ({ runId }) => {
        if (!runId) return undefined;
        const rows = ((await values()?.rows().catch(() => [])) ?? []).filter((r) => r.sessions.includes(runId));
        return rows.length ? rows.map((r) => ({
            key: r.key, bytes: r.bytes, format: r.format, source: r.source ?? null, createdAt: r.createdAt,
            lastReadAt: r.lastReadAt, sharedWith: r.sessions.length - 1,
        })) : undefined;
    },
});

/** At most this share of the browser's quota for this origin, whatever the setting says. */
const QUOTA_SHARE = 0.5;
const SWEEP_ALARM = "value-store-sweep";
const SWEEP_EVERY_MIN = 60;

/** The budget in bytes: the setting, lowered to half the origin's quota when the browser reports a smaller one. Also sent
 *  with a Python run, since the offscreen document that stores a returned frame cannot read the settings. */
export async function budgetBytes(): Promise<number> {
    const { valueStoreBudgetMB } = await chrome.storage.sync.get({ valueStoreBudgetMB: DEFAULT_CONFIG.valueStoreBudgetMB }) as { valueStoreBudgetMB: number };
    const set = Math.max(0, Number(valueStoreBudgetMB) || 0) * 1024 * 1024;
    const quota = await navigator.storage?.estimate?.().then((e) => e.quota).catch(() => undefined);
    return quota ? Math.min(set, Math.floor(quota * QUOTA_SHARE)) : set;
}

let store: ValueStore | null = null;
/** The worker's store, or null where there is no IndexedDB (the unit tests' vm realm). */
function values(): ValueStore | null {
    if (!store && typeof indexedDB !== "undefined") store = new ValueStore({
        budgetBytes,
        onEvict: (e) => recordHousekeeping({ subsystem: "value-store", kind: "evict", reason: e.reason, key: e.key, bytes: e.shared ? 0 : e.bytes, ...(e.source || e.shared ? { detail: { ...(e.source ? { source: e.source } : {}), ...(e.shared ? { shared: true } : {}) } } : {}) }),
    });
    return store;
}

/**
 * Store a fetched table's whole body, unclaimed, and return its key. Undefined when there is no store, or the body does not
 * fit the budget at all (logged): the fetch still succeeds with its preview, and a later read by pointer fails loudly.
 */
export async function storeFetchedBody(body: FetchedBody, source: string): Promise<string | undefined> {
    const s = values();
    if (!s) return undefined;
    try {
        return (await s.put(new Blob([body.bytes]), { format: body.format, source })).key;
    } catch (e) {
        recordHousekeeping({ subsystem: "value-store", kind: "refuse", reason: e instanceof ValueTooLarge ? "budget" : "error", key: source, detail: { message: String((e as Error)?.message ?? e).slice(0, 200) } });
        return undefined;
    }
}

/**
 * Store the whole of a text capture the model is shown only a preview of (fetch_url past its 4,000 characters), and return
 * its key (docs/spec/POINTER_VALUES.md, slice 9). The same store, budget and refusal as a fetched table's body.
 * @param text the whole text the preview was cut from
 * @param source where it came from (the URL), for the housekeeping log and an eviction's message
 */
export function storeText(text: string, source: string): Promise<string | undefined> {
    return storeFetchedBody({ bytes: text, format: "text" }, source);
}

/**
 * The whole of a stored text, for a session that holds it. Throws the store's ValueMissing (with its reason) for one that
 * is gone, and the same "not in the store" for one the session does not hold, so a key a run was never given reads as
 * absent rather than as someone else's.
 * @param key the value's key
 * @param session the run reading it
 */
export async function readStoredText(key: string, session: string, charge?: (bytes: number) => void): Promise<string> {
    const s = values();
    if (!s) throw new Error("there is no value store in this context");
    const holders = await valueHolders(key);
    if (holders && !holders.includes(session)) throw new ValueMissing(key, null);
    const { blob } = await s.get(key);
    charge?.(blob.size);
    return blob.text();
}

/**
 * The bytes of a stored value, for a session that holds it, with the same "not in the store" as {@link readStoredText}
 * for one it does not: an attachment's original bytes, for `ml.sh.put`.
 * @param key the value's key
 * @param session the run reading it
 */
export async function readStoredBytes(key: string, session: string): Promise<Uint8Array> {
    const s = values();
    if (!s) throw new Error("there is no value store in this context");
    const holders = await valueHolders(key);
    if (holders && !holders.includes(session)) throw new ValueMissing(key, null);
    const { blob } = await s.get(key);
    return new Uint8Array(await blob.arrayBuffer());
}

/** A run's pointer names a stored value: hold it for that session, when `may` (given the value's holders) allows it. */
export function claimValue(key: string, session: string, may?: (holders: readonly string[]) => boolean): void {
    void values()?.claim(key, session, may).catch(() => {});
}

/**
 * Which values a run hosted here may hold through a pointer it keeps. The key comes from the step's render descriptor,
 * which a page's envelope writes when the page answers the call, so naming a key is not enough: the value must be one
 * nobody holds yet (the worker stored it for this run's own call a moment ago, and the key went nowhere else), or, for
 * a run the page built, one the worker disclosed to the run's own tab (`pageValueSession`). Another run's value, and
 * for a run the worker built anything the page was given, is refused (docs/dev/pointers.md, the value store's "Claim").
 * @param tabSession the run's tab's session when the PAGE built the run; null for a run the worker drives
 */
export function runMayClaim(tabSession: string | null): (holders: readonly string[]) => boolean {
    return (holders) => !holders.length || (tabSession != null && holders.includes(tabSession));
}

/**
 * A page's tool envelope without a stored-value key the run may not hold: a `table` render's `value`, a Python Out's
 * `df.value`, in either slot. The render goes into the step event, and from there to the sidebar's table view, the
 * answer's embeds and the exports, where "copy all rows" reads the value by that key alone; so a key the claim would
 * refuse (`runMayClaim`) must not ride the render either, whether or not the step mints a pointer. A key that is not
 * stored stays, so a read through it fails with the store's reason.
 * @param env what the page answered
 * @param session the run, whose own values always stay
 * @param may the run's claim rule
 * @returns the envelope, copied where a key was dropped
 */
export async function withHeldValuesOnly<T>(env: T, session: string, may: (holders: readonly string[]) => boolean): Promise<T> {
    if (!env || typeof env !== "object") return env;
    const keep = async (key: unknown): Promise<boolean> => {
        if (typeof key !== "string") return false;
        const holders = await valueHolders(key);
        return holders === null || holders.includes(session) || may(holders);
    };
    const strip = async (d: unknown): Promise<unknown> => {
        if (!d || typeof d !== "object") return d;
        const r = d as { type?: unknown; value?: unknown; df?: { value?: unknown } };
        if (r.type === "table" && "value" in r && !(await keep(r.value))) { const { value: _v, ...rest } = r; return rest; }
        if (r.type === "python-out" && r.df && typeof r.df === "object" && "value" in r.df && !(await keep(r.df.value))) {
            const { value: _v, ...df } = r.df;
            return { ...r, df };
        }
        return d;
    };
    const e = env as { renderIn?: unknown; renderOut?: unknown };
    const renderIn = await strip(e.renderIn), renderOut = await strip(e.renderOut);
    return renderIn === e.renderIn && renderOut === e.renderOut ? env
        : { ...env, ...("renderIn" in e ? { renderIn } : {}), ...("renderOut" in e ? { renderOut } : {}) };
}

/** The sessions holding a stored value, or null when the key is not stored (or there is no store). */
export async function valueHolders(key: string): Promise<string[] | null> {
    const row = (await values()?.rows().catch(() => []))?.find((r) => r.key === key);
    return row ? row.sessions : null;
}

/** Named columns of a stored table, every row up to the plan's limit, from the worker's decode of the bytes as stored
 *  (decoded on the first read, `table-decode-cache.ts`), as code reads them: each registered value in a cell replaced
 *  by the session's fake (ruling 133). The decode is cached as stored; the fake is made on each read. The store is asked
 *  first on every read, so a value that is gone throws the store's ValueMissing (with its reason) even while its decode
 *  is cached; the decoder's error for an unknown column or an oversized read.
 *  @param forms the reading run's session's forms with their fakes (`sessionFakeForms`), or null when they could not be
 *    read, and then nothing is read */
export async function readStoredColumns(key: string, names: string[], opts: { delimiter?: string; headerless?: boolean }, forms: readonly FakedForm[] | null, plan: StoredReadPlan = {}): Promise<{ rowCount: number; columns: Record<string, unknown[]> }> {
    if (!forms) throw new Error("the registered secrets could not be read, so this read is withheld.");
    const s = values();
    if (!s) throw new Error("there is no value store in this context");
    const { row, blob } = await s.get(key);
    const read = await cachedStoredColumns(row.blob ?? row.key, () => blob.arrayBuffer(), row.format, names, opts, plan);
    // The column names are the caller's own, so only the cells are faked: a list per column, never an object's keys.
    const columns: Record<string, unknown[]> = {};
    for (const [name, cells] of Object.entries(read.columns)) columns[name] = fakeValue(cells, forms);
    return { rowCount: read.rowCount, columns };
}

/** A session is gone: release what it held, except the rows named in `keep`. */
export function releaseSessionValues(session: string, keep?: readonly string[]): void {
    void values()?.releaseSession(session, keep).catch(() => {});
}

/**
 * Keep a file the person attached to a run, held for that run's session: exempt from idle and budget eviction, and
 * charged to the budget now, so a file the store cannot hold is refused here rather than lost later.
 * @param blob the bytes, or the read document as JSON
 * @param format `bytes` for the file, `paged` for the document
 * @param source the file's name, for the housekeeping log
 * @param session the run that holds it
 * @throws {ValueTooLarge} the store cannot hold it beside what it already keeps; an Error where there is no store
 */
export async function storeHeld(blob: Blob, format: ValueFormat, source: string, session: string): Promise<ValueRow> {
    const s = values();
    if (!s) throw new Error("there is no value store in this context");
    return await s.put(blob, { format, source, session, held: true });
}

/**
 * Release the held rows whose session nothing can end any more: a held row is exempt from idle and budget eviction
 * while it names a session, so one whose session died with the worker (an ephemeral chat's PDF, a run that left no
 * snapshot, a record whose write failed) would otherwise be charged to the budget for good. The rows are read first
 * and `live` is asked at the moment of each release, so a session that starts while this runs is live by then and
 * keeps what it holds.
 * @param live whether something can still end the session (a chat in memory, a saved session, a run, an open tab)
 * @param store the value store (a test seam)
 * @returns the sessions released
 */
export async function releaseOrphanedHeld(live: (session: string) => boolean, store: Pick<ValueStore, "rows" | "releaseSession"> | null = values()): Promise<string[]> {
    if (!store) return [];
    const sessions = new Set((await store.rows()).flatMap((r) => (r.held ? r.sessions : [])));
    const released: string[] = [];
    for (const session of sessions) {
        if (live(session)) continue;
        await store.releaseSession(session);
        released.push(session);
    }
    return released;
}

/**
 * A worker start's pass over the value store: the held rows no session can end released, then the sweep. The sweep runs
 * whatever the release did: a live set that cannot be read (no session store, a store that will not open) or a release
 * that fails releases nothing, and never stops the idle and budget eviction that follows.
 * @param liveSessions what can still end a held row's session (absent: release nothing)
 * @param sweep the idle and budget sweep
 * @param store the value store (a test seam)
 */
export async function firstValuePass(liveSessions: (() => Promise<(session: string) => boolean>) | undefined, sweep: () => void,
    store: Pick<ValueStore, "rows" | "releaseSession"> | null = values()): Promise<void> {
    try {
        if (liveSessions) await releaseOrphanedHeld(await liveSessions(), store);
    } catch { /* cannot tell a live session from an ended one: release nothing */ }
    sweep();
}

/**
 * The idle sweep, now and every hour. The alarm is what catches orphans when nothing else runs: a worker evicted mid-run
 * never releases its session, and its values would otherwise wait for the next write. Call once, at the worker's top
 * level, so the alarm listener is registered on every start.
 * @param liveSessions what can still end a held row's session, for the first pass to release the rest
 *   ({@link releaseOrphanedHeld}); it throws when that cannot be told (no session store), and then nothing is released
 */
export function startValueSweeps(liveSessions?: () => Promise<(session: string) => boolean>): void {
    if (!values()) return;
    defineJob({
        id: "value-store.sweep",
        title: "Stored-value sweep",
        trigger: "when the worker starts and every hour",
        log: { subsystem: "value-store", done: ["evict"] },
        live: async () => {
            const a = await chrome.alarms?.get(SWEEP_ALARM).catch(() => undefined);
            return a ? { nextDue: a.scheduledTime } : {};
        },
    });
    const sweep = () => { void values()?.sweep().catch(() => {}); };
    void firstValuePass(liveSessions, sweep);
    if (!chrome.alarms) return;
    chrome.alarms.onAlarm.addListener((a) => { if (a.name === SWEEP_ALARM) sweep(); });
    void chrome.alarms.get(SWEEP_ALARM).then((a) => { if (!a) void chrome.alarms.create(SWEEP_ALARM, { periodInMinutes: SWEEP_EVERY_MIN }); }).catch(() => {});
}

// TEST-ONLY (reachable only from the service worker's realm via serviceWorker.evaluate, like __mlEvictForTest; no page can
// reach it, and nothing in the product calls it): the "explicit test path" the spec names for slice 4, before any tool
// reads a stored value. `read` answers with the row and size, or the error a real reader would get, since a Blob does not
// cross `evaluate`.
(globalThis as unknown as { __mlValues?: unknown }).__mlValues = {
    rows: async () => (await values()?.rows()) ?? [],
    read: async (key: string) => {
        const s = values();
        if (!s) return { error: "no value store in this realm" };
        try { const { row, blob } = await s.get(key); return { row, bytes: blob.size }; }
        catch (e) { return { name: (e as Error).name, error: (e as Error).message }; }
    },
};
