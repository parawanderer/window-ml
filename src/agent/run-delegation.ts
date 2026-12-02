// PAGE-SIDE tool delegation. The agent loop runs in the BACKGROUND (extension origin, so
// its approval decision is unforgeable by the page), but page-context tools (exec/click/type/look/
// locate/DOM survey) must run where the DOM is: the page's main world. So the toolset — live MlTool
// objects, whose run() functions can't cross the window bus — is registered here per RUN, and the
// background asks the page to run a named tool via RUN_TOOL_IN_PAGE (relayed by content.ts as a
// PAGE_TOOL_RUN window message; the reply rides back as PAGE_TOOL_RESULT).
//
// Only the SERIALIZABLE parts of the result cross back to the background (result string, screenshot
// data-URL, render descriptors, an element COUNT). The real DOM Nodes an answer-capable tool returns
// stay page-side, accumulated in the run record so ml.agent can assemble AgentResult.elements once the
// background reports the run finished. This is the transport half of design A; the loop that drives it
// is `runAgentLoop` (agent-loop.ts), assembled background-side in a later slice.
import type { MlTool } from "../contract/contract-agent";
import type { AnswerMedia } from "../contract/contract-render";
import type { PageReadRequest, PageToolEnvelope } from "../contract/contract-messages";
import { pageTable } from "../ml/ml-python";
import type { SubcallUsage } from "../contract/contract-debug";
import { hintSession } from "../contract/contract-run";
import { outputCapEscalated } from "../contract/contract-pointers";
import { pageWorldRefusal } from "../tools/tool-details";
import { executeTool, toolContext, answerSetFor, withRunSession, withRunDeref } from "../tools/tool-exec";
import { expandPointers } from "../pointers/pointer-macro";
import { columnsViaBackground } from "../tools/deref-read";
import { preResolvedDeref, type PreRead } from "../pointers/named-reads";
import { actElement, captureVerify, captureVerifyElement, clickHref, verifyInWorker } from "../tools/builtin-tools";
import { pageVisionHost, pageGeometry, answerGeometry, type PageGeometry, type GeometryRequest } from "../dom/page-geometry";
import { htmlToMarkdown } from "../dom/html-to-md";
import { clipOut, elLine, errText } from "../dom/dom";
import { makeAnswerFacade, finalizeAnswer, AnswerLog, type AnswerShapeItem, type AnswerArgs, type AnswerSelection } from "../pointers/answer-set";
import { hiddenMlMembers } from "../ml/ml-member-tools";
import { runPipe, pipeHint } from "../pointers/text-pipe";
import { descriptorFor } from "../tools/render-descriptor";
import { evalReadonly, Denied } from "../readonly-exec";
import { makeStreamSender } from "./stream-sender";
import { formatReadonlyExec, readonlyRefused } from "./approval";
import { subcallUsage } from "../bus";
import { defineState, readState, readableMembers } from "../state-registry";
import { pageHostedAnswer } from "./page-run-state";
import { type ChannelMessage, onIsolated, toIsolated } from "../page-channel";
import { surveyWhere } from "../tools/exec-trace";
import type { StoredReadPlan } from "../table/table-plan";

/** The delegated vision-sub-call tokens `fn` spent, as a DELTA around the page-side meter (bus.ts). The
 *  background loop can't read the page's accumulator, so each delegated tool call reports its own spend and
 *  the SW sums them per turn. Undefined when nothing was delegated (keeps the envelope clean). */
async function withSubUsage<T extends PageToolEnvelope>(fn: () => Promise<T>): Promise<T> {
    const before = subcallUsage();
    const env = await fn();
    const after = subcallUsage();
    const sub: SubcallUsage = { prompt: after.prompt - before.prompt, completion: after.completion - before.completion, calls: after.calls - before.calls };
    // Per-model DELTA too, so the background tally can attribute the spend (chat_metadata "which model cost
    // what") on the delegated path — not just the page loop. after minus before, per model, calls>0 only.
    const b = new Map((before.byModel || []).map(x => [x.model, x]));
    const byModel = (after.byModel || []).map(a => {
        const prev = b.get(a.model);
        return { model: a.model, prompt: a.prompt - (prev?.prompt || 0), completion: a.completion - (prev?.completion || 0), calls: a.calls - (prev?.calls || 0) };
    }).filter(d => d.calls > 0);
    if (byModel.length) sub.byModel = byModel;
    if (sub.calls > 0) env.subUsage = sub;
    return env;
}

