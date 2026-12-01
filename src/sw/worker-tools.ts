// worker-tools.ts — builtin tools of a worker-built run that never read the page, built to run in the worker.

// A tool run in the page puts what it reads into the page's world: a `fetch_url` of another site, or a credentialed
// read, sat in the page's realm and its fetch cache, readable by anything on the page (docs/spec/SITE_ACCESS.md,
// slice 2 part 2). These are the same tools, from the same factories, given an `ml` whose members the worker answers
// itself: the descriptor the model is shown and the run's approval are unchanged, and only where the body runs moves.

import { judgeCall, fetchFacts, runPolicies } from "./sw-policies";
import { checkProposals } from "./policy-proposal";
import { proposePolicyTool } from "../tools/propose-policy-tool";
import { changeSettingTool } from "../tools/change-setting-tool";
import { changeSettingApproved } from "./sw-change-setting";
import { proposeManifestTool } from "../tools/propose-manifest-tool";
import { proposeFilesRuleTool } from "../tools/propose-files-rule-tool";
import { filesRuleOutcome } from "./sw-files-proposal";
import { pythonInstallTool } from "../tools/python-install-tool";
import { installOutcome } from "./sw-pkg-install";
import { taskTool } from "../tools/task-tool";
import { detachedCapMs, taskAction } from "./sw-tasks";
import { proposalOutcome } from "./sw-manifest-proposal";
import { isLibraryDraft, libraryOutcome } from "./sw-library-proposal";
import type { FetchLlmPayload, FetchResult, MlApi, MlTool, ShotBox, SubcallUsage, TokenUsage } from "../contract";
import type { MintToken } from "../python/python-tool";
import { spendOf } from "../contract/contract-chat";
import { fetchTool, defineTool, pythonTool, type KeepText } from "../ml/ml-tool-factories";
import { storeText } from "./sw-values";
import { sitePathUrl } from "../ml/ml-python";
import type { TableAnswer, TableReadOpts } from "../python/table-answer";
import type { RunDeref } from "./worker-readonly-ml";
import type { FileResolution } from "../pointers/file-pointer";
import { FILE_PREFIX } from "../pointers/token-prefixes";
import { googleSheetCsvUrl, googleSheetId, isCurrentPage, typeFromExtension } from "../dom/dom";
import { runPython } from "./sw-python";
import { leaseCell, pyKernelBusy, type PyDetached } from "./sw-python-task";
import type { TaskOutcome } from "./sw-tasks";
import { workerVisionChat } from "./worker-vision";
import { fetchSheetCsv } from "./sw-fetch";
import { tableFromDelimited } from "../table/table-data";
import { derivedFetchFields, cacheCopy, fetchIsCacheable } from "../ml/fetch-result";
import { hintSession } from "../contract/contract-run";
import { fetchTarget, fetchUrlFor } from "./sw-fetch-url";
import { apiDocsTool } from "../tools/api-docs-tool";
import { WORKER_BUILTINS } from "../tools/tool-registry";
import { makeDomTools } from "../tools/tools";
import { workerAnswerTool } from "./worker-answer";
import { publicConfig } from "../contract/contract-config";
import { senderSelfApproves } from "./sw-site-access";
import { invocationInfo } from "./sw-invocation";
import { senderTrust } from "./sw-consent";
import { htmlToMarkdownOffscreen } from "./sw-offscreen";
import { fetchLLM, getConfig } from "./sw-llm";
import { isWorkerRun } from "./sw-runs";
import { forModelMessages } from "./sw-scrub";
import type { PageTableData } from "./worker-page-read";

/** The builtin tools a worker-built run executes in the worker rather than the page. `look` and `locate` are built per
 *  call, over a vision host pinned to the call's document (worker-look.ts, worker-locate.ts); naming them here gives a
 *  run whose only worker tool they are the state their model calls are metered into from the start. */
export const WORKER_TOOL_NAMES: ReadonlySet<string> = WORKER_BUILTINS;   // the registry's realm "worker"

/** What a run's worker tools ask of the worker's vision (worker-media.ts) and of the run's page (worker-page-read.ts),
 *  handed in by whoever builds the run's tools (sw-local-tools.ts), so this module reaches neither: python_exec's `image`
 *  shot from the worker's own capture with its crop transform, a `cast`'s token minted in the page's registry, a page
 *  table read from the page's DOM, and the page's live document for a `fetch_url` session render of it. */
export interface WorkerPyMedia {
    image(image: string, margin: number): Promise<{ image: string; imageBox: ShotBox | null; documentId: string }>;
    mint: MintToken;
    /** a page table (a CSS selector, or `"current"`), as the page reads it, checked */
    table?(src: string, raw: boolean): Promise<{ label: string; data: PageTableData }>;
    /** the HTML of the document the tab holds now, checked, refused unless the tab is on `url` */
    document?(url: string): Promise<string>;
}

