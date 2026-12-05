// sw-python.ts — the worker's side of python_exec: the offscreen Pyodide host (the service worker cannot run
// WASM), the choke point that decides whether a caller may run `full` mode, and the live stdout relay back to
// whoever is awaiting the run. Created lazily on first use and reused after.

import { senderTrust, tabGrants } from "./sw-consent";
import { isExtensionSender } from "./sw-site-access";
import { recordHousekeeping, sessionArea } from "./sw-housekeeping";
import { ensureOffscreen, forgetOffscreen, isOffscreenSender } from "./sw-offscreen";
import { secretFormsNow } from "./sw-scrub";
import { maskName } from "../secret-mask";
import { fakeValue, type FakedForm } from "../secret-fake";
import { sessionFakeForms } from "./sw-fake-key";
import { activeRuns, attachedFilesOf, execReads, isWorkerRun, onSessionRelease, pageValueSession, runControllers, type ReleaseReason } from "./sw-runs";
import { valueHolders, budgetBytes as valueBudgetBytes, claimValue } from "./sw-values";
import { PY_PACKAGE_LOADS } from "../python/python-env";
import { defineJob } from "../job-registry";
import { pyCodeCovers } from "./grant-extract";
import { pythonCellInDialect } from "../agent/python-dialect";
import { fakeKeyOf, openWireClient } from "./ml-wire-serve";
import { hoistKey, tableOpts } from "../python/table-answer";
import type { HoistedAnswer, TableAnswer, TableReadOpts } from "../python/table-answer";
import { recordRunLog } from "./sw-run-log";
import { hydrateTasks, rehydratedCellTask } from "./sw-tasks";
import { plainPyOutcome } from "./sw-python-late";
import { dialectLibraries } from "./sw-libraries";
import type { DialectLibrary } from "../python/python-dialect-run";
import type { CellCancelAnswer } from "../python/py-lease";
import { defineState } from "../state-registry";
import { DEFAULT_CONFIG, filesQuotaBytes } from "../contract/contract-config";
import { idleMinutes } from "../python/py-reap";
import { dropRunInstalls, runInstalls } from "./sw-pkg-installs";

// LIVE python_exec stdout streaming: maps a run's streamId (the page requestId) → its tabId, so a PY_STDOUT
// chunk the offscreen doc forwards can be relayed to the RIGHT page. Set when a streaming PYTHON_EXEC starts,
// deleted when it resolves. Only populated for opt-in streaming runs (a bounded, short-lived map).
/** streamId → where its live stdout goes. A TAB id relays through that tab's content script (a page's
 *  `ml.pythonExec`, i.e. the agent's tool); NULL means the caller was one of our OWN surfaces — the sidebar's
 *  Python bench — which is not reachable that way and is broadcast to instead. Both callers ask for the same
 *  worker tee; only the last hop differs. */
// Runs whose current turn asked to keep its Python worker (py-reap.ts): the run log says so once per turn.
const keptRuns = new Set<string>();   // state: plumbing — cleared when the turn ends (endPythonTurn) or the session is released (deletePythonRun)
// Runs one of whose cells ran with the JavaScript bridges lifted (bridge-names.ts): the namespace, which outlives an
// evicted worker, can hold what that cell took, so the mark is kept in storage.session beside this worker's copy.
const BRIDGED_KEY = "ml_py_bridged";
const bridgedRuns = new Set<string>();   // state: python.bridged — this worker's copy of BRIDGED_KEY
defineState({
    id: "python.bridged", scope: "run", realm: "worker", audience: "human", lostOn: ["browser-restart"],
    describe: "Whether a cell of the run ran with the browser's JavaScript reachable, so later cells' approval cards say what it may have kept.",
    read: async ({ runId }) => (runId && await pythonRunBridged(runId)) || undefined,
});

// Every read-modify-write of BRIDGED_KEY waits for the one before, so two runs marked or forgotten in the same tick
// cannot lose each other's edit.
let bridgedWrites: Promise<void> = Promise.resolve();   // state: plumbing — orders this worker's writes of BRIDGED_KEY

/** Apply one edit to the stored list of marked runs, after every earlier edit. @param edit the new list, or null to
 *  leave it as it is */
function editBridged(edit: (ids: string[]) => string[] | null): Promise<void> {
    bridgedWrites = bridgedWrites.then(async () => {
        try {
            const area = sessionArea();
            const held = (await area.get([BRIDGED_KEY]))[BRIDGED_KEY];
            const next = edit(Array.isArray(held) ? held.filter((x): x is string => typeof x === "string") : []);
            if (next) await area.set({ [BRIDGED_KEY]: next });
        } catch { /* storage unavailable: this worker's copy holds it */ }
    });
    return bridgedWrites;
}

/** Mark a run whose cell is about to run with the JavaScript bridges lifted. Awaited, so a worker evicted right after
 *  still finds the mark. @param runId the run */
export async function markPythonBridged(runId: string): Promise<void> {
    if (!runId || bridgedRuns.has(runId)) return;
    bridgedRuns.add(runId);
    await editBridged((ids) => ids.includes(runId) ? null : [...ids, runId]);
}

/** Whether a cell of the run ran with the bridges lifted, read from storage when this worker has not seen it (it was
 *  evicted since). @param runId the run @returns true once marked, until the run's namespace is dropped */
export async function pythonRunBridged(runId: string): Promise<boolean> {
    if (bridgedRuns.has(runId)) return true;
    try {
        const held = (await sessionArea().get([BRIDGED_KEY]))[BRIDGED_KEY];
        if (Array.isArray(held) && held.includes(runId)) { bridgedRuns.add(runId); return true; }
    } catch { /* storage unavailable */ }
    return false;
}

/** Test seam: forget this worker's copy of every mark, as an eviction does; storage.session keeps them. */
export function evictBridgedCopyForTest(): void {
    bridgedRuns.clear();
}

/** Drop a run's mark with its namespace. @param runId the run */
async function forgetPythonBridged(runId: string): Promise<void> {
    bridgedRuns.delete(runId);
    await editBridged((ids) => ids.includes(runId) ? ids.filter((x) => x !== runId) : null);
}
const pyStreamTabs = new Map<string, number | null | ((chunk: string, ts?: number) => void)>();

defineJob({
    id: "pyodide.prewarm",
    title: "Python pre-warm",
    trigger: "when a run whose tools include python_exec starts, and when the Commander opens",
    // One step, started and logged by the worker once the offscreen document says it began: nothing to cut off.
    log: { subsystem: "pyodide", done: ["prewarm"], also: ["prewarm-used", "cold-start"] },
});