/** One active agent run's page-side state: its toolset by name. The designated answer (nodes, media,
 *  text) lives in the run's AnswerSet, keyed off `byName` (see `runAnswer`) — nodes can't cross the bus. */
export interface PageRun {
    byName: Record<string, MlTool>;
    model?: string | null;         // the run's driver model, for the tools' ToolContext (background-delegated path)
    driverSees?: boolean;          // does the driver see natively (native vs delegated look/locate feedback)
    visionModel?: string | null;   // the resolved vision reader — both carried onto the delegated ToolContext
    geo?: PageGeometry;            // the run's page geometry, answering the worker's vision host (made on first use)
}

/** Assemble a delegated run's page-side answer, from its (page-side) AnswerSet: the live nodes →
 *  AgentResult.elements, the captured visuals → the HUD card, the set → markdown for AgentResult.answer.
 *  `summary` (from the background loop's result) drives finalizeAnswer's dedup of a token already cited
 *  inline — omitted (a cancel path with no result) → the plain designated set. */
export function runAnswer(run: PageRun, summary = ""): { elements: Node[]; media: AnswerMedia[]; answer: string } {
    const set = answerSetFor(run.byName);
    return { elements: set.elements() as Node[], media: set.media(), answer: finalizeAnswer(set, summary) };
}

const runs = new Map<string, PageRun>();
defineState({
    id: "run.answer", scope: "run", realm: "page", audience: "model", lostOn: ["navigation", "turn-end"],
    describe: "What the run will hand you as its result (`ml.answer`): elements, text and `@tool:` values, in order. Held by the page while a turn runs; handed over when it ends.",
    read: ({ runId }) => {
        if (!runId) return undefined;
        const r = runs.get(runId);
        return (r ? answerSetFor(r.byName) : pageHostedAnswer(runId))?.dump();
    },
});

/** Register an agent run's live toolset page-side (called by ml.agent's START_RUN shim). `model`/`driverSees`/
 *  `visionModel` feed the ToolContext a delegated tool's run(args, ctx) receives (the page loop builds its own
 *  ctx directly, from the SAME values) — so a background-hosted locate reads the same vision facts. */
export function registerRun(runId: string, tools: MlTool[], model: string | null = null, driverSees = false, visionModel: string | null = null): PageRun {
    const run: PageRun = { byName: Object.fromEntries(tools.map(t => [t.name, t])), model, driverSees, visionModel };
    runs.set(runId, run);
    return run;
}

/** End a run and return its record (with the accumulated answered nodes), or undefined if unknown. */
export function endRun(runId: string): PageRun | undefined {
    const run = runs.get(runId);
    runs.delete(runId);
    return run;
}

export function getRun(runId: string): PageRun | undefined { return runs.get(runId); }

/** Run ONE delegated tool call for a background-hosted run → a serializable envelope for the bus.
 *  executeTool already validates args + catches errors (never throws), so this only reduces the
 *  envelope: real nodes → a count, and an answer-capable tool's nodes are stashed page-side. */
const VERIFY_TEXT_MAX = 8000;   // cap the navigate verify:"text" Markdown so a big page can't flood the turn
/** The Stop of each run's read-only survey in flight on this page, by run id: the worker's `CANCEL_TOOL_IN_PAGE`,
 *  relayed as `PAGE_TOOL_CANCEL`, aborts it and the interpreter is not resumed again. The page can post that message
 *  too; all it can do with it is refuse its own survey, which then asks the person (docs/dev/readonly-exec.md). */
const surveyStops = new Map<string, AbortController>();   // state: plumbing

/** Stop run `runId`'s read-only survey in flight on this page, if one is: what `PAGE_TOOL_CANCEL` does. */
export const stopSurvey = (runId: string): void => { surveyStops.get(runId)?.abort(); };

/** A tool of a BACKGROUND-hosted run, executed in the page. Every model call made on its behalf — the tool's
 *  own, and the verify captures below that call vision directly — is labelled as part of the run that caused it
 *  (RequestHint: `use: "agent"`, the run's session). */