/** What one run's worker tools share: the tab they act for, its fetch cache, and the spend of their model calls. */
interface RunCtx {
    runId: string; tabId: number; tabUrl: () => string; python: boolean; cache: Map<string, FetchResult>; spent: SubcallUsage;
    /** URLs the person approved this run's fetch_url to read, remembered for the run (a repeat auto-approves). */
    consented: Set<string>;
    /** As-you (credentialed) fetches the person approved, each spent by the one call it was approved for. */
    credOnce: Set<string>;
    /** Origins the person approved a navigate to: an as-you grant for every URL under each, in every mode, for the rest
     *  of the run (docs/spec/POLICIES.md, "One consent, scoped by the origin"). Never the start origin, never one a policy
     *  let the run reach: an as-you grant needs a person on a card. */
    origins: Set<string>;
    /** What the python_exec call now running was approved for: external sheet ids, and the code of a cell outside the dialect. Set around the
     *  one call (`grantRunPython`), never on the tab. `inside`: the call is the host's try of the cell INSIDE the dialect,
     *  before its gate, and `refused` is where the fork refused it (`takePyRefusal`). `facts`: what the worker saw of the
     *  cell once it answered, for its recorded facts (`takePyFacts`), read by no decision. */
    pyCall?: { sheets: Set<string>; code: string | null; step?: { seq: number; local: { step: number; seq: number } }; inside?: boolean; refused?: string; bridges?: boolean; facts?: PyCellFacts;
        /** The tables the cell read with `ml.table`, in order, for the run's log (`inputTables`). */
        read?: { src: string; answer: TableAnswer }[];
        /** Remember a Sheet the person approved on a nested ask for the rest of the run (the store the card's sheets go to). */
        approveSheet?: (id: string) => void };
    /** Its python_exec's image and cast (none: a call with an `image` is refused). */
    media?: WorkerPyMedia;
}

/** What the worker saw of one python_exec cell (docs/spec/CELL_FACTS.md): the `ml` members it called over the wire, whether it
 *  set the outside mark, and, for an inside try the sandbox answered, whether its worker already carried the mark. */
export interface PyCellFacts { wire?: { member: string; calls: number }[]; markSet?: boolean; workerKnown?: boolean; markedWorker?: boolean }

const runs = new Map<string, RunCtx>();   // state: plumbing — per run, dropped with its local tools

/**
 * What `ml.table` reads for a run: its tab, fetch cache, page reader and the python_exec call now running, or undefined
 * for a run with no worker tools (one the worker did not build, or one whose tools were dropped).
 * @param runId the run
 */
export function tableCtxOf(runId: string): Pick<RunCtx, "tabId" | "tabUrl" | "cache" | "pyCall" | "media"> | undefined {
    return runs.get(runId);
}

/** The sub-call spend of a run's worker tools so far, for the delta a tool call reports (`subUsage`). */
export function workerSpend(runId: string): SubcallUsage | undefined {
    const s = runs.get(runId)?.spent;
    return s && { ...s, byModel: s.byModel?.map((m) => ({ ...m })), calls_: s.calls_?.slice() };
}

/**
 * What a run's worker tools spent between two reads of {@link workerSpend}, per model too: the `subUsage` a call reports.
 * @param before the spend before the call
 * @param after the spend after it
 * @returns the delta, or undefined when no model call was made
 */
export function spendDelta(before: SubcallUsage | undefined, after: SubcallUsage | undefined): SubcallUsage | undefined {
    if (!after || after.calls <= (before?.calls ?? 0)) return undefined;
    const prev = new Map((before?.byModel ?? []).map((m) => [m.model, m]));
    const byModel = (after.byModel ?? []).map((m) => ({ model: m.model, prompt: m.prompt - (prev.get(m.model)?.prompt ?? 0), completion: m.completion - (prev.get(m.model)?.completion ?? 0), calls: m.calls - (prev.get(m.model)?.calls ?? 0) })).filter((m) => m.calls > 0);
    const calls_ = (after.calls_ ?? []).slice(before?.calls_?.length ?? 0);
    return { prompt: after.prompt - (before?.prompt ?? 0), completion: after.completion - (before?.completion ?? 0), calls: after.calls - (before?.calls ?? 0), ...(byModel.length ? { byModel } : {}), ...(calls_.length ? { calls_ } : {}) };
}

/**
 * Give a run the worker-tool state its worker-side model calls are counted in, when it has none: a run with none of the
 * worker tools still makes vision sub-calls here (the verify after an action).
 * @param runId the run
 * @param tabId its tab
 * @param tabUrl its tab's URL
 */
export function ensureRunState(runId: string, tabId: number, tabUrl: () => string): void {
    if (!runs.has(runId)) runs.set(runId, newRunCtx(runId, tabId, tabUrl, false));
}

/** Fresh worker-tool state for a run. */
const newRunCtx = (runId: string, tabId: number, tabUrl: () => string, python: boolean): RunCtx =>
    ({ runId, tabId, tabUrl, python, cache: new Map(), spent: { prompt: 0, completion: 0, calls: 0 }, consented: new Set(), credOnce: new Set(), origins: new Set() });

/** A successful default-mode fetch this run already made, for a read-only survey's `ml.fetch` (never egresses). */
export function workerFetchCached(runId: string, url: string): FetchResult | undefined {
    return runs.get(runId)?.cache.get(url);
}

/**
 * Record the person's approval of this run's worker-side `fetch_url`. The RUN's, never the tab's: a grant on the tab is
 * one any script on it could spend through its own `FETCH_URL` while the run is there (on an approved site, which may
 * send it), or spend first, racing the worker's call for a one-time as-you read.
 * @param runId the run
 * @param url the approved URL
 * @param credentials an as-you fetch: one call, never remembered
 * @returns false when this worker holds no state for the run, and nothing was granted
 */
export function grantRunFetch(runId: string, url: string, credentials: boolean): boolean {
    const ctx = runs.get(runId);
    if (!ctx) return false;
    (credentials ? ctx.credOnce : ctx.consented).add(url);
    return true;
}

/**
 * Record the person's approval of a navigate to `origin`: an as-you grant for any URL under it, read by this run's
 * worker-side fetch (`runMl`). The RUN's, never the tab's, as {@link grantRunFetch}'s are.
 * @param runId the run
 * @param origin the origin the person approved (`URL.origin`)
 * @returns false when this worker holds no state for the run, and nothing was granted
 */
export function grantRunOrigin(runId: string, origin: string): boolean {
    const ctx = runs.get(runId);
    if (!ctx || !origin || origin === "null") return false;
    ctx.origins.add(origin);
    return true;
}