/** PYTHON_PREWARM: boot the offscreen Pyodide host ahead of a run that will need it. `sendResponse` reports
 *  whether this call is what actually started it. */
export function pythonPrewarm(message: any, sender: chrome.runtime.MessageSender | undefined, sendResponse: (r: any) => void): void {
    // Start Pyodide ahead of a run likely to need it: a run whose tools include python_exec starting, or the
    // Commander opening (its runs always have it). Only those two — booting the runtime and its packages
    // costs real memory, so a mere ml.* read never pays it. Idempotent in the worker, and logged only when it
    // actually started something. A page can send this, and could already start the runtime by running code.
    const trigger = (message.payload as { trigger?: string } | undefined)?.trigger;
    if (trigger !== "run-start" && trigger !== "commander") { sendResponse({ error: "PYTHON_PREWARM needs a trigger: run-start or commander." }); return; }
    // Prewarm warms the SPECIFIC principal's worker the next run will use. A page's run-start is its tab's
    // sandbox; the Commander is our own surface's. Every cell runs hardened.
    const principal = trigger === "commander" ? "own" : sender?.tab?.id != null ? `page:${sender.tab.id}` : "own";
    ensureOffscreen()
        .then(() => chrome.runtime.sendMessage({ type: "PY_PREWARM", principal, hardened: true }))
        .then((r: { prewarm?: string } | undefined) => {
            if (r?.prewarm === "started") recordHousekeeping({ subsystem: "pyodide", kind: "prewarm", reason: trigger });
            sendResponse({ data: r?.prewarm ?? null });
        })
        .catch((e) => sendResponse({ error: String((e as Error)?.message || e) }));
}

/** Who a `PYTHON_EXEC` is for: a page or one of our surfaces through the router, or a run's tool answered in the worker. */
export interface PythonCaller {
    /** One of the extension's own surfaces (the bench): trusted with everything here. */
    ownSurface: boolean;
    /** The tab it is for, when it has one. */
    tabId?: number;
    /** Not a trusted surface or a whitelisted domain: a cell outside the dialect needs a grant. Asked only when it matters. */
    untrusted: () => Promise<boolean>;
    /** Whether a cell outside the dialect is approved for exactly this code. Absent: the call grants on the tab (`tabGrants(tabId).pyCode`, sw-consent.ts). */
    pyCodeOk?: (code: string) => boolean;
    /** A person approved this cell with its card's JavaScript-bridge line showing (bridge-names.ts): it runs with the
     *  readonly worker's refusal of `js`/`pyodide.ffi` lifted, for this cell alone. Set only by a run's worker tools,
     *  never from anything a page sends. */
    bridges?: boolean;
    /** A run the worker drives, whose own gate decided an inside-the-dialect cell (autoApprovePython or the person): no tab grant
     *  is asked for it. Absent: a page-started cell, which runs only under a grant. */
    runGated?: boolean;
    /** Whether this caller may read a stored table held by `holders`. Absent: a run hosted on its tab, or the tab the
     *  key was disclosed to. */
    valueOk?: (holders: string[], key: string) => boolean;
    /** Where live stdout goes: a tab, one of our surfaces (null), or a function (a run's own output, in the worker). */
    stream?: number | null | ((chunk: string, ts?: number) => void);
    /** Record a returned frame's key as disclosed to the tab (`pageValueSession`). False for a run in the worker, whose
     *  loop claims it under the run's own session. */
    disclose: boolean;
    /** The run the cell's `ml` calls are for (sw-ml-wire.ts): a run the worker hosts, never one a page names. Absent:
     *  none, so the cell's `ml` has no `dereference`. */
    wireRun?: string;
    /** The running step of `wireRun` that started the cell, recorded on its wire client: where an ask it raises is shown. */
    wireStep?: { seq: number; local: { step: number; seq: number } };
    /** The cell's tab URL now, for its `ml.config()`. */
    tabUrl?: () => string;
    /** A LEASED cell's id (py-lease.ts): a worker-hosted run's python_exec, whose start the offscreen document reports
     *  (`PY_STARTED`, to {@link onPyCellStarted}) and which a cancel and a tail reach by it. Set only by worker code. */
    cell?: string;
    /** The cap on how long the leased cell may run detached, in ms (the person's `detachedTaskMaxMin`): sent with its PY_RUN,
     *  which the offscreen document clamps to its ceiling. Set only by worker code, with `cell`. */
    detachedMaxMs?: number;
    /** Run the cell INSIDE the dialect only, under the fork's gate (docs/spec/PYTHON_DIALECT.md, "Membership replaces
     *  `mode`"): a run the worker drives trying it before its own gate. Honoured only with `runGated`. A cell outside
     *  comes back as `notInDialect` and nothing it did is kept. */
    inside?: boolean;
    /** Told, once the cell has answered, what the worker saw of it: the `ml` members it called over the wire and whether
     *  it set the outside mark. For the cell's recorded facts (docs/spec/CELL_FACTS.md); set only by worker code, and
     *  never read by a decision. */
    onCellFacts?: (facts: { wire: { member: string; calls: number }[]; markSet: boolean }) => void;
}

/** The most tables a page-started cell's page may read before it. */
export const HOISTED_TABLES_MAX = 32;

/**
 * A page-started cell's hoisted tables as the page sent them, checked for shape: each a source, its options, and an
 * answer of rows, a page's HTML table, or a stored value's key. Never a `/files/` read, which only a run's own reader
 * does. A page's rows are its own data, so they are not judged beyond their shape; a stored key is, by the caller.
 * @param v `payload.hoisted`
 * @returns the tables by `hoistKey`, undefined for none, or the refusal
 */
