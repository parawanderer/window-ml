// Execute ONE agent tool call → a result envelope. This is the single place a tool's `run()` is
// invoked, with the same arg-validation + error/envelope handling: the page-side agent loop calls it
// today, and design A's RUN_TOOL_IN_PAGE handler (the background delegating page-context execution to
// the page) will call the SAME function — so the two paths can't drift. Page-side (a tool's run()
// touches the DOM and may return real Nodes); the delegation layer reduces `elements` to a count.
import type { MlTool, ToolResult, ToolContext, DocsMemory } from "../contract/contract-agent";
import type { RenderDescriptor, ToolFeedback } from "../contract/contract-render";
import type { DerefRead } from "../pointers/token-pipe";
import { AnswerSet } from "../pointers/answer-set";
import { validateArgs } from "./validate";
import { CALL_TITLE, CITABLE_TOOLS, takeCallTitle } from "./tool-params";
import { errText } from "../dom/dom";
import { hiddenMlMembers } from "../ml/ml-member-tools";

// `agent_api_docs`'s within-burst dedup memory is per RUN, but `toolContext` is rebuilt on every
// background-delegated call (run-delegation.ts) — so it can't be created here per call. Keyed off the run's
// `byName` map (the one object both loop paths hold stable for the whole run) it's created once and reused.
const docsMemories = new WeakMap<object, DocsMemory>();

// Same idea for the run's curated answer set: one instance per run, keyed by the toolset, so the `answer`
// tool and `ml.answer` mutate the SAME set whether the tool runs inline (page loop) or delegated (background).
const answerSets = new WeakMap<object, AnswerSet>();
/** The run's answer set for this toolset (created once per run). Exposed so the loop can read it at assembly. */
export function answerSetFor(byName: object): AnswerSet {
    let a = answerSets.get(byName);
    if (!a) { a = new AnswerSet(); answerSets.set(byName, a); }
    return a;
}

// The answer set of the tool currently executing — so `window.ml.answer` (called from an APPROVED exec, or
// the console) resolves to THIS run's set, and THROWS outside any tool run. The read-only exec path threads the
// facade directly (evalReadonly), so this covers the non-readonly paths. Save/restore, so a nested run restores.
let activeAnswer: AnswerSet | null = null;
/** The answer set of the tool currently running, or null (→ `ml.answer` throws outside a run). */
export function currentAnswer(): AnswerSet | null { return activeAnswer; }

// Same treatment for POINTER reads. `ml.dereference` resolves `@tool:<id>` against the run that is currently
// executing a tool — so an APPROVED exec can read a previous output as DATA rather than re-reading it as text,
// while a page calling `window.ml.dereference` from its own console gets nothing: there is no active run, so
// there is no store to read. The binding, not a permission check, is what scopes it.
let activeDeref: ((ref: string, pipe?: string | string[]) => Promise<DerefRead>) | null = null;
/** The pointer resolver for the tool currently running, or null (→ `ml.dereference` throws outside a run). */
export function currentDeref(): ((ref: string, pipe?: string | string[]) => Promise<DerefRead>) | null { return activeDeref; }
/** Run `fn` with the run's pointer resolver bound — for the read-only exec attempt, which runs BEFORE any tool call
 *  and so outside `executeTool`'s binding. Without it every pointer read in an auto-approved survey threw and went
 *  to the approval gate. Save/restore, like the other bindings. */
export async function withRunDeref<T>(deref: ((ref: string, pipe?: string | string[]) => Promise<DerefRead>) | null | undefined, fn: () => Promise<T>): Promise<T> {
    const prev = activeDeref;
    activeDeref = deref ?? prev;
    try { return await fn(); } finally { activeDeref = prev; }
}

// And the same for the run's TOOLSET, so advice can be conditional on what the run can actually do. The
// table facade's error says "use python_exec for real pandas" — which is worse than silence when the run was
// never given python_exec, so it asks here rather than being handed a flag at construction (the same table
// can be reached from a run that has it and one that does not).
let activeHasTool: ((name: string) => boolean) | null = null;
/** Whether the RUNNING tool call's run has `name` in its toolset. False outside a run — where there is no
 *  toolset, so no tool can be recommended. */