/** The origins the person approved this run a navigate to ({@link grantRunOrigin}), kept across its turns. */
export const runOrigins = (runId: string): string[] => [...(runs.get(runId)?.origins ?? [])];

/** Whether `url` is under an origin the person approved this run a navigate to ({@link grantRunOrigin}). */
export function runOriginGranted(runId: string, url: string): boolean {
    const ctx = runs.get(runId);
    return !!ctx && originGranted(ctx, url);
}

/** Whether `url`'s origin is one of the run's origin grants. Exact origin: a subdomain is another origin. */
const originGranted = (ctx: RunCtx, url: string): boolean => { try { return ctx.origins.has(new URL(url).origin); } catch { return false; } };

/** Whether an origin grant covers this fetch: `url` is under one, and no policy asks about or refuses the fetch. */
function originCovers(ctx: RunCtx, url: string, mode: { credentials: boolean; rendered: boolean }): boolean {
    if (!originGranted(ctx, url)) return false;
    const d = judgeCall(ctx.runId, "fetch", fetchFacts(url, mode)).decision;
    return d !== "ask" && d !== "deny";
}

/** Grant the python_exec call about to run in the worker what its approval covers, and the step it runs in (its `ml`
 *  calls' asks are shown there); `null` ends the call's grant. `bridges`: a person approved the cell with the card's
 *  JavaScript-bridge line showing (bridge-names.ts), so it runs with that refusal lifted. */
export function grantRunPython(runId: string, grant: { sheets: string[]; code: string | null; step?: { seq: number; local: { step: number; seq: number } }; inside?: boolean; bridges?: boolean; approveSheet?: (id: string) => void } | null): void {
    const ctx = runs.get(runId);
    if (ctx) ctx.pyCall = grant ? { sheets: new Set(grant.sheets), code: grant.code, ...(grant.step ? { step: grant.step } : {}), ...(grant.inside ? { inside: true } : {}), ...(grant.bridges && grant.code !== null ? { bridges: true } : {}), ...(grant.approveSheet ? { approveSheet: grant.approveSheet } : {}) } : undefined;
}

// state: cache — "" once this worker's Python sandbox runs cells inside the dialect, else why it cannot; asked once
let pyDialectReady: Promise<string> | null = null;

/**
 * Whether the sandbox can run a cell inside the dialect at all, asked once per worker life with an empty cell and no
 * inputs: a core without the predicate (the stock one) then never has a call's page table or screenshot read for a try
 * that could only be refused. A probe that cannot be answered is not remembered, so the next try asks again.
 * @param runId the run whose sandbox answers
 * @returns "" when it can, else the reason every cell asks
 */
export function pythonDialectReady(runId: string): Promise<string> {
    const ctx = runs.get(runId);
    if (!ctx) return Promise.resolve("the run's tools are not built here");
    return pyDialectReady ??= runPython({ code: "pass" }, `wpy-${crypto.randomUUID()}`, {
        ownSurface: false, tabId: ctx.tabId, disclose: false, untrusted: async () => true, runGated: true, inside: true, wireRun: ctx.runId, tabUrl: ctx.tabUrl,
    }).then((r) => {
        const why = (r.data as { notInDialect?: unknown; marked?: unknown } | undefined)?.notInDialect;
        if (r.error !== undefined) { pyDialectReady = null; return `the sandbox did not answer (${r.error})`; }
        // A MARKED worker's refusal is that run's worker's, not the sandbox's: kept, it would make every run ask (py-mark.ts).
        if ((r.data as { marked?: unknown } | undefined)?.marked === true) { pyDialectReady = null; return typeof why === "string" ? why : ""; }
        return typeof why === "string" ? why : "";
    });
}

/**
 * Where the fork refused the inside try of the python_exec call now running (its `NotInDialect` text), or undefined
 * when the cell ran inside to the end. Read once by the host's read-only try, which then asks the person.
 * @param runId the run
 * @returns the refusal, or undefined
 */
export function takePyRefusal(runId: string): string | undefined {
    const call = runs.get(runId)?.pyCall;
    const r = call?.refused;
    if (call) delete call.refused;
    return r;
}

/**
 * What the worker saw of the python_exec cell now running (`PyCellFacts`), for its recorded facts. Read by no decision.
 * @param runId the run
 * @returns the facts, or undefined
 */
export function takePyFacts(runId: string): PyCellFacts | undefined {
    const call = runs.get(runId)?.pyCall;
    const f = call?.facts;
    if (call) delete call.facts;
    return f;
}

/** Whether this run's worker-side fetch_url was already approved for `url` (a new one goes to the gate). */
export function runFetchConsented(runId: string, url: string): boolean | undefined {
    return runs.get(runId)?.consented.has(url);
}

/** Whether a person's policy (not the built-in default) allows this run an uncredentialed fetch of `url`. */
function policyAllows(runId: string, url: string): boolean {
    const j = judgeCall(runId, "fetch", fetchFacts(url));
    return j.decision === "allow" && j.by !== "builtin";
}

/** Forget a run's worker-tool state, with its local tools. */
export function dropWorkerTools(runId: string): void { runs.delete(runId); }

/** The tab a run's worker tools act on now: the one they were built for, until the run host moves them
 *  ({@link retabWorkerRun}). */
export const workerRunTab = (runId: string): number | undefined => runs.get(runId)?.tabId;

/**
 * Point a run's worker tools at the tab the run is on now (MOVE_RUN.md): a run the worker built has them registered
 * once, at its start, so a move or a replaced tab reaches them only through this. The run host calls it at each turn's
 * start and from the turn's tab cell.
 * @param runId the run
 * @param to the tab it is on now
 */