export function hoistedTables(v: unknown): Map<string, HoistedAnswer> | undefined | string {
    if (v == null) return undefined;
    if (!Array.isArray(v) || v.length > HOISTED_TABLES_MAX) return `Refused: hoisted tables are a list of at most ${HOISTED_TABLES_MAX}.`;
    const out = new Map<string, HoistedAnswer>();
    const cells = (rows: unknown) => Array.isArray(rows) && rows.every((r) => Array.isArray(r) && r.every((c) => c === null || ["string", "number", "boolean"].includes(typeof c)));
    for (const h of v) {
        let opts: TableReadOpts;
        try { opts = tableOpts(h?.opts); } catch (e) { return `Refused: ${(e as Error).message}`; }
        if (typeof h?.src !== "string") return "Refused: a hoisted table needs a source.";
        // A literal the page could not read: the cell's call raises the page's reason.
        if (typeof h.error === "string" && h.answer === undefined) { out.set(hoistKey(h.src, opts), { error: h.error.slice(0, 2000) }); continue; }
        const a = h?.answer, d = a?.data;
        const label = typeof a?.source?.label === "string" ? a.source.label : "";
        const kind = ["dom", "sheet-current", "sheet-external", "fetch", "pointer"].includes(a?.source?.kind) ? a.source.kind : null;
        if (!kind || !d) return "Refused: a hoisted table needs a source and its read.";
        let data: TableAnswer["data"];
        if (d.kind === "rows" && Array.isArray(d.columns) && d.columns.every((c: unknown) => typeof c === "string") && cells(d.rows)) data = { kind: "rows", columns: [...d.columns], rows: d.rows };
        else if (d.kind === "html" && typeof d.html === "string") data = { kind: "html", html: d.html };
        else if (d.kind === "value" && typeof d.key === "string" && Array.isArray(d.columns) && d.columns.every((c: unknown) => typeof c === "string"))
            data = { kind: "value", key: d.key, label: String(d.label ?? label), columns: [...d.columns], ...(typeof d.delimiter === "string" ? { delimiter: d.delimiter } : {}), ...(d.headerless === true ? { headerless: true } : {}) };
        else return "Refused: a hoisted table is rows, a page table's HTML or a stored table's key.";
        out.set(hoistKey(h.src, opts), { source: { kind, label }, data });
    }
    return out.size ? out : undefined;
}

/**
 * Each hoisted table's data as a page-started cell read it: faked with the cell's fakes (ruling 133), in the order the
 * page sent them. A table the page could not read, or every table when the forms cannot be read, is null.
 * @param sent `payload.hoisted`, already checked by {@link hoistedTables}
 * @param tables the checked tables, by `hoistKey`
 * @param key the cell's fake key (ml-wire-serve.ts `fakeKeyOf`)
 * @returns the data, one entry per table sent
 */
export async function hoistedAsRead(sent: { src: string; opts?: unknown }[], tables: ReadonlyMap<string, HoistedAnswer>, key: string): Promise<(TableAnswer["data"] | null)[]> {
    const forms = await sessionFakeForms(key).catch(() => null);
    return sent.map((h) => {
        const a = tables.get(hoistKey(h.src, tableOpts(h.opts)));
        return forms && a && "data" in a ? fakeValue(a.data, forms) : null;
    });
}

/** PYTHON_EXEC through the router: the caller is read off the sender, which the browser sets. */
export function pythonExec(message: any, sender: chrome.runtime.MessageSender, sendResponse: (r: any) => void): void {
    const ownSurface = isExtensionSender(sender);
    void runPython(message.payload, message.requestId, {
        ownSurface, tabId: sender.tab?.id, untrusted: async () => (await senderTrust(sender)) === "untrusted",
        // The discriminator is the sending FRAME's own url, not `sender.tab`: the overlay sidebar is an extension
        // iframe INSIDE a tab, and relaying its chunks through that tab's content script would post them to the page
        // instead of to the bench that asked. `sender.url` is set by Chrome and a page cannot forge it.
        stream: ownSurface ? null : sender.tab?.id, disclose: true, tabUrl: () => sender.tab?.url ?? "",
    }).then(sendResponse);
}

/**
 * A BENCH STOP (`PYTHON_INTERRUPT`): interrupt the Python bench's running script. Extension pages only, judged by the
 * browser-stamped sender: a content script is refused before the offscreen document is reached. The message names no
 * request, so it cannot reach any namespace but the bench's own (offscreen.ts `interruptBench`). With no offscreen
 * document there is nothing running, and it is not started for this.
 * @param sender who sent it
 * @param sendResponse `{ data: { interrupted: true } | { running: false } }`, or `{ error: "refused" }`
 */
export function pythonInterrupt(sender: chrome.runtime.MessageSender, sendResponse: (r: unknown) => void): void {
    if (!isExtensionSender(sender)) { sendResponse({ error: "refused" }); return; }
    chrome.runtime.sendMessage({ type: "PY_INTERRUPT" })
        .then((r: unknown) => sendResponse({ data: r && typeof r === "object" && "interrupted" in r ? { interrupted: true } : { running: false } }),
            () => sendResponse({ data: { running: false } }));
}

/**
 * Run one sandboxed-Python call in the offscreen host. THE choke point for a cell outside the read-only dialect, which
 * runs as full Python with the gated `ml` set: it needs a trusted surface, a whitelisted domain, or a grant for exactly
 * this code. Rejected with a clear error, never silently downgraded.
 * @param payload what `PYTHON_EXEC` carries
 * @param requestId the caller's request id, which keys its live stdout
 * @param caller who it is for
 * @returns the run's result, or the refusal or failure
 */