export function currentHasTool(name: string): boolean { return activeHasTool ? activeHasTool(name) : false; }
/** Why the RUNNING tool call's run does not have `ml.<member>` (its tool is not in the toolset, ml-member-tools.ts), or
 *  null when it does. Null outside a run too: the page's own console keeps the member, and its own error says why. */
export function currentHiddenMember(member: string): string | null {
    return activeHasTool ? hiddenMlMembers(activeHasTool).get(member) ?? null : null;
}

// And the same for the RUN'S SESSION, so a model call a tool makes (a vision read, grounding, an OCR pass, a
// reader distilling a fetch) is labelled as part of the run that caused it: `use: "agent"`, the run's session (see
// RequestHint). The loop waits on those answers, so they are agent traffic, not side tasks.
let activeSession: string | null = null;
/** The hint session of the run whose tool is executing, or null outside any run. Read by `ml.chat`/`ml.step`. */
export function currentRunSession(): string | null { return activeSession; }
/** Run `fn` with the run's session bound — for a path that makes model calls without going through
 *  `executeTool` (a post-navigation verify). Save/restore, like the other bindings. */
export async function withRunSession<T>(session: string | null | undefined, fn: () => Promise<T>): Promise<T> {
    const prev = activeSession;
    activeSession = session ?? prev;
    try { return await fn(); } finally { activeSession = prev; }
}

// And the same for `ml.dynamicTools`, which is where the whitelist LIVES rather than being checked.
//
// There is no caller identity to test: an approved `exec` runs in the page's main world, the same realm as
// the console, so nothing distinguishes "the model wrote this line" from "the human typed it". Narrowing
// the object for the duration of the call is therefore the only mechanism available — and it is a better
// one than a check, because a tool the run may not use is not merely refused, it is not THERE.
//
// Null means unrestricted, which is the console: a human may reach any tool their key can, gated by the
// same approval every privileged call goes through.
let activeServerAllow: readonly string[] | null = null;
/** Bundle ids the RUNNING tool call may reach, or null outside a run (→ the console's unrestricted view). */
export function currentServerAllow(): readonly string[] | null { return activeServerAllow; }

// How many NON-docs tool calls may fall between two `agent_api_docs` calls before the dig counts as "over" and
// the shown-set is purged. 1 = tolerate a single quick detour (an `exec` check) mid-dig without re-printing;
// a second intervening step means the model has moved on, so a later re-pull re-reads the definitions fresh.
const DOCS_STREAK_LENIENCY = 1;

/**
 * Drive `agent_api_docs`'s burst-scoped dedup: a NON-docs tool call is a step away from the dig, so count it, and once
 * the model has moved on (past the leniency) purge what it was shown so a later re-pull re-reads definitions fresh.
 * The docs tool itself resets `sinceDocs` when it runs (it's the streak). Called for every call `executeTool` makes,
 * and by the worker for a worker-built run's calls that go to the page, where its docs tool's memory is not.
 * @param mem the run's docs memory
 * @param name the tool being called
 */
export function countDocsStreak(mem: NonNullable<ToolContext["docsMemory"]>, name: string): void {
    if (name !== "agent_api_docs" && ++mem.sinceDocs > DOCS_STREAK_LENIENCY) mem.shown.clear();
}

/** Build the runtime ToolContext from the run's toolset (+ model/caps). One helper so the page loop and the
 *  background-delegation path produce an identical `ctx`. `byName` is the same map both paths already hold —
 *  which is also what keys the per-run docs-dedup memory, so it survives `toolContext` being rebuilt per call. */
export function toolContext(byName: Record<string, MlTool>, model: string | null = null, capabilities: string[] | null = null, driverSees = false, visionModel: string | null = null): ToolContext {
    let docsMemory = docsMemories.get(byName);
    if (!docsMemory) { docsMemory = { shown: new Set(), sinceDocs: 0 }; docsMemories.set(byName, docsMemory); }
    // The server-tool whitelist is DERIVED from the toolset, never passed alongside it. A run exposed a
    // bundle by being given tools that dispatch to it, so the tools ARE the list — and a second list would
    // be a thing that can disagree with the first, silently, in the direction of allowing more.
    const serverAllow = [...new Set(Object.values(byName).map((t) => t.remote?.toolId).filter((x): x is string => !!x))];
    return { tools: Object.keys(byName), hasTool: (n) => n in byName, model, capabilities, driverSees, visionModel, docsMemory, serverAllow, answer: answerSetFor(byName) };
}