export function retabWorkerRun(runId: string, to: number): void {
    const ctx = runs.get(runId);
    if (ctx) ctx.tabId = to;
}

/**
 * Send one model request for a run's worker tool and count what it spent into the run's sub-call tally: the one path
 * every worker-side sub-call takes (fetch_url's reader, the vision calls), so each lands in `subUsage` the same way.
 * @param ctx the run's worker-tool state
 * @param payload the request, as a page would send it in FETCH_LLM
 * @returns the reply's text
 */
async function meteredChat(ctx: RunCtx, payload: FetchLlmPayload): Promise<string> {
    // The utility reader (fetch_url's ASK mode, python's `ml.chat(.., {extend:"utility"})`) is handed text the run read: no registered value goes with it.
    if (payload.extend === "utility" && Array.isArray(payload.messages)) payload = { ...payload, messages: await forModelMessages(payload.messages) };
    const r = await fetchLLM(payload) as { content?: string | null; model?: string | null; usage?: TokenUsage | null };
    const p = r.usage?.promptTokens || 0, c = r.usage?.completionTokens || 0;
    const s = ctx.spent;
    s.prompt += p; s.completion += c; s.calls += 1;
    const model = r.model || payload.model || "unknown";
    const row = (s.byModel ??= []).find((m) => m.model === model);
    if (row) { row.prompt += p; row.completion += c; row.calls += 1; } else s.byModel.push({ model, prompt: p, completion: c, calls: 1 });
    // The call itself, as the page's meter keeps it (bus.ts): spend reads its price snapshot and raw usage from here.
    (s.calls_ ??= []).push({ model, ts: Date.now(), ms: r.usage?.genMs ?? 0, prompt: p, completion: c, ...spendOf(r.usage) });
    return String(r.content ?? "");
}

/**
 * {@link meteredChat} for a run by id: a request built elsewhere (the vision sub-calls' `oneShotRequest`), counted into
 * that run's sub-call spend.
 * @param runId the run
 * @param payload the request
 * @returns the reply's text
 * @throws when this worker holds no worker-tool state for the run (never sent unmetered)
 */
export function runChat(runId: string, payload: FetchLlmPayload): Promise<string> {
    const ctx = runs.get(runId);
    if (!ctx) return Promise.reject(new Error(`no worker state for run ${runId}: its model call was not sent.`));
    return meteredChat(ctx, payload);
}

/**
 * The `ml` a worker tool of one run is given: `fetch` through the same consent checks a page's would pass (the run's
 * approval minted them for its tab), its derived fields with Markdown from the offscreen document, and `chat` for
 * `fetch_url`'s reader, metered as the run's sub-call spend.
 */
function runMl(ctx: RunCtx): MlApi {
    return {
        defineTool,
        fetch: async (url: string, opts: { credentials?: boolean; rendered?: boolean; format?: string } = {}): Promise<FetchResult> => {
            const credentials = !!opts.credentials, rendered = !!opts.rendered;
            const format = opts.format === "html" ? "html" : "markdown";
            const tabUrl = ctx.tabUrl();
            // A SESSION RENDER OF THE PAGE THE RUN IS ON: what the page's own `ml.fetch` answers from its live DOM, with
            // no request and no grant (injected.ts). The worker asks the page for that document's HTML, as plain data,
            // and runs the rest of the tool here, so an `ask` over it is the worker's model call, not the page's.
            // A relative URL names the page the run is on as its absolute form does (fetchTarget).
            const target = fetchTarget(String(url), tabUrl);
            if (credentials && rendered && tabUrl && "url" in target && isCurrentPage(target.url, tabUrl)) {
                if (!ctx.media?.document) throw new Error("the page the run is on cannot be read here.");
                const text = await ctx.media.document(tabUrl);
                const live: FetchResult = { url: tabUrl, status: 200, ok: true, type: "html", typeByHeader: null, typeByContent: "html",
                    typeByExtension: typeFromExtension(tabUrl), contentType: "text/html", text, rendered: true, live: true };
                const md = await htmlToMarkdownOffscreen(text).catch(() => undefined);
                derivedFetchFields(live, { markdown: () => md, python: ctx.python });
                return live;
            }
            const trust = await senderTrust({ tab: { id: ctx.tabId, url: tabUrl } as chrome.tabs.Tab, url: tabUrl });
            const r = await fetchUrlFor({ url: String(url), credentials, rendered, format }, {
                tabId: ctx.tabId, frameUrl: tabUrl, tabUrl, untrusted: trust === "untrusted", disclose: false,
                // The run's own approvals, which no page can reach (grantRunFetch), and its policies (sw-policies.ts), judged
                // here again at the choke point rather than trusted from the gate's earlier answer.
                // An origin the person approved a navigate to covers every URL under it, as you or not, and is not spent;
                // an `ask` or a `deny` over the fetch withdraws it, as it withdraws a tab's remembered consent.
                consented: (u) => ctx.consented.has(u) || originCovers(ctx, u, { credentials, rendered }) || policyAllows(ctx.runId, u),
                takeCred: (u) => ctx.credOnce.delete(u) || originCovers(ctx, u, { credentials, rendered }),
            });
            if (r.error || !r.data) throw new Error(r.error || `the fetch of "${url}" returned nothing`);
            const data = r.data;
            const md = data.type === "html" && typeof data.text === "string" && data.markdown === undefined ? await htmlToMarkdownOffscreen(data.text) : undefined;
            derivedFetchFields(data, { markdown: () => md, python: ctx.python });
            // The page's cache rule, the same function.
            if (fetchIsCacheable(data, { credentials, rendered, format })) ctx.cache.set("url" in target ? target.url : String(url), cacheCopy(data));   // keyed as the fetch was judged, so `tables:` finds it by the absolute URL
            return data;
        },
        // No page here: python_exec's selector warning finds nothing (a send naming a selector goes to the page).
        _queryAll: () => [],
        // fetch_url's whole body past its preview, kept in the value store for the pointer the step mints.
        _keepText: storeText satisfies KeepText,
        pythonExec: (code: string, opts: { image?: unknown; margin?: number; keep?: boolean; onStdout?: (chunk: string, ts?: number) => void; expectMs?: number; late?: (r: Record<string, unknown>) => Promise<TaskOutcome> } = {}) => workerPython(ctx, code, opts),
        // A cast's token goes into the page's registry, where a click resolves it (python-tool.ts `MintToken`).
        _mintToken: ((q, documentId) => {
            if (!ctx.media) return Promise.reject(new Error("no page to mint the token in."));
            return ctx.media.mint(q, documentId);
        }) satisfies MintToken,
        // With `images` (python_exec's verify, asking a vision reader about a chart) it is the vision chat look uses.
        chat: (prompt: string, opts: { model?: string | null; extend?: "utility" | null; numCtx?: number | null; images?: string[]; maxTokens?: number | null } = {}): Promise<string> => opts.images?.length
            ? workerVisionChat(ctx.runId, prompt, { images: opts.images, model: opts.model ?? null, maxTokens: opts.maxTokens ?? null, numCtx: opts.numCtx ?? null })
            : meteredChat(ctx, {
            messages: [{ role: "user", content: prompt }], model: opts.model ?? null, extend: opts.extend ?? null,
            numCtx: opts.numCtx ?? null, think: false, hint: { use: "agent", session: hintSession(ctx.runId) },
        }),
    } as unknown as MlApi;
}