export async function runPython(payload: any, requestId: string | undefined, caller: PythonCaller): Promise<{ data?: unknown; error?: string }> {
    const { ownSurface } = caller;
    // A COMPLETION is the bench EDITOR's, and only ours. It never runs the code, but it does load a package and read
    // the interpreter, so a page gains nothing by reaching it and is refused rather than handed a new kind of request
    // to the single sandbox. Always HARDENED, whatever it asked for.
    const rawComplete = payload?.complete;
    if (rawComplete && !ownSurface) return { error: "Refused: code completion is a workbench feature." };
    const complete = rawComplete
        ? { line: Math.max(1, Number(rawComplete.line) | 0), column: Math.max(0, Number(rawComplete.column) | 0), bench: "readonly" as const }
        : null;
    // The bench's KEPT STATE is ours alone: a page's run always executes in the namespace every run resets, and a page
    // cannot clear a person's variables.
    if (payload?.benchReset && !ownSurface) return { error: "Refused: the workbench's state is not a page's to reset." };
    // A PAGE-STARTED cell's tables: the sources its code names as literals, read by the page before the cell (ml-python.ts
    // `hoistTables`), answered by the cell's `ml.table` (sw-ml-table.ts). A run the worker built reads at call time, so it
    // carries none. A STORED table is read only for a caller entitled to it. The key reaches the page (the loop hands the
    // table down through the delegated tool), so a page may pass one, but only while a run hosted on its own tab holds that
    // value (or it was disclosed to this tab: a page-hosted run, whose loop we cannot vouch for). A key no longer stored is
    // let through, so the offscreen read fails with the store's own reason. Our own surfaces are trusted.
    const hoisted = caller.wireRun ? undefined : hoistedTables(payload?.hoisted);
    if (typeof hoisted === "string") return { error: hoisted };
    const stored = hoisted ? [...hoisted.values()].flatMap((a) => "data" in a && a.data.kind === "value" ? [a.data.key] : []) : [];
    if (stored.length && !ownSurface) {
        const tid = caller.tabId;
        const running = tid != null ? activeRuns.get(tid) : undefined;
        // A run the WORKER built lends the page nothing: its value is read for the page only when its in-flight approved
        // exec named that key (the VALUE_COLUMNS rule), so a key the page learned, or guessed, is not enough.
        const named = (run: string, key: string) => (execReads.get(run) ?? []).some((r) => r.meta?.table && r.meta.value === key);
        const ok = caller.valueOk ?? ((holders: string[], key: string) => holders.some((h) => (running?.has(h) && (!isWorkerRun(h) || named(h, key))) || (tid != null && h === pageValueSession(tid))));
        for (const key of stored) {
            const holders = await valueHolders(key);
            if (holders && !ok(holders, key)) return { error: "Refused: that stored table belongs to a run that is not running on this page." };
        }
    }
    const persist = !!payload?.persist && ownSurface;
    const benchReset = !!payload?.benchReset;
    // Decided by the worker from the code itself, never from a field the caller sent: inside the dialect, or outside it.
    // A cell run INSIDE is judged by the fork as it runs, so it needs no grant: what it cannot do, it is refused.
    const inside = !complete && !!caller.inside && !!caller.runGated;
    const outside = !complete && !inside && !pythonCellInDialect(String(payload?.code ?? ""));
    if (outside && !ownSurface && await caller.untrusted()) {
        const code = String(payload?.code ?? "");
        const approved = caller.pyCodeOk ? caller.pyCodeOk(code) : pyCodeGranted(caller.tabId, true, code);
        if (!approved) return { error: "Refused: Python outside the read-only dialect needs approval on this page. Run it through an agent and approve it, or add this site to the list of sites that approve their own actions (DevTools Settings → Permissions)." };
    }
    // A PAGE-STARTED cell inside the dialect is never auto-approved: it runs only code a person approved on this tab.
    // The sandbox is being hardened, and until it is, code from a page is not assumed harmless. Our own
    // surfaces, a self-approving site and a run the worker drives (whose own gate decided) are unchanged.
    if (!complete && !outside && !ownSurface && !caller.runGated && await caller.untrusted()) {
        const code = String(payload?.code ?? "");
        if (!pyCodeGranted(caller.tabId, false, code)) return { error: "Refused: Python from a page needs approval on this page. Run it through an agent and approve it, or add this site to the list of sites that approve their own actions (DevTools Settings → Permissions)." };
    }
    // LIVE stdout streaming (opt-in): record where this run's chunks go.
    const streamId: string | undefined = payload?.stream ? requestId : undefined;
    // One stream per id: a second caller naming an id that is already streaming would take its output (the id is the
    // caller's to pick), so it is refused before anything is set.
    if (streamId && pyStreamTabs.has(streamId)) return { error: "Refused: that request id is already streaming." };
    if (streamId && caller.stream !== undefined) pyStreamTabs.set(streamId, caller.stream);
    // NO WATCHDOG is a WORKBENCH-ONLY favour: only one of OUR OWN surfaces can ask. A page-invoked tool keeps the 15s
    // cap whatever it sends — a run that never ends holds the single Pyodide instance against every later call.
    const noTimeout = !!payload?.noTimeout && ownSurface;
    // A run whose returned frame may become a pointer carries the store's budget; the bench's and a completion's never do.
    const valueBudget = persist || complete ? 0 : await valueBudgetBytes().catch(() => 0);
    // The cell's `ml` over the wire: a client bound to the offscreen document, this call's run and the cell's verdict
    // (the read-only slice inside the dialect, the full gated set outside). A completion runs no code, so it gets none.
    // Every cell runs in a HARDENED worker. WHOSE sandbox: a cell belongs to the worker-hosted run that
    // called it, the tab whose page called it, or one of our own surfaces (the bench). One Worker per
    // principal (PYODIDE_LOCKDOWN.md step 1) so a patch one principal left in module state cannot reach the next.
    const principal = caller.ownSurface ? "own"
        : caller.wireRun ? `run:${caller.wireRun}`
        : caller.tabId != null ? `page:${caller.tabId}`
        : "own";
    const wire = complete ? null : openWireClient({ from: { kind: "offscreen" }, run: caller.wireRun ?? null, realm: outside ? "full" : "readonly", tabUrl: caller.tabUrl, ...(caller.wireStep ? { step: caller.wireStep } : {}), ...(hoisted ? { tables: hoisted } : {}) });
    // A KEEP holds a worker-hosted run's sandbox through long idle gaps until the turn ends (py-reap.ts); it is told in
    // the run log once per turn, so the person sees the model asked for it.
    // A LEASED cell (py-lease.ts): only a worker-hosted run's.
    const cell = caller.cell && caller.wireRun ? caller.cell : null;
    const keep = payload?.keep === true && !!caller.wireRun;
    // The lift, only for the exact code the person approved, and only outside the dialect (an inside cell needs none).
    const bridges = outside && caller.bridges === true && !!caller.pyCodeOk?.(String(payload?.code ?? ""));
    if (keep && !keptRuns.has(caller.wireRun!)) { keptRuns.add(caller.wireRun!); recordRunLog(caller.wireRun!, { subsystem: "python", kind: "keep" }); }
    const run = { type: "PY_RUN", principal, ...(wire ? { wire: { client: wire.handle, run: caller.wireRun ?? null } } : {}), ...(valueBudget ? { valueBudget } : {}), code: payload?.code, image: payload?.image ?? null, hardened: true, stream: !!streamId, streamId, ...(noTimeout ? { noTimeout: true } : {}), ...(payload?.env ? { env: true } : {}), ...(complete ? { complete } : {}), ...(persist ? { persist: true } : {}), ...(benchReset ? { benchReset: true } : {}), ...(inside ? { inside: true } : {}), ...(keep ? { keep: true } : {}), ...(bridges ? { bridges: true } : {}), ...(cell ? { cell, ...(typeof caller.detachedMaxMs === "number" ? { detachedMaxMs: caller.detachedMaxMs } : {}) } : {}) };
    // A cell inside the dialect may import the person's approved tier 3 libraries: they ride every inside run, and the
    // sandbox loads each pin once.
    if (inside) { const libraries = await dialectLibraries(); if (libraries.length) Object.assign(run, { libraries }); }
    // The packages the run installed (python_install) ride every cell of its own worker, which unpacks the ones it lacks.
    if (caller.wireRun && principal === `run:${caller.wireRun}` && !complete) {
        const installs = await runInstalls(caller.wireRun).catch(() => []);
        if (installs.length) Object.assign(run, { installs: installs.map(({ filename, sha256 }) => ({ filename, sha256 })) });
        // A loss the run was not told, from the session's record: the offscreen document's own word may have closed with it.
        const loss = await lossSource?.untold(caller.wireRun).catch(() => undefined);
        if (loss) Object.assign(run, { loss });
    }
    // A keep is a LIVE turn's: checked again at every send, since the awaits above and the retry below can cross the turn's
    // end (`endPythonTurn`), and a keep landing after it would outlive its turn in the offscreen document.
    if (cell) liveCells.add(cell);
    const attempt = () => ensureOffscreen().then(() => {
        // Every cell of a worker-hosted run says whether its turn is live, so the offscreen document knows the run is not between turns.
        if (caller.wireRun && runControllers.has(caller.wireRun)) Object.assign(run, { turnLive: true });
        else { delete (run as { keep?: boolean }).keep; delete (run as { turnLive?: boolean }).turnLive; }
        return chrome.runtime.sendMessage(run);
    });
    try {
        const res = await attempt().catch((err) => {
            // The offscreen doc can be gone (SW slept and the doc was torn down, or a stale cached-ready) → "Receiving
            // end does not exist." Drop the cache, recreate, retry ONCE.
            if (!/Receiving end does not exist|Could not establish connection/.test(String(err?.message || err))) throw err;
            forgetOffscreen();
            return attempt();
        });
        // A returned DataFrame past its preview was stored by the offscreen document, and its key is about to reach the
        // caller. Same rule as a fetched body: disclosing the key to a tab entitles that tab's page-hosted run to it.
        const key = (res as { valueKey?: string } | undefined)?.valueKey;
        // Callbacks an earlier cell of this run handed to JavaScript fired after its result and ran nothing (cell-gate.ts).
        const dropped = (res as { dropped?: { count: number; afterCell: number } } | undefined)?.dropped;
        if (dropped && caller.wireRun) recordRunLog(caller.wireRun, { subsystem: "python", kind: "dropped", reason: "after-result", detail: { count: dropped.count, afterCell: dropped.afterCell } });
        // The offscreen document marked this cell's worker before posting it (py-mark.ts): no later cell there runs inside.
        if ((res as { markSet?: unknown } | undefined)?.markSet === true && caller.wireRun) recordRunLog(caller.wireRun, { subsystem: "python", kind: "outside-mark", reason: "outside-cell", detail: { principal } });
        if (key && caller.disclose && caller.tabId != null) claimValue(key, pageValueSession(caller.tabId));
        // The cell opened with a loss line: that loss is told, whichever side held it.
        const resetAt = (res as { nsResetAt?: unknown } | undefined)?.nsResetAt;
        if (typeof resetAt === "number" && caller.wireRun && principal === `run:${caller.wireRun}`) lossSource?.told(caller.wireRun, resetAt);
        caller.onCellFacts?.({ wire: wire?.calls() ?? [], markSet: (res as { markSet?: unknown } | undefined)?.markSet === true });
        // A page-started cell's tables as the cell read them, faked (ruling 133), for the page's `inputTables`: what the
        // page hoisted is its own read, which the cell never saw.
        const tablesRead = hoisted && wire ? await hoistedAsRead(payload.hoisted, hoisted, fakeKeyOf({ run: null }, wire.handle)) : undefined;
        return { data: tablesRead && res && typeof res === "object" ? { ...res, tablesRead } : res };
    } catch (err) {
        return { error: (err as Error)?.message || String(err) };
    } finally {
        if (streamId) pyStreamTabs.delete(streamId);
        wire?.close();
        if (cell) { liveCells.delete(cell); settledCells.push(cell); if (settledCells.length > SETTLED_CELLS_MAX) settledCells.shift(); }
    }
}