export async function runDelegatedTool(runId: string, name: string, args: Record<string, unknown>, opts: { renderOnly?: boolean; readonlyTry?: boolean; precheck?: boolean; verifyAt?: { x: number; y: number }; verifyViewport?: boolean; verifyText?: "strip" | "all"; verifyPipe?: string; verifyElement?: string; verifyFocus?: boolean; verifyInWorker?: boolean; reads?: PreRead[]; answerShape?: AnswerShapeItem[]; answerSelect?: AnswerArgs; geometry?: GeometryRequest; pageRead?: PageReadRequest; crossOriginWord?: boolean; onStream?: (text: string, ts?: number) => void } = {}): Promise<PageToolEnvelope> {
    return withRunSession(hintSession(runId), () => runDelegatedToolIn(runId, name, args, opts));
}

async function runDelegatedToolIn(runId: string, name: string, args: Record<string, unknown>, opts: { renderOnly?: boolean; readonlyTry?: boolean; precheck?: boolean; verifyAt?: { x: number; y: number }; verifyViewport?: boolean; verifyText?: "strip" | "all"; verifyPipe?: string; verifyElement?: string; verifyFocus?: boolean; verifyInWorker?: boolean; reads?: PreRead[]; answerShape?: AnswerShapeItem[]; answerSelect?: AnswerArgs; geometry?: GeometryRequest; pageRead?: PageReadRequest; crossOriginWord?: boolean; onStream?: (text: string, ts?: number) => void } = {}): Promise<PageToolEnvelope> {
    const run = runs.get(runId);
    if (!run) return { result: `Error: no active agent run "${runId}" on this page (it may have ended).`, noRun: true };
    // A worker-built run's `answer` tool runs in the worker, and asks the page only for a selector's elements: this
    // page's DOM, its preview and its crops. The nodes stay here; the set they join is the worker's (worker-answer.ts).
    // `mediaInWorker`: the worker crops each element's media from its own capture (worker-media.ts), so the page captures
    // nothing and answers each item's shape only.
    if (opts.answerSelect) {
        const select = (run.byName.answer as { selectAnswer?: (s: string, i: number | undefined, n: string | undefined, sh: AnswerArgs["show"], capture?: boolean) => Promise<AnswerSelection> } | undefined)?.selectAnswer;
        const a = opts.answerSelect as AnswerArgs & { mediaInWorker?: unknown };
        if (!select || typeof a.selector !== "string") return { result: "Error: this page cannot resolve an answer selector." };
        try {
            const got = await select(a.selector, typeof a.index === "number" ? a.index : undefined, typeof a.note === "string" ? a.note : undefined, a.show, a.mediaInWorker !== true);
            return { result: "", answerSelection: { count: got.count, ...(got.preview ? { preview: got.preview } : {}), ...(got.media?.length ? { media: got.media } : {}) } };
        } catch (e) { return { result: `Error: ${errText(e)}` }; }
    }
    // A worker tool's question about this page's own content (worker-page-read.ts): a page table for a python_exec, or
    // the live document for a `fetch_url` session render of the page the run is on. Answered from the DOM as plain data,
    // which the worker checks; the worker runs the tool, so nothing of the call but the source comes here.
    if (opts.pageRead) {
        const r = opts.pageRead;
        try {
            if (r.kind === "table" && typeof r.src === "string") {
                const ml = window.ml as unknown as import("../contract").MlApi;
                const t = pageTable(ml, r.src, r.raw === true);
                return { result: "", pageRead: { table: { label: (t.source as { label?: string }).label ?? r.src, data: t.data } } };
            }
            if (r.kind === "document") {
                const doctype = document.doctype ? `<!DOCTYPE ${document.doctype.name}>\n` : "";
                return { result: "", pageRead: { html: doctype + document.documentElement.outerHTML } };
            }
        } catch (e) { return { result: "", pageRead: { error: errText(e) } }; }
        return { result: "", pageRead: { error: "this page cannot answer that." } };
    }
    // A worker vision host's question about this page's layout (worker-vision-host.ts): answered from the DOM, as plain
    // data, by the run's own page geometry. No capture, prompt, image or model name comes with it; the worker checks
    // the answer field by field (geometry-check.ts).
    if (opts.geometry) {
        if (!run.geo) run.geo = pageGeometry();
        const g = opts.geometry;
        const a = g && typeof g === "object" && typeof g.seq === "number" ? await answerGeometry(run.geo, g) : null;
        return a ? { result: "", geometry: a } : { result: "Error: this page cannot answer that layout question." };
    }
    // navigate({ verify: "text" / "text-all" }): after the destination page re-adopts, the background rings
    // back HERE to distil the new page's DOM to Markdown (same HTML→Markdown as fetch_url) — a text-only way to
    // SEE where you landed without a screenshot (cheaper for a text driver, and no vision needed). "strip" drops
    // nav/header/footer/aside (the content); "all" keeps them. Same await/merge path as the screenshot verify.
    if (opts.verifyText) {
        const html = (typeof document !== "undefined" ? document.documentElement?.outerHTML : "") || "";
        let md = htmlToMarkdown(html, { stripChrome: opts.verifyText === "strip" });
        const label = opts.verifyText === "strip" ? "nav/chrome stripped" : "full page";
        // `pipe`: scan/filter the destination Markdown through the same safe grep/head/tail/… dialect as
        // fetch_url. Pure text; a bad command → an actionable error (exec hint gated on exec being wired this run).
        let footer = "";
        if (opts.verifyPipe && opts.verifyPipe.trim()) {
            const p = opts.verifyPipe.trim(), src = md;
            const nlines = (s: string): number => s === "" ? 0 : s.replace(/\n$/, "").split("\n").length;
            try { md = runPipe(src, p); }
            catch (e) {
                const escape = ("exec" in run.byName) ? " For anything more complex, read the page in an exec survey instead." : "";
                return { result: `Destination page — pipe error: ${errText(e)}${pipeHint(errText(e))}${escape}` };
            }
            footer = `\n\n(piped through \`${p}\`: ${nlines(md)} lines, ${md.length.toLocaleString()} chars — filtered from ${nlines(src)} source lines)`;
        }
        const clipped = clipOut(md, VERIFY_TEXT_MAX);
        const cut = clipped.length < md.length;
        return { result: `Destination page as Markdown (${label}${cut ? ", truncated" : ""}):\n\n${clipped}${footer}` };
    }
    // navigate({ verify: true / "viewport" }): after the destination page re-adopts, the background rings back
    // HERE to capture a WHOLE-VIEWPORT screenshot of the new page (captureVerify, center null) — a vision driver
    // gets it inline, a text-only driver a delegated description. Merged into the navigate result background-side.
    if (opts.verifyViewport) {
        const ctx = toolContext(run.byName, run.model ?? null, null, run.driverSees ?? false, run.visionModel ?? null);
        const ml = (typeof window !== "undefined" ? window.ml : null) as unknown as import("../contract").MlApi;
        if (!ml) return { result: "" };
        return withSubUsage(async () => {
            const v = await captureVerify(pageVisionHost(ml), ctx, null, "navigated");
            return { result: v.content || "", image: v.image, imageLabel: v.imageLabel, feedback: v.feedback };
        });
    }
    // Post-CDP `type` verify — the WHOLE element (verifyElement = a selector) or the FOCUSED element
    // (verifyFocus). The trusted type ran BACKGROUND-side, so the page captures the picture HERE. A canvas /
    // sealed / normal selector shows its whole box; @focus shows document.activeElement (viewport if none).
    if (opts.verifyElement || opts.verifyFocus) {
        const ctx = toolContext(run.byName, run.model ?? null, null, run.driverSees ?? false, run.visionModel ?? null);
        const ml = (typeof window !== "undefined" ? window.ml : null) as unknown as import("../contract").MlApi;
        if (!ml) return { result: "" };
        return withSubUsage(async () => {
            const host = pageVisionHost(ml);
            if (opts.verifyElement) {
                const v = await captureVerifyElement(host, ctx, opts.verifyElement!, "typed");
                return { result: v.content || "", image: v.image, imageLabel: v.imageLabel, feedback: v.feedback };
            }
            const focused = await host.geo.focus();
            const v = focused ? await captureVerifyElement(host, ctx, { focus: true }, "typed", `the focused element ${focused.line}`)
                : await captureVerify(host, ctx, null, "typed");
            return { result: v.content || "", image: v.image, imageLabel: v.imageLabel, feedback: v.feedback };
        });
    }
    // Post-CDP `verify`: the reserved-surface click was done BACKGROUND-side (CDP), so the page-side verify
    // couldn't run inline — the background rings back HERE, after the click, to capture the general-area crop
    // at the click point (captureVerify, with this run's driver-sees/reader ctx). Merged into the click result.
    if (opts.verifyAt) {
        const ctx = toolContext(run.byName, run.model ?? null, null, run.driverSees ?? false, run.visionModel ?? null);
        const ml = (typeof window !== "undefined" ? window.ml : null) as unknown as import("../contract").MlApi;
        if (!ml) return { result: "" };
        // captureVerify makes a delegated describe sub-call for a text-only driver → meter its spend.
        return withSubUsage(async () => {
            const v = await captureVerify(pageVisionHost(ml), ctx, { x: opts.verifyAt!.x, y: opts.verifyAt!.y }, "clicked");
            return { result: v.content || "", image: v.image, imageLabel: v.imageLabel, feedback: v.feedback };
        });
    }
    // A navigate the person's own policy allows (the worker judged it, and says so on the message): this call may cross
    // origins though the run was not started with `crossOrigin`.
    const tool = name === "navigate" && opts.crossOriginWord && run.byName[name] ? (window.ml as unknown as import("../contract").MlApi).navigateTool({ crossOrigin: true }) : run.byName[name];
    if (!tool) return { result: `Error: no tool named "${name}".` };
    // Approval preview: compute the In render for the CALL without RUNNING the tool (side-effect-free).
    if (opts.renderOnly) {
        const { in: renderIn } = descriptorFor(tool, { result: "" }, args);
        return { result: "", renderIn };
    }
    // Doomed-action precheck (click/type): side-effect-free target resolution. A non-null error → the
    // action can only fail, so the background SKIPS the gate and returns it (no pointless approval).
    if (opts.precheck) {
        let pre: string | null = null;
        try { pre = typeof tool.precheck === "function" ? tool.precheck(args) : null; } catch { pre = null; }
        // A click or a type says what it is on (tag, link, accessible name), for the worker's `act` policies to judge. A point
        // token is resolved to the element under it, so a click by point is judged as the click on that element.
        const element = !pre && (name === "click" || name === "type") ? actElement(args as { selector: string; index?: number }) : undefined;
        // A click that follows a link says where to, for the worker to judge before the click (nav-arrival.ts).
        const href = !pre && name === "click" ? clickHref(args as { selector: string; index?: number }) ?? element?.href ?? undefined : undefined;
        return { result: pre || "", precheckFailed: !!pre, ...(href ? { href } : {}), ...(element ? { element } : {}) };
    }
    // Read-only try (exec only): run the mediated interpreter (no eval, no mutation). If in-dialect it
    // BOTH decides auto-approve AND produces the result → the background skips the gate. Out-of-dialect
    // (any NotInDialect/Denied throw) → readonly:false, so the background falls through to the human gate.
    // `window.ml` is passed so the dialect can call its read-only slice (ML_READONLY_METHODS) — the
    // interpreter reduces it to a facade holding nothing else.
    if (opts.readonlyTry) {
        if (name !== "exec" || typeof (args as { js?: unknown }).js !== "string") return { result: "", readonly: false };
        if (outputCapEscalated("exec", args)) return { result: "", readonly: false };   // a raised output cap must hit the human gate
        // A `world` this page's run cannot give (an isolated one) is never surveyed here in the main world: the precheck refuses it.
        if (pageWorldRefusal((args as { world?: unknown }).world)) return { result: "", readonly: false };
        const stop = new AbortController();
        surveyStops.set(runId, stop);
        try {
            // A worker-built run's set is the worker's: the script is given its shape and reports what it changed.
            const log = opts.answerShape ? new AnswerLog(opts.answerShape) : undefined;
            const set = log ?? answerSetFor(run.byName);
            // Expand `@tool:` first (it is not JavaScript, so the tokenizer would refuse it), then REFUSE every pointer
            // read: the worker answered every survey it could (sw-readonly.ts) and sent this one here because it reads
            // the page. Reading the run's pointers here too would put another site's content into a realm the page
            // owns, with no person asked, so a survey that needs both goes to the approval gate instead
            // (docs/spec/SITE_ACCESS.md slice 2, attack 14).
            const { code } = expandPointers((args as { js: string }).js);
            const ro = await withRunDeref(() => { throw new Denied("a survey that reads both the page and the run's pointers needs approval"); }, () => evalReadonly(code, document,
                typeof window !== "undefined" ? window.ml : null, makeAnswerFacade(set, elLine), { checkpoint: () => set.checkpoint(),
                hidden: hiddenMlMembers((n) => n in run.byName),
                // Each line as it prints, stamped here (the executor) like an approved exec's. A refused try's lines
                // are discarded by the loop, which owns the stream.
                onLog: opts.onStream ? (line) => opts.onStream!(line + "\n", Date.now()) : undefined, signal: stop.signal }));
            const { result, elements, render } = formatReadonlyExec(ro.value, ro.logs, undefined, ro.dropped, (args as { maxChars?: unknown }).maxChars);
            const { in: renderIn, out: renderOut } = descriptorFor(tool, { result, elements, render }, args);
            const urls = [...new Set(ro.reused)];   // cached ml.fetch URLs this survey reused → the "reused a grant" note
            return { result, elementCount: elements ? elements.length : undefined, renderIn, renderOut, readonly: true, reused: urls.length ? urls.map(u => ({ kind: "fetch-url" as const, detail: u })) : undefined, ...(log?.ops.length ? { answerOps: log.ops } : {}) };
        } catch (e) {
            // Same split as the page path, through the same predicate: the dialect refusing escalates, the
            // script throwing is reported. `readonly: true` is what says "this was answered without a gate".
            if (readonlyRefused(e)) return { result: "", readonly: false };
            const { at, where } = surveyWhere(e);
            const msg = `Error: ${errText(e)}${where}`;
            const { in: renderIn } = descriptorFor(tool, { result: msg }, args);
            return { result: msg, renderIn, renderOut: { type: "exec-out" as const, error: `${errText(e)}${where}`, ...(at ? { errorLine: at } : {}) }, readonly: true };
        } finally {
            if (surveyStops.get(runId) === stop) surveyStops.delete(runId);
        }
    }
    // A tool (look/locate, or click/type/wait with verify) may make its own delegated vision sub-calls —
    // meter their spend as a delta so the background loop can tally it (the page meter it can't read).
    return withSubUsage(async () => {
        // The BACKGROUND-hosted path: the loop (and therefore the pointer store) lives in the service worker
        // while this tool runs in the page, so `ml.dereference` inside an approved exec has to ring back. Same
        // reverse channel the live-output stream uses, keyed by runId. Binding it here (rather than exposing a
        // page-reachable store) keeps the primitive scoped to a tool call of THIS run, exactly as on the page
        // path — a page's own console still has no active run and gets nothing.
        const ctx = toolContext(run.byName, run.model ?? null, null, run.driverSees ?? false, run.visionModel ?? null);
        // The worker takes this run's verifies (it said so in the call): a verify here is a request, never a picture.
        if (opts.verifyInWorker) verifyInWorker(ctx);
        // Only the reads the approved script names, which the worker resolved and sent with the call (named-reads.ts):
        // the page shares this world, and could otherwise read anything the run holds while the call is in flight.
        const answer = preResolvedDeref(opts.reads ?? []);
        ctx.deref = async (ref, pipe) => {
            const read = await answer(ref, pipe);
            const key = read.meta?.table ? read.meta.value : undefined;
            const table = read.meta?.table;
            return key && table ? { ...read, readColumns: (names: string[], plan?: StoredReadPlan) => columnsViaBackground(runId, key, names, { ...(table.delimiter ? { delimiter: table.delimiter } : {}), ...(table.headerless ? { headerless: true } : {}) }, plan) } : read;
        };
        const log = opts.answerShape ? new AnswerLog(opts.answerShape) : undefined;
        if (log) ctx.answer = log;
        const env = await executeTool(tool, args, ctx, opts.onStream);
        if (log?.ops.length) return { ...envelopeFrom(tool, args, env), answerOps: log.ops };
        // An answer-capable tool's result node(s) go into the run's answer SET (page-side); the live nodes stay
        // here (they can't cross the bus), only the COUNT crosses. The built-in `answer` tool curates the set
        // itself (`answerManaged`); a CUSTOM answer tool just returns nodes → accumulate them here. The caller
        // assembles AgentResult.elements/answer from that set (see `runAnswer`).
        if (env.elements && env.elements.length && tool.capabilities && tool.capabilities.includes("answer") && !env.answerManaged)
            answerSetFor(run.byName).add({ kind: "element", nodes: env.elements, preview: `${env.elements.length} element(s)` });
        return envelopeFrom(tool, args, env);
    });
}