/** What a run's `ml.table` reader needs beyond the run's own tools: its pointers, its attached files, and how a Sheet the
 *  person has not approved is put to them (or refused). */
export interface TableReadDeps {
    /** The run's pointer resolver; absent before the loop has handed it over. */
    deref?: RunDeref;
    /** Resolve an `@file:` reference against the run's attached files. */
    file(ref: string): FileResolution;
    /** Whether a stored value is held by this run. */
    holds(key: string): Promise<boolean>;
    /** A Sheet this call was not approved for: resolves when the person allows it, throws why when not. */
    sheet(id: string, url: string): Promise<void>;
    /** Whether the run offers `propose_files_rule`, so a hidden file's sentence may name it. */
    offersFilesRule?: boolean;
}

type Cell = string | number | boolean | null;

/** The longest source string `ml.table` reads: a CSS selector or a URL, never a document. */
export const TABLE_SRC_MAX = 4096;

/**
 * One `ml.table(src)` read for a run the worker built, judged exactly as a `tables` source was (ML_TABLE.md, ruling 70):
 * a selector or `"current"` is the page's table, read by the page from its DOM and checked here (worker-page-read.ts); a
 * URL (or a path on the tab's site, `sitePathUrl`) is read from the run's fetch cache and never fetched; a Google Sheet,
 * an external one or `"current"` on a Sheet's page, is read with the person's cookies only on a site that approves its
 * own actions or once this call or the person approved it; an `@tool:` pointer is its table, the stored whole when the
 * pointer holds a preview; an `@file:` pointer is its `/files/attached/` path (ruling 107); and a `/files/` path is read
 * by the offscreen document through the run's own reader (table-answer.ts), so a hidden file is refused there.
 * @param ctx the run's tab, fetch cache, python_exec grant and page reader
 * @param src the source
 * @param opts `raw`, `delimiter`, `header`
 * @param deps the run's pointers, files and Sheet approval
 * @returns the answer the sandbox builds its DataFrame from
 * @throws a sentence naming what is wrong and what to pass instead
 */