export interface ToolEnvelope {
    result: string;
    elements?: Node[];
    /** answer's serialized element visuals → the HUD completion card (never the model / debug sidebar) */
    answerMedia?: import("../contract").AnswerMedia[];
    image?: string;
    imageLabel?: string;
    /** multiple inline-vision images from one call (look's overlay + no-overlay) → pushed as separate turns */
    images?: { image: string; label?: string }[];
    render?: RenderDescriptor;
    renderIn?: RenderDescriptor;
    /** reserved-surface (cross-origin iframe / sealed shadow) click signal → the executor does a CDP click */
    cdpClick?: { x: number; y: number; hint?: string; verify?: boolean };
    /** strict-page exec: main-world eval was CSP/TT-blocked → the executor re-runs the source via CDP */
    cdpExec?: { source: string };
    /** sealed-shadow (`>>>` into a closed/declarative root) click → the executor CDP-resolves + clicks it */
    cdpShadowClick?: { selector: string; index?: number; verify?: boolean };
    /** sealed-shadow discovery for a run the worker drives → the worker CDP-resolves it (ToolResult `cdpShadowResolve`) */
    cdpShadowResolve?: { selector: string };
    /** trusted-keyboard type (canvas / WebGL / remote-desktop / sealed field) → the executor types via CDP */
    cdpType?: { text: string; submit?: boolean; append?: boolean; x?: number; y?: number; selector?: string; index?: number; verify?: boolean; verifyElement?: string; verifyFocus?: boolean };
    /** what the tool fed into the model's context (locate's snap-inject) → surfaced in the debug render + export */
    feedback?: ToolFeedback;
    /** A remote executor's own timing — see ToolResult.remoteMs. Rides to the timeline, not to the model. */
    remoteMs?: import("../contract").RemoteTiming;
    /** the built-in `answer` tool already added these to the run's answer set — the loop must not re-add them */
    answerManaged?: boolean;
    /** what to picture for a verify the worker takes (see ToolResult.verifyRequest) */
    verifyRequest?: import("../contract").VerifyRequest;
    /** the stored whole of a clipped text result (see ToolResult.textValue) */
    textValue?: string;
    /** the stored whole's length in characters (see ToolResult.textChars) */
    textChars?: number;
    /** where a scrub inside the tool cut (see ToolResult.redactions) */
    redactions?: import("../secret-registry").RedactionCut[];
    /** mint and name this step's pointer (see ToolResult.cite) */
    cite?: string;
}