/**
 * Whether a person approved exactly this code on the tab with this verdict: an outside approval also covers inside.
 * @param tabId the tab
 * @param outside whether the cell is outside the dialect
 * @param code the exact code
 * @returns true when granted
 */
function pyCodeGranted(tabId: number | undefined, outside: boolean, code: string): boolean {
    const g = tabId != null ? tabGrants(tabId)?.pyCode : undefined;
    return !!g && pyCodeCovers(g, outside, code);
}

/**
 * A TURN of a worker-hosted run ended (the run lives on): tell the offscreen host (`PY_END_TURN`). The run's own
 * Python worker keeps its namespace for the next turn, idle-reaped after `pythonIdleMinutes`; the turn's keep ends;
 * the shared `full` worker's dict for the run is dropped (ROOT C: another run's cell could read it, were a cell ever routed there).
 * Fire-and-forget, like {@link deletePythonRun}.
 * @param runId the run whose turn ended
 */
export function endPythonTurn(runId: string): void {
    if (!runId) return;
    keptRuns.delete(runId);
    void (async () => {
        let minutes: unknown = DEFAULT_CONFIG.pythonIdleMinutes;
        try { minutes = (await chrome.storage.sync.get({ pythonIdleMinutes: DEFAULT_CONFIG.pythonIdleMinutes }))?.pythonIdleMinutes; } catch { /* default */ }
        const ms = Math.round(idleMinutes(minutes, DEFAULT_CONFIG.pythonIdleMinutes) * 60_000);
        try { await chrome.runtime.sendMessage({ type: "PY_END_TURN", run: runId, ms }); } catch { /* no offscreen listening: the worker is gone with its Map */ }
    })();
}

/**
 * ROOT C: tell the offscreen host to drop a run's Python namespace when its session is released or archived or the run
 * is deleted (docs/spec/PYTHON_DIALECT.md, "The namespace"). NOT at a turn's end ({@link endPythonTurn}). Fire-and-forget: a namespace left behind costs memory, not
 * correctness, and a run ending must never wait on the sandbox. The offscreen forwards it as `deleteRun` to every
 * worker that holds a dict for the run, the shared `full` worker included (it keeps which, `runPrincipals`).
 * Callables the run's last cell handed to JavaScript that fired after its result come back in the answer, since no
 * next cell will carry them (cell-gate.ts), and go to the run log like a cell's.
 * @param runId the run whose namespace to drop
 * @param reason why, when the run is released but its session stays (`tab-closed`, `person`, or `archived`/`deleted` for a session leaving the list, which write no record); sent with the message
 */