export async function workerTableRead(ctx: Pick<RunCtx, "tabId" | "tabUrl" | "cache" | "pyCall" | "media">, src: unknown, opts: TableReadOpts, deps: TableReadDeps): Promise<TableAnswer> {
    if (typeof src !== "string" || !src.trim()) throw new Error(`ml.table takes a source string (a CSS selector, "current", a URL, "@tool:<id>", "@file:<id>" or a /files/ path), got ${src === "" ? "an empty string" : typeof src}.`);
    if (src.length > TABLE_SRC_MAX) throw new Error(`ml.table: a source is a selector, a URL or a pointer, at most ${TABLE_SRC_MAX} characters; this one is ${src.length}.`);
    const s = src.trim();
    const raw = !!opts.raw;
    const delimited = { ...(opts.delimiter !== undefined ? { delimiter: opts.delimiter } : {}), ...(opts.header !== undefined ? { header: opts.header } : {}) };
    const notDelimited = (what: string): void => {
        if (opts.delimiter !== undefined || opts.header !== undefined) throw new Error(`ml.table: ${what} names its own columns, so delimiter and header do not apply. Drop them, or read a CSV.`);
    };
    // An attached file is its path, so one file has one judgement and one set of bytes (ruling 107).
    if (s.startsWith(FILE_PREFIX)) {
        const r = deps.file(s);
        if (!r.file) throw new Error(r.error);
        // The name is the person's; normalized like any /files path, so a name with `..` in it cannot point the read elsewhere.
        // Every refusal names the source as written, never the path built from the stored name (FILE_ATTACHMENTS.md,
        // "Names under `/files`", rule 5).
        const unreadable = `ml.table(${JSON.stringify(s)}): that file's name is not one it can be read under; read it at its /files/ path.`;
        let path: string;
        try { path = filesTablePath(`/files/attached/${r.file.id}/${r.file.name}`); } catch { throw new Error(unreadable); }
        if (!path.startsWith(`/files/attached/${r.file.id}/`)) throw new Error(unreadable);
        return { source: { kind: "file", label: `${FILE_PREFIX}${r.file.id}`, ...(deps.offersFilesRule ? { offersFilesRule: true } : {}) }, data: { kind: "file", path, ...(raw ? { raw } : {}), ...delimited } };
    }
    if (/^\/files(\/|$)/.test(s)) {
        const path = filesTablePath(s);
        return { source: { kind: "file", label: path, ...(deps.offersFilesRule ? { offersFilesRule: true } : {}) }, data: { kind: "file", path, ...(raw ? { raw } : {}), ...delimited } };
    }
    if (s.startsWith("@tool:")) {
        notDelimited(`a pointer's table`);
        if (!deps.deref) throw new Error(`ml.table(${JSON.stringify(s)}): a pointer is read only once the run's loop holds its pointers, which it does not yet.`);
        const read = deps.deref(s);
        const t = read.meta?.table;
        if (!t) throw new Error(read.meta ? `ml.table(${JSON.stringify(s)}): that pointer is ${read.meta.kind}, not a table. Read it with ml.dereference.` : read.value);
        const label = `@tool:${read.meta!.id}${read.meta!.label ? ` (${JSON.stringify(read.meta!.label)})` : ""}`;
        const total = t.shape?.[0];
        const preview = t.truncated || (typeof total === "number" && total > t.rows.length);
        const key = read.meta!.value;
        if (preview && key) {
            if (!(await deps.holds(key))) throw new Error(`ml.table(${JSON.stringify(s)}): that stored table is not held by this run.`);
            return { source: { kind: "pointer", label }, preview: t.rows as Cell[][], ...(typeof total === "number" ? { rowCount: total } : {}),
                data: { kind: "value", key, label, columns: [...t.columns], ...(t.delimiter ? { delimiter: t.delimiter } : {}), ...(t.headerless ? { headerless: true } : {}) } };
        }
        if (preview) throw new Error(`ml.table(${JSON.stringify(s)}): that pointer holds ${t.rows.length.toLocaleString("en-US")} of ${typeof total === "number" ? total.toLocaleString("en-US") : "more"} rows, a preview rather than the whole table. Read the URL fetch_url read, ml.table("<the url>"), for the whole parsed table.`);
        return { source: { kind: "pointer", label }, data: { kind: "rows", columns: [...t.columns], rows: t.rows as Cell[][] } };
    }
    // `current` on a Google Sheet's page is that sheet, as the page's reader reads it (ml-python.ts `hoistTable`).
    const sheetPage = s === "current" && googleSheetCsvUrl(ctx.tabUrl()) ? ctx.tabUrl() : null;
    // A path on the tab's site is that URL, by the page's own rule (`sitePathUrl`), and is then read from the run's
    // fetches only, as a full URL is: never fetched here, never sent to the DOM reader as a selector.
    const url = sheetPage ?? sitePathUrl(s, ctx.tabUrl()) ?? s;
    const csvUrl = /^https?:\/\//i.test(url) ? googleSheetCsvUrl(url) : null;
    if (csvUrl) {
        const id = googleSheetId(url);
        // A Sheet is read with the person's login, so the call must have been approved for it: the gate approves the
        // ones the code names as literals (dom.ts externalSheetIds), and any other asks here, on a trusted page too, since
        // a source the code COMPUTES is seen by no gate. The page's own Sheet (`current` on a Sheet's tab) is the page.
        if (!sheetPage && !(id && ctx.pyCall?.sheets.has(id))) {
            await deps.sheet(id ?? url, url);
            if (id) { ctx.pyCall?.sheets.add(id); ctx.pyCall?.approveSheet?.(id); }
        }
        const { csv, name: sheetName } = await fetchSheetCsv(csvUrl);
        const sheet = tableFromDelimited(csv, { delimiter: opts.delimiter ?? ",", raw, ...(opts.header !== undefined ? { header: opts.header } : {}) });
        return { source: sheetPage ? { kind: "sheet-current", label: "current sheet" } : { kind: "sheet-external", label: id || url, name: sheetName }, data: { kind: "rows", columns: sheet.columns, rows: sheet.rows } };
    }
    // A page table: read by the page from its own DOM, the one thing about this call it is asked.
    if (!/^https?:\/\//i.test(url)) {
        notDelimited("a page table");
        if (!ctx.media?.table) throw new Error(`ml.table(${JSON.stringify(url)}) is a page table, and this run cannot read the page here.`);
        const t = await ctx.media.table(url, raw);
        return { source: { kind: "dom", label: t.label }, data: t.data };
    }
    const cached = ctx.cache.get(url);
    if (cached?.table) {
        // The cache's parse is the table; a caller's own delimiter, header or raw parses its text again for this call.
        if ((opts.delimiter !== undefined || opts.header !== undefined || raw) && typeof cached.text === "string" && !cached.truncated) {
            const t = tableFromDelimited(cached.text, { raw, ...delimited });
            return { source: { kind: "fetch", label: cached.url }, data: { kind: "rows", columns: t.columns, rows: t.rows } };
        }
        return { source: { kind: "fetch", label: cached.url }, data: { kind: "rows", columns: cached.table.columns, rows: cached.table.rows } };
    }
    throw new Error(cached
        ? `ml.table(${JSON.stringify(url)}): it was fetched but is not a table (type: ${cached.type}). Only a CSV/TSV reads as a table.`
        : `ml.table(${JSON.stringify(url)}): it is not among this run's fetches. Call fetch_url on it, then read it here.`);
}

/**
 * A `/files/` source as the one path the reader is asked for: `.` and `..` resolved, and refused when it climbs out of
 * `/files/` or names the folder itself. Whether it exists, is hidden or is a directory is the reader's to say.
 * @param src the source, starting `/files`
 * @returns the normalized path
 * @throws when it does not stay under `/files/`
 */