export async function executeTool(tool: MlTool, args: Record<string, unknown>, ctx?: ToolContext, onStream?: (text: string, ts?: number) => void): Promise<ToolEnvelope> {
    // Check the model's args against the tool's schema (the same validateArgs that feeds the debug ⚠
    // strip) and surface it to the MODEL, not just the sidebar. A MISSING REQUIRED arg means the tool
    // can't run usefully (e.g. click with no `selector` → a baffling "No element matches undefined"),
    // so short-circuit with the schema error. Softer issues (unknown/extra prop, bad enum, type
    // mismatch) don't block — the tool runs and we PREPEND the note, so a lenient validator never
    // rejects a legitimate call.
    // The RUN offers two parameters the tool's own schema may not carry: `title` on every tool, and `token` on the
    // citable ones when tool tokens are on (run-assembly.ts). A tool that runs in the PAGE validates against its
    // own copy, so without this the model was told "unknown property" for a parameter it was given (GPT-6 Luna,
    // 2026-10-09). Neither reaches the tool: the title is taken below, the token by the loop.
    // A `_`-prefixed argument (`_images`, `_imageLabel`, `_image`) is the HOST's, injected after the model spoke: the
    // loop strips any `_` key the model writes (agent-loop.ts), so one that reaches here is never the model's and
    // must not be reported to it as unknown. It is dropped from what is VALIDATED only; the tool still receives it.
    const { [CALL_TITLE]: _title, ...checked } = args;
    if (CITABLE_TOOLS.has(tool.name)) delete checked.token;
    for (const k of Object.keys(checked)) if (k.startsWith("_")) delete checked[k];
    const issues = validateArgs(tool.parameters, checked);
    if (issues.some(s => s.startsWith("missing required"))) {
        // "Error:" so the sidebar's toolFailed marks the step failed (red dot), not green — it never ran.
        return { result: `Error: invalid arguments for "${tool.name}" — ${issues.join("; ")}. Call it again with the correct argument name(s).` };
    }
    // Soft issues APPEND (not prepend), so a real "Error:"/"Denied" prefix stays at position 0.
    const note = issues.length ? `\n\n⚠ Argument schema issue(s): ${issues.join("; ")}` : "";
    // Bind `window.ml.answer` to THIS run's set for the duration of the tool call (an approved exec that calls
    // ml.answer resolves it; outside a run it throws). Save/restore for nested runs.
    const prevAnswer = activeAnswer, prevDeref = activeDeref, prevAllow = activeServerAllow, prevSession = activeSession, prevHasTool = activeHasTool;
    if (ctx?.answer) activeAnswer = ctx.answer;
    if (ctx?.deref) activeDeref = ctx.deref;
    if (ctx?.hasTool) activeHasTool = ctx.hasTool;
    if (ctx?.session) activeSession = ctx.session;
    // Set even when ABSENT, unlike the two above: a run that exposed no server tools must narrow the
    // namespace to nothing, and leaving the previous value would hand it whatever the last run allowed.
    activeServerAllow = ctx?.serverAllow ?? [];   // absent → nothing, see the note on the binding
    if (ctx?.docsMemory) countDocsStreak(ctx.docsMemory, tool.name);
    try {
        // Per-call live-output channel: when the loop supplied `onStream` (opt-in streaming), hand the tool a
        // ctx carrying `stream` so `run` can push partial output. A shallow copy per call (never mutate the
        // shared run ctx). A tool that doesn't support streaming just ignores `ctx.stream`.
        const runCtx = onStream && ctx ? { ...ctx, stream: onStream } : ctx;
        // The call's TITLE is ours, not the tool's: a tool handed an argument its own code never declared is one
        // `Object.keys` away from behaving differently, and several of the DOM tools iterate their args. It is
        // taken here, at the single dispatch both loops come through, and nowhere earlier — the step event keeps
        // the model's arguments whole, which is the log's standing promise.
        const raw = await tool.run(takeCallTitle(args).args, runCtx);
        // A tool may return a plain string, or { content, elements, image?, render?, renderIn? } to
        // also hand back real DOM nodes / a screenshot (routed to onStep/the transcript, never the model).
        if (raw && typeof raw === "object" && typeof (raw as ToolResult).content === "string") {
            const r = raw as ToolResult;
            return { result: r.content + note, elements: r.elements, answerMedia: r.answerMedia, answerManaged: r.answerManaged, image: r.image, imageLabel: r.imageLabel, images: r.images, render: r.render, renderIn: r.renderIn, cdpClick: r.cdpClick, cdpExec: r.cdpExec, cdpShadowClick: r.cdpShadowClick, ...(r.cdpShadowResolve ? { cdpShadowResolve: r.cdpShadowResolve } : {}), cdpType: r.cdpType, feedback: r.feedback, remoteMs: r.remoteMs, ...(r.verifyRequest ? { verifyRequest: r.verifyRequest } : {}), ...(r.textValue ? { textValue: r.textValue, ...(typeof r.textChars === "number" ? { textChars: r.textChars } : {}) } : {}), ...(r.redactions?.length ? { redactions: r.redactions } : {}), ...(typeof r.cite === "string" && r.cite ? { cite: r.cite } : {}) };
        }
        return { result: String(raw) + note };
    } catch (e) { return { result: `Error: ${errText(e)}` + note }; }
    finally { activeAnswer = prevAnswer; activeDeref = prevDeref; activeServerAllow = prevAllow; activeSession = prevSession; activeHasTool = prevHasTool; }
}