/**
 * The serializable envelope the background reads for one executed tool call: the result, the debug-render slots,
 * and whatever the background has to act on (a CDP click, an inline image, the executor's own timings). The render
 * slots are computed HERE, where the tool's render() method and any live nodes are, so a background-hosted run
 * shows the same In/Out the page loop would. Also used by the service worker for a tool it runs itself (a remote
 * tool of a run it built, sw-local-tools.ts), which is why it takes the executed envelope rather than running it.
 * @param tool the tool that ran
 * @param args the arguments it ran with
 * @param env what `executeTool` returned
 * @returns the envelope that crosses to the background
 */
export function envelopeFrom(tool: MlTool, args: Record<string, unknown>, env: Awaited<ReturnType<typeof executeTool>>): PageToolEnvelope {
    const { in: renderIn, out: renderOut } = descriptorFor(tool, env, args);
    return {
        result: env.result,
        elementCount: env.elements ? env.elements.length : undefined,
        answerMedia: env.answerMedia,   // serialized answer-element visuals (data URLs) → cross to the background → HUD card
        image: env.image, imageLabel: env.imageLabel, images: env.images,
        renderIn, renderOut,
        feedback: env.feedback,   // what locate fed into the model's context → surfaced in the debug render + export
        cdpClick: env.cdpClick,   // reserved-surface click → the BACKGROUND does the CDP click (trusted)
        cdpExec: env.cdpExec,     // strict-page exec → the BACKGROUND re-runs the source via CDP eval (CSP-exempt)
        cdpShadowClick: env.cdpShadowClick,   // sealed-shadow `>>>` click → the BACKGROUND CDP-resolves + clicks it
        ...(env.cdpShadowResolve ? { cdpShadowResolve: env.cdpShadowResolve } : {}),   // sealed-shadow discovery → the WORKER resolves it
        cdpType: env.cdpType,   // trusted-keyboard type (canvas / remote desktop / sealed field) → BACKGROUND types via CDP
        // THE EXECUTOR'S OWN CLOCK — a sandbox's cold start and script time, a remote tool's evaluate and
        // queue. It was dropped here, so on the background path (which is EVERY run with a debug surface
        // open) the timeline had only our wall clock: a first python_exec read as a slow script rather
        // than as a runtime being downloaded, and a remote tool's net/queue split never drew at all.
        remoteMs: env.remoteMs,
        // What a click/type/wait asks the worker to picture, in a run whose verifies the worker takes.
        ...(env.verifyRequest ? { verifyRequest: env.verifyRequest } : {}),
        ...(env.textValue ? { textValue: env.textValue, ...(typeof env.textChars === "number" ? { textChars: env.textChars } : {}) } : {}),
        ...(env.redactions?.length ? { redactions: env.redactions } : {}),
        ...(typeof env.cite === "string" && env.cite ? { cite: env.cite } : {}),
    };
}