export function filesTablePath(src: string): string {
    const out: string[] = [];
    for (const part of src.split("/").slice(2)) {
        if (part === "" || part === ".") continue;
        if (part === "..") { if (!out.length) throw new Error(`ml.table(${JSON.stringify(src)}): that path climbs out of /files/.`); out.pop(); continue; }
        out.push(part);
    }
    if (!out.length) throw new Error(`ml.table(${JSON.stringify(src)}): that is the /files/ folder, not a file. List it with os.listdir("/files").`);
    return `/files/${out.join("/")}`;
}

/** `ml.pythonExec` for a run's python_exec in the worker: `runPython` with the run as the caller (a cell outside the
 *  dialect only for the code this call was approved for), live stdout straight to the call's output. The cell reads its
 *  tables itself, with `ml.table` (sw-ml-table.ts), and each one it read is listed with the result. */
async function workerPython(ctx: RunCtx, code: string, opts: { image?: unknown; margin?: number; keep?: boolean; onStdout?: (chunk: string, ts?: number) => void; expectMs?: number; late?: (r: Record<string, unknown>) => Promise<TaskOutcome> }) {
    // The kernel is locked while the run's detached cell runs (sw-python-task.ts): refused, never queued behind it,
    // which would put the next cell's start bound on the detached one. Cells inside the dialect included.
    const busy = pyKernelBusy(ctx.runId);
    if (busy) throw new Error(busy);
    // The image first, as the page's pythonExec shoots it before loading its tables: from the worker's own capture.
    let shot: { image: string; imageBox: ShotBox | null; documentId: string } | null = null;
    if (opts.image != null && opts.image !== "") {
        if (typeof opts.image !== "string") throw new Error("python_exec image — pass a CSS selector or an @pt:/@box: token.");
        if (!ctx.media) throw new Error("python_exec image — no screenshot can be taken for this run here.");
        shot = await ctx.media.image(opts.image, typeof opts.margin === "number" && Number.isFinite(opts.margin) ? opts.margin : 0);
    }
    // Filled by the cell's own `ml.table` calls as it runs (`runTable`); a late result reads the same list.
    const loaded: { src: string; answer: TableAnswer }[] = ctx.pyCall ? (ctx.pyCall.read = []) : [];
    // Not derived from anything the page knows (the run id reaches it): a stream id it cannot name.
    const requestId = `wpy-${crypto.randomUUID()}`;
    // A LEASED cell: the tool handed its own formatter (`late`) for a result that arrives after the call detached. Its id
    // is the stream's: one this worker made, which nothing outside it can name.
    const leased = typeof opts.late === "function";
    // The person's cap on a detached task (DevTools Settings), read at the call and sent with the cell.
    const detachedMaxMs = leased ? await detachedCapMs() : undefined;
    let attached = true;
    const onStdout = opts.onStdout && ((chunk: string, ts?: number) => { if (attached) opts.onStdout!(chunk, ts); });
    // The call's own grant, kept: the facts of its cell land on it, and a late answer's on a grant no step reads any more.
    const pyCall = ctx.pyCall;
    const call = runPython({
        code, image: shot?.image ?? null, stream: !!opts.onStdout, ...(opts.keep === true ? { keep: true } : {}),
    }, requestId, {
        ownSurface: false, tabId: ctx.tabId, disclose: false,
        untrusted: async () => (await senderTrust({ tab: { id: ctx.tabId, url: ctx.tabUrl() } as chrome.tabs.Tab, url: ctx.tabUrl() })) === "untrusted",
        pyCodeOk: (c) => ctx.pyCall?.code === c, runGated: true,
        wireRun: ctx.runId, tabUrl: ctx.tabUrl, ...(ctx.pyCall?.step ? { wireStep: ctx.pyCall.step } : {}),
        ...(onStdout ? { stream: onStdout } : {}),
        ...(ctx.pyCall?.inside ? { inside: true } : {}),
        ...(ctx.pyCall?.bridges ? { bridges: true } : {}),
        ...(leased ? { cell: requestId, detachedMaxMs } : {}),
        ...(pyCall ? { onCellFacts: (f: { wire: { member: string; calls: number }[]; markSet: boolean }) => { pyCall.facts = { ...pyCall.facts, wire: f.wire, ...(f.markSet ? { markSet: true } : {}) }; } } : {}),
    });
    // What the cell answered, as the tool reads it. A late one's (once detached) is read with the call's grant gone, so
    // what it needs from the run is taken now (`pyCall`, above).
    const shape = (r: Awaited<typeof call>) => pythonShape(r, pyCall, shot, loaded);
    if (!leased) return shape(await call);
    const expectMs = typeof opts.expectMs === "number" && Number.isFinite(opts.expectMs) && opts.expectMs > 0 ? Math.floor(opts.expectMs) : null;
    const late = opts.late!;
    const r = await leaseCell({ runId: ctx.runId, cell: requestId, ...(pyCall?.step ? { seq: pyCall.step.seq } : {}), expectMs, ...(detachedMaxMs !== undefined ? { detachedMaxMs } : {}), call, onDetach: () => { attached = false; },
        late: async (x) => { let res: Record<string, unknown>; try { res = shape(x); } catch (e) { return { status: "failed", text: (e as Error)?.message || String(e), result: null }; } return late(res); } });
    return (r as PyDetached).detached ? r as PyDetached : shape(r as Awaited<typeof call>);
}