export function deletePythonRun(runId: string, reason?: ReleaseReason | "archived" | "deleted"): void {
    if (!runId) return;
    keptRuns.delete(runId);
    void forgetPythonBridged(runId);
    void dropRunInstalls(runId);
    try {
        chrome.runtime.sendMessage({ type: "PY_DELETE_RUN", run: runId, principal: `run:${runId}`, ...(reason ? { reason } : {}) })
            .then((res: { dropped?: { count: number; afterCell: number } } | undefined) => {
                const dropped = res?.dropped;
                if (dropped) recordRunLog(runId, { subsystem: "python", kind: "dropped", reason: "after-last-cell", detail: { count: dropped.count, afterCell: dropped.afterCell } });
            })
            .catch(() => { /* no offscreen listening: the worker is gone with its Map */ });
    } catch { /* context gone */ }
}

// A session released (its bgRuns entry purged, deleted, or pushed out of the token store) ends its Python namespace.
onSessionRelease(deletePythonRun);

/**
 * A tier 3 library was removed: restart every Python worker that was handed one (READONLY_LIBRARY_MANIFEST.md, ruling
 * D), since a loaded module stays importable until its realm dies. No offscreen document means no worker holds one.
 * @returns how many workers were restarted
 */
export async function dropPythonLibraries(): Promise<number> {
    try {
        const r = await chrome.runtime.sendMessage({ type: "PY_DROP_LIBRARIES" }) as { restarted?: number } | undefined;
        return r?.restarted ?? 0;
    } catch { return 0; }   // no offscreen listening: no worker to restart
}

/**
 * PY_REAPED: the offscreen document shut a run's idle Python worker (py-reap.ts). The run log says so when the shut cost
 * a live turn its namespace, and carries the callables its last cell handed to JavaScript that fired since, which no
 * cell will report now. Only from our own documents: a page could write another run's log.
 * @param message `{ run, live, dropped? }`
 * @param sender who sent it
 * @param tell shows the run's transcript one line (a worker note), when the reap lost the run's namespace
 */
export function pythonReaped(message: any, sender: chrome.runtime.MessageSender, tell?: (run: string, text: string) => void): void {
    if (!isExtensionSender(sender) || typeof message?.run !== "string" || !message.run) return;
    const run = message.run as string;
    if (message.live === true) {
        recordRunLog(run, { subsystem: "python", kind: "reap", reason: message.between === true ? "idle-between-turns" : "idle" });
        // The person sees it where the run is, not only in the log: the names the model defined are gone.
        const min = Math.max(1, Math.round((Number(message.idleMs) || 0) / 60_000));
        tell?.(run, `Python namespace dropped after ${min} min idle${message.between === true ? " between turns" : ""}: names from earlier python_exec cells are gone.`);
    }
    const dropped = message.dropped as { count?: unknown; afterCell?: unknown } | undefined;
    if (dropped && typeof dropped.count === "number" && dropped.count > 0) recordRunLog(run, { subsystem: "python", kind: "dropped", reason: "at-reap", detail: { count: dropped.count, afterCell: Number(dropped.afterCell) || 0 } });
}

/**
 * FILES_ATTACHED: the offscreen document asks which files a session holds, for Python's `/files` mount. Answered from the
 * run's shelf, never from a pointer store made for the asking. Only the offscreen document is answered: anyone else, a
 * missing session or one this worker does not know gets none.
 * @param message `{ session }`, the run's id
 * @param sender who sent it
 * @returns the files, in the shape the reader lists them (`handle`, `name`, `key`, `bytes`, `sha256`)
 */
export function filesAttached(message: any, sender: chrome.runtime.MessageSender): { files: { handle: string; name: string; key: string; bytes: number; sha256: string }[] } {
    const session = message?.session;
    if (!isOffscreenSender(sender) || typeof session !== "string" || !session) return { files: [] };
    return { files: attachedFilesOf(session).map((f) => ({ handle: f.id, name: f.name, key: f.data, bytes: f.bytes, sha256: f.sha256 })) };
}

/**
 * FILES_SECRET_FORMS: the offscreen document asks for every secret's forms with the session's fakes, to show them in
 * each read of Python's `/files` mount and to splice a write (secret-mask.ts, secret-fake.ts). The answer is plaintext,
 * so it is given to the offscreen document only (the FILES_ATTACHED check, no relay entry); anyone else, a message
 * naming no session, and a key, config or registry that cannot be read get `{ forms: null }`, which fails the read.
 * @param message `{ session }`
 * @param sender the message's sender
 * @returns the forms, or null
 */
export async function filesSecretForms(message: any, sender: chrome.runtime.MessageSender): Promise<{ forms: FakedForm[] | null }> {
    if (!isOffscreenSender(sender) || typeof message?.session !== "string" || !message.session) return { forms: null };
    try { return { forms: await sessionFakeForms(message.session) }; } catch { return { forms: null }; }
}

/**
 * FILES_SPLICED: the offscreen document's splice restored a secret's bytes into a file a run wrote, or refused the
 * write because the file changed under it twice (SECRET_HANDLES.md, rulings 100 and 101). Recorded in the session's run
 * log with the path as `/files` lists it and a count per name: never an offset, a length, a fake or a value. Only from
 * the offscreen document.
 * @param message `{ session, path, restored, literal, refused? }`
 * @param sender who sent it
 */
export async function filesSpliced(message: any, sender: chrome.runtime.MessageSender): Promise<void> {
    if (!isOffscreenSender(sender) || typeof message?.session !== "string" || !message.session || typeof message.path !== "string") return;
    let path: string;
    try { path = maskName(message.path, await secretFormsNow()); } catch { path = "agent/…"; }
    const restored: Record<string, number> = {};
    for (const [k, v] of Object.entries(message.restored ?? {})) if (Number.isSafeInteger(v) && (v as number) > 0) restored[String(k).slice(0, 128)] = v as number;
    const literal = Number.isSafeInteger(message.literal) ? message.literal as number : 0;
    if (message.refused === "changed") recordRunLog(message.session, { subsystem: "secret", kind: "write-refused", level: "warn", reason: "changed", detail: { path: path.slice(0, 512) } });
    else recordRunLog(message.session, { subsystem: "secret", kind: "write-restored", level: "info", detail: { path: path.slice(0, 512), restored: Object.values(restored).reduce((a, b) => a + b, 0), names: Object.entries(restored).map(([k, v]) => `${k}:${v}`).join(",").slice(0, 512), literal } });
}

/**
 * FILES_QUOTA: the offscreen document asks how many bytes a session's run-made files may take (`filesQuotaMB`), at each
 * file it opens for writing; it cannot read the settings itself. Only the offscreen document is answered, like
 * FILES_ATTACHED; anyone else, and a setting that cannot be read, gets `{ bytes: null }`, which refuses the open.
 * @param sender the message's sender
 * @returns the quota in bytes, or null
 */