/** Install the window-message bridge (once, at injection): content.ts relays the background's
 *  RUN_TOOL_IN_PAGE here as a PAGE_TOOL_RUN window message; we run the tool and post the serializable
 *  PAGE_TOOL_RESULT back, correlated by the content-minted callId. */
export function installToolDelegation(): void {
    onIsolated(async (event: ChannelMessage) => {
        if (!event.data || event.data.type !== "PAGE_TOOL_RUN") return;
        const { callId, runId, name, args, reads, renderOnly, readonlyTry, precheck, verifyAt, verifyViewport, verifyText, verifyPipe, verifyElement, verifyFocus, verifyInWorker: inWorker, stream, finish, answerShape, answerSelect, geometry, pageRead, crossOriginWord } = event.data as { crossOriginWord?: boolean; verifyInWorker?: boolean; answerShape?: AnswerShapeItem[]; answerSelect?: AnswerArgs; geometry?: GeometryRequest; pageRead?: PageReadRequest; callId: string; runId: string; name: string; args: Record<string, unknown>; reads?: PreRead[]; renderOnly?: boolean; readonlyTry?: boolean; precheck?: boolean; verifyAt?: { x: number; y: number }; verifyViewport?: boolean; verifyText?: "strip" | "all"; verifyPipe?: string; verifyElement?: string; verifyFocus?: boolean; stream?: boolean; finish?: boolean };
        // The END of a turn of a run the WORKER holds (sw-run-host.ts): it ends the run's registration here, as the page
        // path's caller does. Nothing of the run comes with it (the worker keeps the run's answer), and nothing goes back.
        if (finish) {
            endRun(runId);
            toIsolated({ type: "PAGE_TOOL_RESULT", callId, envelope: { result: "" } });
            return;
        }
        // LIVE tool output: when the background asked for streaming, hand the tool a ctx.stream that posts back up the
        // delegation chain (→ content → background → the loop's fan). Keyed by runId, which is all the background needs
        // (one delegated call is in flight per run). Through a SENDER: one post per beat, never more than the panel
        // keeps, so a runaway print is not gigabytes of messages (stream-sender.ts).
        const sender = stream ? makeStreamSender((chunk, ts, skipped) => {
            try { toIsolated({ type: "PAGE_TOOL_STREAM", runId, chunk, ts, ...(skipped ? { skipped } : {}) }); } catch { /* non-cloneable → drop */ }
        }) : null;
        const onStream = sender ? (chunk: string, ts?: number) => sender.push(chunk, ts) : undefined;
        const envelope = await runDelegatedTool(runId, name, args || {}, { reads: Array.isArray(reads) ? reads : [], renderOnly: !!renderOnly, readonlyTry: !!readonlyTry, precheck: !!precheck, verifyAt, verifyViewport: !!verifyViewport, verifyText, verifyPipe, verifyElement, verifyFocus, verifyInWorker: inWorker === true, ...(Array.isArray(answerShape) ? { answerShape } : {}), ...(answerSelect && typeof answerSelect === "object" ? { answerSelect } : {}), ...(geometry && typeof geometry === "object" ? { geometry } : {}), ...(pageRead && typeof pageRead === "object" ? { pageRead } : {}), ...(crossOriginWord === true ? { crossOriginWord: true } : {}), onStream });
        sender?.flush();   // the last lines go out BEFORE the result, which supersedes the live view
        toIsolated({ type: "PAGE_TOOL_RESULT", callId, envelope });
    });
    // STOP of a survey in flight (content.ts relays the worker's CANCEL_TOOL_IN_PAGE): only the named run's.
    onIsolated((event: ChannelMessage) => {
        if (!event.data || event.data.type !== "PAGE_TOOL_CANCEL") return;
        const { runId } = event.data as { runId?: unknown };
        if (typeof runId === "string") stopSurvey(runId);
    });
    // THE STATE INSPECTOR'S READ of this page's realm (sw-run-state.ts): content.ts relays RUN_STATE_IN_PAGE as
    // PAGE_STATE_READ, and the members this bundle declares answer for the run. Only the page's own: the worker reads
    // its own registry, and a module both bundles load (util.ts) declares in each.
    onIsolated(async (event: ChannelMessage) => {
        if (!event.data || event.data.type !== "PAGE_STATE_READ") return;
        const { callId, runId } = event.data as { callId?: string; runId?: string };
        if (typeof callId !== "string" || typeof runId !== "string") return;
        const entries = await readState({ runId }, "human", "page");
        try { toIsolated({ type: "PAGE_STATE_RESULT", callId, members: readableMembers("page"), entries }); }
        catch { toIsolated({ type: "PAGE_STATE_RESULT", callId, members: readableMembers("page"), entries: [] }); }
    });
}