/** A sandbox answer as python_exec reads it: a refusal or failure thrown, the cell's inputs and its stored table added. */
function pythonShape(r: { data?: unknown; error?: string }, pyCall: RunCtx["pyCall"], shot: { image: string; imageBox: ShotBox | null; documentId: string } | null, loaded: { src: string; answer: TableAnswer }[]): Record<string, unknown> {
    if (r.error !== undefined) throw new Error(r.error);
    // Outside the dialect: nothing of the try reaches the model (its output is discarded); the host reads the refusal.
    const outside = (r.data as { notInDialect?: unknown } | undefined)?.notInDialect;
    // Whether the worker the inside try reached carried the outside mark: the class of the cell's worker (ruling 102).
    if (pyCall?.inside && r.data) pyCall.facts = { ...pyCall.facts, workerKnown: true, markedWorker: (r.data as { marked?: unknown }).marked === true };
    if (pyCall?.inside && typeof outside === "string") { pyCall.refused = outside; throw new Error(`Not in the Python dialect: ${outside}`); }
    const res = r.data as { table?: { columns: string[]; rows: unknown[][] }; valueKey?: string } & Record<string, unknown>;
    const extra: Record<string, unknown> = {};
    // What the sandbox saw, the crop transform a cast projects through, and the document a cast mints its token in.
    if (shot) { extra.inputImage = shot.image; extra.imageDocument = shot.documentId; if (shot.imageBox) extra.imageBox = shot.imageBox; }
    if (res?.table) extra.resultTable = { ...res.table, ...(res.valueKey ? { value: res.valueKey } : {}) };
    if (loaded.length) extra.inputTables = loaded.map(({ src, answer: l }) => ({
        name: src, source: l.source,
        ...(l.data.kind === "rows" ? { columns: l.data.columns, rows: l.data.rows } : l.data.kind === "value" ? { columns: l.data.columns, rows: l.preview ?? [], ...(l.rowCount != null ? { rowCount: l.rowCount } : {}) } : l.data.kind === "file" ? { path: l.data.path } : { html: true }),
    }));
    return { ...res, ...extra };
}

/**
 * Build the worker tools a run offers, each from the page's own factory.
 * @param runId the run
 * @param tabId its tab
 * @param tabUrl the tab's URL now (read at each call: the run navigates)
 * @param names the run's tool names; only those in {@link WORKER_TOOL_NAMES} are built
 * @param media python_exec's image and cast in the worker (none: an `image` is refused)
 * @returns the tools to register as the run's local tools
 */
export function buildWorkerTools(runId: string, tabId: number, tabUrl: () => string, names: readonly string[], media?: WorkerPyMedia): MlTool[] {
    const wanted = names.filter((n) => WORKER_TOOL_NAMES.has(n));
    if (!wanted.length) return [];
    const ctx: RunCtx = runs.get(runId) ?? newRunCtx(runId, tabId, tabUrl, false);
    // State made earlier (by ensureRunState, for a verify) learns the run's tools here.
    ctx.tabId = tabId; ctx.tabUrl = tabUrl; ctx.python = names.includes("python_exec");
    if (media) ctx.media = media;
    runs.set(runId, ctx);
    return makeWorkerTools(runId, ctx, wanted);
}

/**
 * The descriptions and parameters of the worker tools a run offers, built by the factories {@link buildWorkerTools}
 * runs, on the same `ml`: what a run the worker drives must read of them (sw-run-host.ts, `workerFacing`). Builds the
 * tools only for their texts: no run state is made or changed.
 * @param runId the run
 * @param names the run's tool names; only those in {@link WORKER_TOOL_NAMES} are built
 * @returns the tools, as built, to read their texts from
 */
export function workerToolTexts(runId: string, names: readonly string[]): MlTool[] {
    const wanted = names.filter((n) => WORKER_TOOL_NAMES.has(n));
    if (!wanted.length) return [];
    return makeWorkerTools(runId, newRunCtx(runId, -1, () => "", names.includes("python_exec")), wanted);
}

/** {@link buildWorkerTools}' factories over `ctx`'s `ml`, one tool per wanted name. */
function makeWorkerTools(runId: string, ctx: RunCtx, wanted: readonly string[]): MlTool[] {
    const ml = runMl(ctx);
    // agent_api_docs reads the shortcut and the config here, where the page would have asked for them by message.
    const docs = { invocation: invocationInfo, config: async () => publicConfig(await getConfig(), await senderSelfApproves({ url: ctx.tabUrl() })), freeSettings: () => isWorkerRun(runId) };
    // answer keeps the run's set here, with the page's descriptor (what the model is shown); worker-answer.ts.
    const pageAnswer = () => makeDomTools(defineTool).find((t) => t.name === "answer")!;
    // `look` and `locate` are none of these: the run host builds them for each call (worker-look.ts, worker-locate.ts).
    return wanted.map((n) => (n === "fetch_url" ? fetchTool.call(ml) : n === "python_exec" ? pythonTool.call(ml) : n === "agent_api_docs" ? apiDocsTool(defineTool, docs) : n === "answer" ? workerAnswerTool(runId, pageAnswer())
        : n === "propose_policy" ? proposePolicyTool(defineTool, { check: checkProposals, added: (q) => runPolicies(runId).find((r) => r.consumer === q.consumer && r.source === q.source && r.effect === q.effect)?.label })
        : n === "task" ? taskTool(defineTool, { act: (a) => taskAction(runId, a) })
        : n === "propose_manifest" ? proposeManifestTool(defineTool, { outcome: (a) => isLibraryDraft(a) ? libraryOutcome(runId, a) : proposalOutcome(runId, a) })
        : n === "propose_files_rule" ? proposeFilesRuleTool(defineTool, { outcome: (a) => filesRuleOutcome(runId, a) })
        : n === "python_install" ? pythonInstallTool(defineTool, { outcome: (a) => installOutcome(runId, a) })
        : n === "change_setting" ? changeSettingTool(defineTool, { write: (a) => changeSettingApproved(runId, a) })
        : null)).filter((t): t is MlTool => !!t);
}