export async function filesQuota(sender: chrome.runtime.MessageSender): Promise<{ bytes: number | null }> {
    if (!isOffscreenSender(sender)) return { bytes: null };
    try { return { bytes: filesQuotaBytes((await chrome.storage.sync.get({ filesQuotaMB: DEFAULT_CONFIG.filesQuotaMB }))?.filesQuotaMB) }; } catch { return { bytes: null }; }
}

/**
 * FILES_LOST: the offscreen document discarded a file a run was writing, because the channel it came over ended with
 * the file still open (FILE_ATTACHMENTS.md, "A worker evicted mid-file"). Recorded in the session's run log; the
 * document keeps the readable note itself (agent-files.ts). Only from the offscreen document. The path is recorded
 * with its secrets masked, as `/files` lists it.
 * @param message `{ session, path, at, reason }`
 * @param sender who sent it
 */
export async function filesLost(message: any, sender: chrome.runtime.MessageSender): Promise<void> {
    if (!isOffscreenSender(sender) || typeof message?.session !== "string" || !message.session || typeof message.path !== "string") return;
    // The run log is the model's to read (`ml.current.log`), so the path is shown as a listing shows it
    // (FILE_ATTACHMENTS.md, "Names under `/files`"); with no forms to show it by, only `agent/…` is recorded.
    let path: string;
    try { path = maskName(message.path, await secretFormsNow()); } catch { path = "agent/…"; }
    recordRunLog(message.session, { subsystem: "files", kind: "discarded", level: "error", reason: "channel-ended", detail: { path: path.slice(0, 512) } });
}

/** The leased cells this worker sent and is still waiting on, and the last ones it settled: a `PY_DONE` naming neither
 *  is a cell an earlier worker sent, whose reply went nowhere (`pythonDone`). */
const liveCells = new Set<string>();   // state: plumbing — this worker's leased cells in flight
const settledCells: string[] = [];   // state: plumbing — the last SETTLED_CELLS_MAX it settled, for a PY_DONE that lands after the reply
const SETTLED_CELLS_MAX = 64;

/**
 * PY_DONE: the offscreen document says a leased cell ended. The worker that sent it ignores it (its reply carries the
 * result). A worker that never sent it is a new one: the sender died while the cell ran (the per-event cap, an eviction
 * between turns), the run's loop with it, so the run's stored task table is read back (`hydrateTasks`) and, if it names the
 * cell as running, the result is fetched from the offscreen document (`PY_RESULT`), formatted plainly and settled into the
 * task, which parks it for the run's next turn (sw-tasks.ts). With no such row or no result held, it is logged as orphaned
 * rather than dropped silently. Only from our own documents.
 * @param message `{ cell, run, ok, bytes }`
 * @param sender who sent it
 */
export async function pythonDone(message: any, sender: chrome.runtime.MessageSender): Promise<void> {
    if (!isExtensionSender(sender) || sender.tab || typeof message?.cell !== "string" || typeof message?.run !== "string" || !message.run) return;
    if (liveCells.has(message.cell) || settledCells.includes(message.cell)) return;
    const orphaned = () => recordRunLog(message.run, { level: "warn", subsystem: "python", kind: "orphaned", reason: "worker-lost", bytes: Number(message.bytes) || 0, detail: { cell: message.cell, ok: message.ok !== false } });
    try { await hydrateTasks(message.run); } catch { /* no table: orphaned below */ }
    const settle = rehydratedCellTask(message.run, message.cell);
    if (!settle) { orphaned(); return; }
    const held = await heldPyResult(message.cell);
    if (held === null) {
        // The row would otherwise run forever, with the kernel locked behind it.
        orphaned();
        settle({ status: "failed", result: null, text: PY_RESULT_LOST });
        return;
    }
    settle(plainPyOutcome(held));
}

/** A rebuilt cell's text when it ended and the offscreen document no longer holds its result. */
export const PY_RESULT_LOST = "python_exec ended while the service worker was away, and its result was no longer held; it is lost.";

/**
 * The result the offscreen document holds for a leased cell that ended (`PY_RESULT`), handed over once; null when it
 * holds none or does not answer.
 * @param cell the cell's id
 */
export async function heldPyResult(cell: string): Promise<unknown> {
    try { return ((await chrome.runtime.sendMessage({ type: "PY_RESULT", cell })) as { result?: unknown } | undefined)?.result ?? null; } catch { return null; }
}

/** What to do when a leased cell starts, by its id: the lease's start (worker-tools.ts `workerPython`). */
const pyCellStarts = new Map<string, () => void>();   // state: plumbing — one entry per leased cell in flight

/**
 * Be told when a leased cell starts running (its runtime up and its turn come), which is where its lease begins.
 * @param cell the cell's id
 * @param fn called once, at the start
 * @returns a function that forgets it
 */
export function onPyCellStarted(cell: string, fn: () => void): () => void {
    pyCellStarts.set(cell, fn);
    return () => { if (pyCellStarts.get(cell) === fn) pyCellStarts.delete(cell); };
}

/**
 * PY_STARTED: the offscreen document says a leased cell has started. Only from our own documents, and only for a cell
 * this worker leased: a page cannot start or shorten another run's lease.
 * @param message `{ cell }`
 * @param sender who sent it
 */
export function pythonStarted(message: any, sender: chrome.runtime.MessageSender): void {
    if (!isExtensionSender(sender) || sender.tab || typeof message?.cell !== "string") return;
    const fn = pyCellStarts.get(message.cell);
    if (!fn) return;
    pyCellStarts.delete(message.cell);
    fn();
}

/**
 * Cancel a leased cell: its interrupt, then its sandbox's kill if the interrupt has not ended it in time
 * (offscreen.ts `interruptCell`). With no offscreen document listening, nothing is running.
 * @param cell the cell's id
 * @returns how it ended, and for a kill why the sandbox's interrupt did not end it
 */
export async function cancelPyCell(cell: string): Promise<CellCancelAnswer> {
    try {
        const r = await chrome.runtime.sendMessage({ type: "PY_CANCEL", cell }) as CellCancelAnswer | undefined;
        if (!r?.how) return { how: "ended" };
        return { how: r.how, ...(r.why ? { why: r.why } : {}) };
    } catch { return { how: "ended" }; }
}

/**
 * A leased cell's output so far, as the offscreen document keeps it (the last PY_TAIL_RING_CHARS of it), or null when
 * the cell is no longer running there.
 * @param cell the cell's id
 */
export async function tailPyCell(cell: string): Promise<string | null> {
    try {
        const r = await chrome.runtime.sendMessage({ type: "PY_TAIL", cell }) as { running?: boolean; text?: string } | undefined;
        return r?.running ? String(r.text ?? "") : null;
    } catch { return null; }
}

/** PY_STDOUT: relay one live stdout chunk from the offscreen host to whoever is awaiting that stream — a page
 *  through its content script, one of our own surfaces over the runtime channel. */
export function relayPyStdout(message: any): void {
    // A live stdout chunk from the offscreen Pyodide host → relay to the run's page (keyed by streamId), which
    // resolves it as a PYTHON_EXEC_RESPONSE progress event to the awaiting ml.pythonExec (→ the tool's ctx.stream).
    if (!pyStreamTabs.has(message.streamId)) return;
    const tabId = pyStreamTabs.get(message.streamId);
    // A run's tool answered in the worker: straight to its output, never through a tab.
    if (typeof tabId === "function") { try { tabId(String(message.chunk ?? ""), message.ts); } catch { /* a bad sink must not break the relay */ } return; }
    const chunk = { type: "PYTHON_STREAM", requestId: message.streamId, chunk: message.chunk, ts: message.ts };
    // A SURFACE (the bench) is an extension context, so the chunk goes out on the runtime channel every
    // such context hears; it is filtered by requestId at the other end, which is unique per run. A PAGE
    // is reached the long way, through its content script.
    if (tabId == null) chrome.runtime.sendMessage(chunk).catch(() => { /* nobody listening → drop */ });
    else chrome.tabs.sendMessage(tabId, chunk).catch(() => { /* page gone → drop */ });
}

let bundleChecked: Promise<boolean> | null = null;

/**
 * Can this build run Python at all: an offscreen document to host it, the Pyodide core, and the wheel of every package
 * the sandbox loads at start. The wheels are gitignored (`pyodide-wheels/`) and the build only warns when they are
 * missing, so a fresh checkout ships a bundle whose first run dies on `ModuleNotFoundError: No module named 'numpy'`.
 * This is what the runtime's `pythonBench` capability reports, so a client never offers a bench that fails like that.
 *
 * Read from the bundle's own files (the lock names each wheel's file), once per worker life: the bundle cannot change
 * under a running worker. A lazy package (the bench editor's completion) is not required — the bench runs without it.
 */
export function pythonBundlePresent(): Promise<boolean> {
    return bundleChecked ??= (async () => {
        if (typeof chrome.offscreen?.createDocument !== "function") return false;
        const at = (f: string) => chrome.runtime.getURL(`pyodide/${f}`);
        // A missing extension resource REJECTS rather than answering 404, hence the catch. The body is cancelled
        // unread: a wheel is megabytes, and whether it opens is the whole question.
        const exists = async (f: string) => {
            try { const r = await fetch(at(f)); void r.body?.cancel().catch(() => {}); return r.ok; } catch { return false; }
        };
        try {
            const lock = await (await fetch(at("pyodide-lock.json"))).json() as { packages?: Record<string, { file_name?: string }> };
            const pk = lock.packages ?? {};
            const files = PY_PACKAGE_LOADS.map((n) => (pk[n] ?? pk[Object.keys(pk).find((k) => k.toLowerCase() === n.toLowerCase()) ?? ""])?.file_name);
            if (files.some((f) => !f)) return false;
            return (await Promise.all([exists("pyodide.asm.wasm"), ...files.map((f) => exists(f!))])).every(Boolean);
        } catch { return false; }
    })();
}

/**
 * Whether the run's Python namespace is still held in the offscreen document (offscreen.ts `PY_HAS_RUN`), and how many
 * names its last cell reported. With no offscreen document open there is none, and none is opened to ask.
 * @param runId the run
 * @returns `held` true when some worker holds a dict for it, false when none does or the sandbox did not answer;
 *   `count` when held and a cell reported its names
 */
export async function pythonNamespace(runId: string): Promise<{ held: boolean; count?: number }> {
    if (!(await chrome.offscreen?.hasDocument?.().catch(() => false))) return { held: false };
    const res = await Promise.resolve(chrome.runtime.sendMessage({ type: "PY_HAS_RUN", run: runId })).catch(() => undefined) as { held?: boolean; count?: unknown } | undefined;
    if (res?.held !== true) return { held: false };
    return { held: true, ...(typeof res.count === "number" && Number.isSafeInteger(res.count) && res.count >= 0 ? { count: res.count } : {}) };
}

/** A namespace loss the session's record holds and its run has not been told, as a cell carries it to the offscreen document. */
export type PythonLoss = { at: number; reason: string };

/**
 * Where a worker-hosted run's untold loss is read and its telling recorded: sw-sessions.ts binds both (the session's
 * stored drop record, the run's `nsToldAt`). Unbound, no cell carries a loss.
 */
let lossSource: { untold(runId: string): Promise<PythonLoss | undefined>; told(runId: string, at: number): void } | null = null;   // state: plumbing — bound once at worker start

/**
 * Bind where a run's untold namespace loss comes from, and where its telling is recorded (TABLESS_RUN.md, "As built, part 6").
 * @param src the reader and the recorder
 */
export function setPythonLossSource(src: typeof lossSource): void { lossSource = src; }

/**
 * A tier 3 library op in a sandbox of its own (principal `library`, never a run's or a page's): `shape`, the card's
 * derived verdict, nothing of the library run; `load`, its load after the person's yes, whose check is the enforce layer.
 * @param op which
 * @param lib the library
 * @returns the verdict, `{ why }` with `why` "" when admitted (and, for `shape`, the defs and constants)
 */
export async function pythonLibrary(op: "shape" | "load", lib: DialectLibrary): Promise<{ why: string; defs?: { name: string; signature: string }[]; constants?: string[] }> {
    const msg = { type: "PY_RUN", principal: "library", hardened: true, code: "", image: null, library: { op, lib } };
    const attempt = () => ensureOffscreen().then(() => chrome.runtime.sendMessage(msg));
    const res = await attempt().catch((err) => {
        if (!/Receiving end does not exist|Could not establish connection/.test(String(err?.message || err))) throw err;
        forgetOffscreen();
        return attempt();
    }) as { ok?: boolean; error?: string; library?: { why: string; defs?: { name: string; signature: string }[]; constants?: string[] } } | undefined;
    if (!res?.ok || !res.library) return { why: `the Python sandbox did not answer (${res?.error ?? "no reply"})` };
    return res.library;
}
