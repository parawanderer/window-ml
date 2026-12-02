// World-agnostic ml.agent orchestrator — the loop plus the SECURITY-CRITICAL gate ordering, with
// every world-specific capability (model call, tool execution, approval UI, message building)
// injected as a dependency. This is the reusable heart of design A: the SAME loop runs whether the
// deps execute tools in the page's main world (today) or the background DELEGATES them to the page
// (safe mode). The invariant it exists to guarantee:
//
//   a requiresApproval tool's run() is invoked ONLY after the approval gate (or a pure, trusted-world
//   auto-approve decision) grants it — and that decision never depends on anything the *executor*
//   controls. So moving the executor into hostile territory (the page) can't self-approve: the
//   deny/approve happens here, before `runTool` is ever called.
//
// No chrome, no DOM → builds standalone (dist/agent-loop.js) and is unit-tested against a mocked
// model / executor / gate in tests/agent-loop.test.js.

import type { ToolCall, TokenUsage, RunStats } from "../contract/contract-chat";
import type { AgentResult, AgentTranscriptEntry, ApprovalDecision } from "../contract/contract-agent";
import type { RenderDescriptor, ToolFeedback, TokenRender } from "../contract/contract-render";
import type { SubcallUsage } from "../contract/contract-debug";
import type { PromptOrigin } from "../contract/contract-run";
import { promptSurfaceNote } from "./prompt-surface";
import { clientOf } from "./current-client";
import { tableOf } from "../table/table-data";
import { runStats, fmtTokPerSec, UI_OUT_CAP } from "../contract/contract-chat";
import { clipOut } from "../dom/dom";
import { formatBytes } from "../resource/resource-model";
import { type Capacity } from "../resource/resource-capacity";
import { UNATTENDED_REFUSAL } from "./prompts";
import { toolToken } from "../util";
import { gapNote, panelHead, tailStart } from "./output-clip";
import { resolveOutputCap } from "../contract/contract-pointers";
import { recordAppended, snapshotCurrent, type CurrentSnapshot, type RecordedMeta } from "./current-context";
import type { RunLogEvent } from "../log/run-log";
import { TokenStore, derefPipe, describeToken, extraBeyondModel, memoryFault, cleanLabel, nameOf, shortType, isAliasRef, parseLabel, DEREF_TOOL, type TokenKind, type TokenValue, type DerefRead } from "../pointers/token-pipe";
import { pageSpans, runPipe, type PipeLimits } from "../pointers/text-pipe";
import { fileKindSaid, fileRef, fileSections, firstRead, isTextFile, LOOK_DOC_PAGES_MAX, quoteName } from "../pointers/file-pointer";
import { FILE_PREFIX } from "../pointers/token-prefixes";
import type { PdfDoc } from "../pdf/pdf-read";
import { CITABLE_TOOLS } from "../tools/tool-params";
import { WORKER_BUILTINS } from "../tools/tool-registry";
import { tableLiterals } from "../python/table-literals";
import type { RedactionCut } from "../secret-registry";

export type Approval = "readonly" | "sandbox" | "same-origin" | "consented" | "self-source" | "user" | "denied" | "skipped" | "cancelled";
/** What the loop knows about a tool besides running it: its name, whether it asks first, and where it runs. */
export interface ToolMeta { name: string; requiresApproval?: boolean; capabilities?: string[]; remote?: import("../contract").RemoteToolTarget; }
// The tool's serializable result. `renderIn`/`renderOut` are the debug-render slots computed by the
// executor's world (page-side for the delegated path) so the emitter can show a rendered In/Out.
// `image` is a screenshot a vision tool (native `look`) captured — INLINE VISION: it's injected into
// the model's next turn as a user image (via pushToolImages) so the model reasons over the real pixels.
export interface ToolRunResult { result: string; elements?: unknown[]; renderIn?: RenderDescriptor; renderOut?: RenderDescriptor; image?: string; imageLabel?: string; images?: { image: string; label?: string }[]; feedback?: ToolFeedback; reused?: import("../contract").ReusedGrant[]; remoteMs?: import("../contract").RemoteTiming;
    /** The `ml.sh` calls the step made (the worker sets it; ShCallSpan). */
    shCalls?: import("../contract").ShCallSpan[];
    /** The value-store key of the whole text `result` was clipped from; the host sets it only for a tool the worker ran
     *  itself (ToolResult.textValue). */
    textValue?: string;
    /** the stored whole's length in characters (ToolResult.textChars) */
    textChars?: number;
    /** Where a scrub inside the tool cut, offsets in `result` (ToolResult.redactions); the host sets it on the same terms
     *  as `textValue`. */
    redactions?: RedactionCut[];
    /** Mint and name this step's pointer (ToolResult.cite); the host sets it on the same terms as `textValue`, and the loop
     *  honours it only for a builtin the worker runs. */
    cite?: string;
    /** How many registered values the scrub took out of what crossed into the step's script, per name (the worker sets
     *  it with `shCalls`). No position: the script decided what of it reached `result`. */
    strippedInside?: Record<string, number>; }

/** What `autoApprove` answers: the provenance, or it with the grants it reused, or the refusal text of a policy, or null to ask. */
type AutoApproval = Approval | { approval: Approval; reused?: import("../contract").ReusedGrant[]; refused?: string } | null;

export interface AgentLoopDeps {
    // One model turn → the assistant message (content + normalized tool_calls + usage + the separate
    // reasoning/thinking channel, which the sidebar shows as a collapsible "think" section).
    // `after` is what this call waited on since the previous one (see RequestHint.after): the host puts it on the
    // request's hint, so the server can tell a person deciding from a model no longer wanted.
    callModel(messages: unknown[], opts: { tools: ToolMeta[]; step: number; after?: "human" | "tool" }): Promise<{ content?: string | null; tool_calls?: ToolCall[]; usage?: unknown; reasoning?: unknown }>;
    // Execute a tool by name — LOCAL (page-side today) or DELEGATED (background → page, safe mode).
    // Reached for a requiresApproval tool ONLY after the gate. This is the untrusted delegation point.
    // `onStream`, when provided (opt-in `stream`), is handed to the tool as `ctx.stream` so it can stream live
    // output as it runs (the loop throttles + fans it). Ignored by tools that don't support streaming.
    // `call.seq` is the loop's own seq of the step the call runs in: what a call made from inside it (an ml.sh) is
    // asked about on (sw-asks.ts).
    /** `call.person`: a person approved this call on its card (not a policy, not the external channel). */
    runTool(name: string, args: Record<string, unknown>, onStream?: (text: string, ts?: number) => void, call?: { seq: number; step: number; person?: boolean }): Promise<ToolRunResult>;
    // The approval gate (UI). Reached ONLY for a requiresApproval tool that isn't auto-approved. `seq`
    // and `step` identify the pending step so a background gate can correlate its async decision to it.
    approve(req: { tool: string; arguments: Record<string, unknown>; seq?: number; step?: number; askWhy?: import("../contract").AskWhy }): Promise<ApprovalDecision>;
    /** Why this call is going to ask: a policy that used to allow it is gone. Trusted-world text for the card and the
     *  tool result; consulted only at the gate and never part of the decision. */
    askWhy?(name: string, args: Record<string, unknown>): import("../contract").AskWhy | undefined;
    // Pure auto-approve decision, made in the TRUSTED world (python readonly / suspicious-char /
    // external-sheet). Returns the provenance to skip the gate, or null to require it. NEVER delegated —
    // a forged "it's auto-approved" is exactly the threat design A closes.
    // Returns the provenance to skip the gate, or null to require it — OR an object also naming the prior
    // grants this call REUSED (e.g. an already-approved Google Sheet), surfaced on the step for transparency.
    // `refused` is a call a policy refuses without asking: it does not run, and the model reads why.
    autoApprove?(name: string, args: Record<string, unknown>): AutoApproval | Promise<AutoApproval>;
    // Read-only try (exec only): attempt the call via the mediated read-only interpreter, which is
    // side-effect-free (it can't mutate) — so it BOTH decides "auto-approve" AND returns the result. A
    // non-null result skips the gate AND runTool (the interpreter already ran it). null → gate as normal.
    // Page-delegated on the background path; safe to delegate BECAUSE it can't do anything a mutation
    // could. Reached before autoApprove/the gate for a requiresApproval tool. `live` (opt-in streaming) takes the
    // survey's console lines as they print; on null the loop discards whatever it streamed.
    /** `call` is the step the call is made in (its offset-free seq and step), for a host that binds something to it. */
    tryReadonly?(name: string, args: Record<string, unknown>, live?: LiveOutput, call?: { seq: number; step: number }): Promise<ToolRunResult | null>;
    // PRE-RUN In render for the pending step (the tool's `render(input,args)` — exec's beautified JS,
    // python's code cell), so a step shows a pretty In instead of raw JSON args from the moment it starts.
    // Async because the BACKGROUND must ask the page to compute it; page-side it is a direct call. Optional —
    // a host that cannot compute one leaves the pending row on its raw args, which is the old behaviour.
    renderFor?(name: string, args: Record<string, unknown>): Promise<RenderDescriptor | undefined>;
    // Doomed-action precheck (click/type): a side-effect-free target resolution → an ERROR STRING if the
    // action can only fail (no element / stale @pt / bad selector), else null/"" to proceed to the gate.
    // The loop uses it to SKIP the approval prompt for an action that would just fail. Page-delegated on
    // the background path (the DOM is page-side); safe BECAUSE the precheck can't mutate.
    precheck?(name: string, args: Record<string, unknown>): Promise<string | null>;
    /** A call this host cannot run at all, answered with the returned text before anything decides or asks: a page
     *  tool of a run with NO tab (sw/no-tab.ts). Null to go on as usual. */
    unrunnable?(name: string, args: Record<string, unknown>): string | null;
    // Build the initial neutral message array (system + user(task)) — world-specific (page context).
    buildMessages(task: string): unknown[];
    // Append the assistant tool-call message / a tool-result message to the running history.
    pushAssistant(messages: unknown[], msg: { content?: string | null; tool_calls?: ToolCall[]; reasoning?: unknown }): void;
    pushToolResult(messages: unknown[], call: ToolCall, result: string): void;
    // Inline vision: after a step, inject any screenshots the step's tools captured as a user turn, so
    // the NEXT model call sees the pixels (a tool RESULT can't carry an image; a user turn can). Omit
    // → no inline vision (a text-only driver). World-specific (the neutral message shape).
    pushToolImages?(messages: unknown[], images: { image: string; label: string }[]): void;
    // Debug/telemetry hook (agent-step events: pending START then the DONE, sharing `seq`).
    // `elements` carries the tool's real result nodes on a DONE (page-side only — nodes can't cross the
    // bus, so the background path leaves it undefined and assembles answer nodes separately). The page's
    // emit uses them for onStep + the debug event's element COUNT.
    /** A model call is UNDERWAY (and, on a streamed run, what it is emitting right now). Fired the instant
     *  the request goes out, so a surface can draw the call while it happens rather than back-dating a
     *  finished block over memory it already drew. Optional: a host that has no live surface omits it. */
    emitTurn?(ev: { step: number; phases?: import("../contract").GenPhase[] }): void;
    emit?(ev: { step: number; seq?: number; pending?: boolean; thought?: string; reasoning?: unknown; tool?: string; arguments?: Record<string, unknown>; result?: string; modelResult?: string; token?: string; approval?: Approval; renderIn?: RenderDescriptor; renderOut?: RenderDescriptor; feedback?: ToolFeedback; usage?: unknown; elements?: unknown[]; reused?: import("../contract").ReusedGrant[]; streamOutput?: string; streamMarks?: [number, number][]; remoteMs?: import("../contract").RemoteTiming; shCalls?: import("../contract").ShCallSpan[]; redactions?: RedactionCut[]; strippedInside?: Record<string, number>; cell?: import("./cell-facts").CellFacts }): void;
    // Mid-run STEERING (a.say()): drained at each step boundary (before the model call) — returns any user
    // messages queued since the last step, injected via pushUser so the model sees them on its next turn.
    // Omit → no steering. The queue lives in the caller's world (page handle / SW inbox).
    drainInbox?(): (string | { text: string; origin?: PromptOrigin; images?: string[]; task?: string; value?: string; chars?: number })[];
    pushUser?(messages: unknown[], text: string, images?: string[]): void;
    // Self-introspection (ml.chatMetaTool): resolve the run's model facts for the metadata summary.
    // World-specific (page: ml.capabilities/ml.ps/config; background: the SW's caches). The token/message
    // counts come from the loop itself (accurate on BOTH paths), so only the MODEL facts need a dep.
    chatMeta?(): Promise<ChatMeta | null>;
    // This turn's DELEGATED-sub-call token tally (look/locate/verify's own vision calls) — spend the loop
    // never sees directly, metered where those events are suppressed (bus.ts). Omit → no delegated calls.
    subcallTokens?(): SubcallUsage;
    /** A tool's dispatch THREW (`phase`: where), and the loop turned it into an error result (or, for a step that only
     *  decides whether to ask, into asking). Told so the host can record it (the worker's execution log); never asked
     *  for a decision. Not called for a throw while the run is cancelled, which still ends the run. */
    toolThrew?(name: string, phase: ToolThrowPhase, error: unknown): void;
    /** A step's result as the model will read it, applied once to whatever the step produced (a tool's answer, a
     *  read-only try, a precheck, a thrown dispatch, a denial) before the transcript, the log, pointers or the model see
     *  it: the worker's one crossing into model context (sw-scrub.ts). Omitted → the result unchanged. With `redactions`,
     *  where the scrub cut in the returned text, which the step carries for the views' pills; `inner` is where a scrub
     *  inside the tool already cut, offsets in `result` (ToolRunResult.redactions). */
    forModel?(name: string, result: string, inner?: RedactionCut[]): Promise<string | { text: string; redactions?: RedactionCut[] }>;
    /** The same crossing for text that cannot wait for it: a live output's view (`live`: a tail that begins a secret
     *  is held back), and the lines the loop appends after `forModel` (the `@tool:` line, the cut line, the budget
     *  line). Synchronous: it runs on every delta. Omitted → the text unchanged. */
    scrubText?(text: string, live: boolean): string;
    /** The same crossing for what the run stores or shows beside the result: the tool's Out render (the sidebar and
     *  both exports draw it) and so a pointer's fuller capture, which a later `@tool:` read hands a script or the
     *  model. Omitted → unchanged. */
    scrubStored?<T>(value: T): Promise<T>;
    /** What an `exec` or `python_exec` cell did (docs/spec/CELL_FACTS.md), asked once the step's approval and result are
     *  final and carried on its DONE event. Recorded beside the step, never read by a decision and never shown to the
     *  model. Omitted (a loop with no recorder outside the cell's realm, the page's) → the step has none: unknown. */
    cellFacts?(name: string, seq: number, approval: Approval | undefined): Promise<import("./cell-facts").CellFacts | undefined>;
}

/** Where in a tool call's dispatch a throw happened: the read-only try, the auto-approve decision, the doomed-action
 *  precheck, the approval gate itself, or running the tool. */
export type ToolThrowPhase = "readonly" | "auto-approve" | "precheck" | "approve" | "run";

/** What the model is told when a tool call threw inside the extension instead of answering: the call ended with this
 *  error and nothing else, so it can retry or try another way. */
export function toolThrewResult(name: string, error: unknown): string {
    let msg: string;
    try { msg = error instanceof Error ? error.message || error.name : String(error); } catch { msg = "unknown error"; }
    return `Error: the "${name}" call failed inside the extension (${msg.slice(0, 300)}). It did not complete; check its arguments, then call it again or try another way.`;
}

/** A tool result whose `result` is the text the model reads. The host's answer can carry anything (a page's
 *  envelope, a read-only survey's value), and one that cannot be made a string throws HERE, inside the step that
 *  produced it, where the throw is an error result or a gate rather than the run's end. */
function withText(r: ToolRunResult): ToolRunResult {
    return typeof r?.result === "string" ? r : { ...r, result: String(r?.result) };
}

/** The machine's devices and memory for chat_metadata, in GiB like every other memory figure. One line per device
 *  (so a split box reads card by card), then the VRAM total across devices and system RAM. A unified pool (Apple
 *  silicon) shares memory with the system, so it is never summed with RAM. Absent capacity is said to be unknown,
 *  never reported as zero; `undefined` (a world that did not look) prints nothing. */
export function capacityLines(cap: Capacity | null | undefined): string[] {
    if (cap === undefined) return [];
    if (cap === null) return ["devices: not reported (the server has no /api/info — a stock Ollama or a cloud backend)"];
    const L: string[] = [];
    const used = (d: { totalBytes: number; freeBytes: number }) => Math.max(0, d.totalBytes - d.freeBytes);
    for (const d of cap.devices) {
        L.push(`device ${d.name}${d.description ? ` (${d.description})` : ""}${d.unified ? " [unified with system RAM]" : ""}: ${formatBytes(used(d))} in use of ${formatBytes(d.totalBytes)}, ${formatBytes(d.freeBytes)} free`);
    }
    if (!cap.devices.length) L.push("devices: none reported (CPU only)");
    const gpus = cap.devices.filter((d) => !d.unified);
    if (gpus.length > 1) {
        const total = gpus.reduce((n, d) => n + d.totalBytes, 0), free = gpus.reduce((n, d) => n + d.freeBytes, 0);
        L.push(`VRAM across ${gpus.length} devices: ${formatBytes(total - free)} in use of ${formatBytes(total)}, ${formatBytes(free)} free`);
    }
    if (cap.unavailable.length) L.push(`unavailable GPUs (seen, not usable): ${cap.unavailable.map((u) => u.name || u.pciId).join(", ")}`);
    if (cap.host.totalBytes > 0) L.push(`system RAM: ${formatBytes(Math.max(0, cap.host.totalBytes - cap.host.freeBytes))} in use of ${formatBytes(cap.host.totalBytes)}, ${formatBytes(cap.host.freeBytes)} free`);
    return L;
}

/** Model facts for chat_metadata, resolved per-world. `local`: true = Ollama-resident, false = cloud/remote,
 *  null = undeterminable. `contextWindow`/`vramBytes` are null when not resident or on a cloud model. */
export interface ChatMeta {
    model: string | null;
    contextWindow: number | null;
    capabilities: string[] | null;
    /** EXACT bytes resident in VRAM, rendered binary (GiB) like every other memory figure. It was decimal GB off
     *  `size_vram / 1e9`, which reads ~7% larger than the panel's figure for the same model. */
    vramBytes?: number | null;
    /** The MACHINE: every device with its total and free memory, and host RAM — parsed `/api/info`. `null` when the
     *  server does not serve that route (a stock Ollama, a cloud backend): capacity UNKNOWN, never zero. */
    capacity?: Capacity | null;
    local?: boolean | null;
    backend?: string | null;   // "OpenWebUI" / "Ollama" / "OpenAI-compatible" — how the call is routed
    // ESTIMATED fixed-overhead tokens (~chars/4, no real tokenizer): the system prompt and the tool-schema
    // list — the part of every request that ISN'T the conversation. The world provides these (it has the
    // full system prompt + tool descriptions; the loop only has ToolMeta names).
    systemTokens?: number | null;
    toolTokens?: number | null;
    /** Where the user is, when it is NOT this run's own tab (`userFocusLine`, user-focus.ts); absent when they are
     *  on it, or the setting is off. */
    userFocus?: string | null;
}

/** prompt/completion token counts from a usage object. The extension NORMALIZES usage to camelCase
 *  (TokenUsage: promptTokens/completionTokens/totalTokens — see extractUsage), so read that FIRST; fall
 *  back to the raw OpenAI (prompt_tokens) / Ollama (prompt_eval_count) names for any un-normalized source.
 *  Non-numbers → 0. (Reading only snake_case was the "generated: 0 tokens" bug — the real field is
 *  completionTokens.) */
function usageTokens(u: unknown): { prompt: number; completion: number } {
    const o = (u || {}) as Record<string, unknown>;
    const n = (x: unknown) => (typeof x === "number" && isFinite(x) ? x : 0);
    return {
        prompt: n(o.promptTokens) || n(o.prompt_tokens) || n(o.input_tokens) || n(o.prompt_eval_count),
        completion: n(o.completionTokens) || n(o.completion_tokens) || n(o.output_tokens) || n(o.eval_count),
    };
}

/** The `chat_metadata` tool's human-readable dump: the run's model facts (from the dep) + the live token /
 *  conversation stats the loop tracks. Deliberately plain text — the model relays it. */
function formatChatMeta(
    cm: ChatMeta | null,
    stats: { promptLast: number; genTotal: number; calls: number; sub?: SubcallUsage },
    rs: RunStats,
    messages: unknown[],
    tools: ToolMeta[],
    origin?: PromptOrigin | null,
): string {
    const role = (r: string) => messages.filter(m => (m as { role?: string }).role === r).length;
    const imgs = messages.filter(m => Array.isArray((m as { images?: unknown[] }).images) && (m as { images?: unknown[] }).images!.length).length;
    const L: string[] = [];
    // model + where it runs
    const where = cm?.local === true ? " (local · Ollama)" : cm?.local === false ? " (cloud / remote)" : "";
    // WHERE THE LAST INSTRUCTION WAS TYPED. First, because it frames everything under it: the same answer is
    // right or wrong depending on whether the person is looking at the page. Omitted when unknown rather than
    // guessed — an older runtime records none, and naming a surface is a claim about where someone is sitting.
    const originNote = promptSurfaceNote(origin);
    if (originNote) L.push(originNote);
    L.push(`model: ${cm?.model || "(default — unresolved)"}${where}`);
    if (cm?.backend) L.push(`routed via: ${cm.backend}`);
    if (cm?.capabilities?.length) L.push(`supports: ${cm.capabilities.join(", ")}`);
    else if (cm && cm.capabilities === null) L.push("supports: unknown (cloud / non-Ollama)");
    // context window (unknown for a cloud model)
    if (cm?.contextWindow) {
        const pct = stats.promptLast ? ` — ~${Math.round((stats.promptLast / cm.contextWindow) * 100)}% full` : "";
        L.push(`context window: ${cm.contextWindow} tokens${pct}`);
    } else if (cm?.local === false) L.push("context window: unknown (cloud model — the API doesn't report it)");
    // two DIFFERENT token notions: what's PERSISTED in the conversation vs what the model has GENERATED
    if (stats.promptLast) L.push(`context in use: ~${stats.promptLast} tokens (the whole conversation, re-sent each turn)`);
    // Fixed per-request overhead (system prompt + tool schemas) — the part of context that ISN'T the chat.
    if (cm?.systemTokens || cm?.toolTokens) {
        const sys = cm.systemTokens || 0, tl = cm.toolTokens || 0;
        const share = cm.contextWindow ? ` (~${Math.round(((sys + tl) / cm.contextWindow) * 100)}% of the window)` : "";
        L.push(`fixed overhead: ~${sys + tl} tokens${share} — system prompt ~${sys}, tool list ~${tl} (estimated)`);
    }
    L.push(`generated this run: ${stats.genTotal} tokens over ${stats.calls} model call${stats.calls === 1 ? "" : "s"} (all output incl. thinking — thinking isn't kept in context)`);
    // Cumulative SPEND (what an API bill sums) + the generation rate — the same figures the DevTools bar shows.
    L.push(`cumulative tokens: ${rs.inTokens} in + ${rs.outTokens} out = ${rs.totalTokens} billed across ${rs.calls} call${rs.calls === 1 ? "" : "s"} (input re-sent each turn, so it grows fast)`);
    const tps = fmtTokPerSec(rs);
    if (tps) L.push(`generation rate: ${tps} — ${rs.genBasis === "eval" ? "Ollama generation time (excludes network)" : rs.genBasis === "wall" ? "wall-clock per call (includes network/queue)" : "mixed (Ollama timing where available, else wall-clock)"}`);
    if (cm?.vramBytes) L.push(`VRAM resident: ${formatBytes(cm.vramBytes)}`);
    // The machine only for a LOCAL model: a cloud model runs on someone else's hardware, so this box's cards and RAM
    // say nothing about it — and printing them invites the model to reason about memory it is not using.
    if (cm?.local === true) L.push(...capacityLines(cm.capacity));
    // conversation SHAPE — "messages" was ambiguous; split turns / your messages / model replies
    L.push(`conversation so far: ${role("user")} of your messages · ${role("assistant")} model replies${imgs ? ` · ${imgs} carried images` : ""}`);
    if (cm?.userFocus) L.push(cm.userFocus);
    // Delegated sub-call tokens: `locate` is ALWAYS a delegated vision sub-call; `look` is only a sub-call
    // when the model itself can't see (delegated to a reader). A VISION model's `look` inlines the image into
    // context (counted in "context in use"), so it's NOT delegated. Gate the look-note on the model's caps.
    // When we've actually METERED some (stats.sub), report the real number — that spend is a SEPARATE context
    // (gone after each call), so it's extra cost, NOT part of the occupancy above. Else fall back to the note.
    const sub = stats.sub;
    if (sub && sub.calls) {
        L.push(`delegated vision sub-calls this session: ${sub.prompt + sub.completion} tokens over ${sub.calls} call${sub.calls === 1 ? "" : "s"} (locate/look/verify — a SEPARATE context each, not part of the occupancy above)`);
        // Per-model breakdown — which vision model handled how many + at what cost (the "slop" the user wants
        // visible). Biggest spender first; only when more than one model, else the aggregate line already says it.
        const bm = (sub.byModel || []).slice().sort((a, b) => (b.prompt + b.completion) - (a.prompt + a.completion));
        if (bm.length > 1) for (const m of bm) L.push(`  · ${m.model} — ${m.calls} call${m.calls === 1 ? "" : "s"}, ~${m.prompt + m.completion} tokens`);
    } else {
        const delegated: string[] = [];
        if (tools.some(t => t.name === "locate")) delegated.push("`locate`");
        if (tools.some(t => t.name === "look") && !cm?.capabilities?.includes("vision")) delegated.push("`look` (delegated — this model can't see natively)");
        if (delegated.length) L.push(`note: ${delegated.join(" and ")} run their own vision sub-call(s) whose tokens are NOT counted above (none yet this session).`);
    }
    return L.join("\n");
}

/** The user turn that carries a native-vision `look`/`locate` screenshot to the driver on its next call.
 *  Deliberately MINIMAL — just labels the image so the model correlates it to its request. The `look`
 *  tool description already says to describe + act; re-forcing "Describe what you see, then take the next
 *  action" on EVERY vision turn only bloated the prompt (repeated boilerplate) and made the model write a
 *  paragraph before acting (wasted completion tokens on a split-second visual check). Shared by the page
 *  loop and the background host so the two can't drift. */
export const shotTurnMessage = (labels: string, count: number): string => `[Screenshot${count > 1 ? "s" : ""}: ${labels}]`;

export interface AgentLoopOptions { tools: ToolMeta[]; maxSteps?: number | (() => number); signal?: AbortSignal | null; unattended?: boolean;
    // Tool tokens: when set (+ a runHash to seed the id), a tool RESULT that has a rich render (renderIn/
    // renderOut — an image/table/code, worth showing verbatim) gets a trailing `@tool:<id>` line, so the model
    // can cite that exact output in its final answer / answer set. Off → no token lines (plain runs unchanged).
    // `seqBase` offsets the per-turn `seq` so a MULTI-TURN run mints GLOBALLY-unique token ids: the loop restarts
    // `seq` at 0 each turn, so without the base, turn 2's step 1 and turn 1's step 1 would mint the SAME id and a
    // citation would resolve to the earlier step. The caller passes its running base (the same one it offsets the
    // stored step.seq by), so the minted id matches a session-unique step exactly.
    toolTokens?: boolean; runHash?: string; seqBase?: number;
    /** What this turn's FIRST model call waited on: `"human"` for a follow-up a person sent (a new message,
     *  Continue, Retry), absent for a fresh run. Later calls are labelled by the loop from what happened. */
    after?: "human" | "tool";
    /** Called once at run start with a resolver for this run's `@tool:` pointers. The host binds it into the
     *  ToolContext so `ml.dereference` inside an approved exec reads THIS run's outputs — and only while a
     *  tool of this run is executing. The loop owns the store, so it is the only place that can hand this out. */
    tokenSink?: (resolve: (ref: string, pipe?: string | string[], limits?: PipeLimits, mask?: (v: TokenValue) => TokenValue) => DerefRead) => void;
    /** Called once at run start with a way to SNAPSHOT this run's context, for `ml.current` in a read-only `exec`
     *  (docs/spec/CURRENT_CONTEXT.md). The same arrangement as `tokenSink`, for the same reason: the loop is the only
     *  thing holding the messages and what it recorded about each, so it hands out the reader. The host adds what
     *  the loop does not know (the model's name, the run's execution log) and passes the result to the evaluator.
     *  Each call is a fresh copy at that instant, so a survey's messages and meta always describe the same moment. */
    contextSink?: (snapshot: (extra?: { model?: string | null; log?: readonly RunLogEvent[] }) => CurrentSnapshot) => void;
    /** Which lexical metric ranks a near-miss on a pointer label (config `labelMatch`). Omitted = the
     *  default; the benchmark varies it. */
    labelMatch?: import("../contract").LexicalMetric;
    /** The pointer store to use. Pass the SESSION's store so `@tool:` references survive across a handle's
     *  turns; omit for a one-shot run and the loop makes its own. */
    tokenStore?: TokenStore;
    /** Called when a pointer this run keeps names a value in the value store, so the host holds that value for the
     *  run's session and releases it with the session. Only the BACKGROUND host passes it: a page-hosted run's values
     *  are held for its TAB, claimed by the worker when it disclosed the key (background.ts, pageValueSession), so
     *  there is nothing for the page to claim and nothing it could claim that it was not already given. */
    claimValue?: (key: string) => void;
    /** The whole of a stored TEXT a pointer names (`TokenValue.value` on a text pointer), for the dereference tool.
     *  Only the background host passes it, and it reads only a value the run holds; without it a read stays on the
     *  preview, as before. Throws the store's reason for a value that is gone. */
    readText?: (key: string) => Promise<string>;
    /** Draw pages of a stored PDF (`FilePointer.data`) as PNG data URLs, for `look` at a document; one entry per page asked,
     *  the image or why that page would not draw. Only the background host passes it, for a value the run holds. */
    renderPages?: (key: string, pages: number[]) => Promise<({ image: string } | { failed: string })[]>;
    /** Opt-in LIVE tool-output streaming (same flag as the streamed thinking): when set, each tool call gets a
     *  throttled `ctx.stream(text)` so a tool that supports it (exec's console.log, python_exec's print) streams
     *  its output as it runs. Off → tools return the full result at the end, unchanged. */
    stream?: boolean;
    /** Where the STARTING prompt was typed (contract-run.ts). A drained steering message may carry its own,
     *  and the later one wins — `chat_metadata` reports the LAST instruction's surface, not the run's first. */
    origin?: PromptOrigin;
}

/**
 * The line on a CUT copy that says where the rest is and how to read it: the clause in the system prompt teaches
 * `dereference`, but the moment a model needs it is when it is holding a truncated output.
 * @param id the pointer that holds the rest
 * @param chars how much it holds
 */
function cutNote(id: string, chars: number): string {
    return `\n[your copy is cut: @tool:${id} holds ${chars} chars of this output. Read further with dereference and a pipe (grep PATTERN, head -n N, tail -n N; lines A to B: head -n B | tail -n B-A+1) instead of running it again.]`;
}

/**
 * The pointer a cited result reuses: the one LAST cited under the same tool and key (ToolResult.cite), when its snapshot is
 * byte-identical to this one. Undefined when there is none or it differs, and the step mints its own.
 * @param store the run's pointers
 * @param tool the step's tool
 * @param key the cite key (a task's id)
 * @param out the snapshot the model is shown
 */
function lastCited(store: TokenStore, tool: string, key: string, out: string): string | undefined {
    let last: TokenValue | undefined;
    for (const v of store.all()) {
        if (v.tool !== tool || v.citeKey !== key) continue;
        if (!last || (v.seq ?? -1) > (last.seq ?? -1) || ((v.seq ?? -1) === (last.seq ?? -1) && v.t >= last.t)) last = v;
    }
    return last && last.out === out ? last.id : undefined;
}

// Live tool-output streaming: throttle the fan (a chatty loop can't flood the bus) and cap the accumulated
// text (a runaway print can't blow up a message). The DONE emit carries the full result and supersedes this,
// so the cap only bounds the LIVE view. Mirrors the LLM stream's 90ms cadence.
const STREAM_EMIT_MS = 90;
// Same budget the finished render keeps (UI_OUT_CAP), and the same SHAPE (output-clip.ts): the start the model read
// and the LATEST output, with the gap counted between them. So the live view and the settled one agree, and a
// runaway loop shows its newest lines, like a terminal, instead of freezing on its first ones.
const STREAM_OUTPUT_CAP = UI_OUT_CAP;
/** One tool call's live-output sink, as a host sees it. `discard` takes back everything pushed so far: a read-only
 *  try refused part way through printed lines from a run that did not happen, and the approved run, if any, streams
 *  into the same sink from empty. */
export interface LiveOutput {
    /** `skipped`: characters the producer left out just before `text` (stream-sender.ts), counted as dropped. */
    push(text: string, ts?: number, skipped?: number): void;
    discard(): void;
}

/** Build the per-tool-call streaming fan (or null when streaming is off). `push` accumulates + throttled-emits
 *  the running output; `done` stops any pending trailing emit (the DONE supersedes it); `discard` empties it and,
 *  if anything had been shown, emits the empty output, which the reducer reads as "nothing streamed". `head` is how
 *  much of the START to keep once the output passes the cap ({@link panelHead} of the call's model cut); the rest of
 *  the cap holds the latest output. */
function makeStreamFan(on: boolean | undefined, emit: (out: string, marks: [number, number][]) => void, head = 0): (LiveOutput & { done: () => void }) | null {
    if (!on) return null;
    const h = Math.max(0, Math.min(head, STREAM_OUTPUT_CAP)), room = STREAM_OUTPUT_CAP - h;
    // `start` is the kept head; `win` the last `room` characters after it, at absolute offset `winAt`; `prevNl` says
    // whether the character before `win` is a newline. `total` is everything pushed.
    let start = "", win = "", winAt = h, prevNl = h === 0, total = 0, last = 0, timer: ReturnType<typeof setTimeout> | null = null;
    // After `done` nothing changes the view: a call Stop landed on can still print, or be refused and discard, after
    // its DONE was emitted (agent-loop's `orStopped`), and the DONE is the step's last word.
    let closed = false;
    let marks: [number, number][] = [];   // [ABSOLUTE offset in the whole output, when the producer emitted it]
    const view = (): [string, [number, number][]] => {
        if (total <= STREAM_OUTPUT_CAP) return [start + win, marks.slice()];
        const j = tailStart(win, prevNl), from = winAt + j, note = gapNote(from - h), at = h + note.length;
        // A mark in the gap stamps the tail's first line, which began there; the latest one wins.
        const out: [number, number][] = [];
        let gap: number | null = null;
        for (const [o, t] of marks) {
            if (o < h) out.push([o, t]);
            else if (o < from) gap = t;
            else { if (gap != null && o > from) out.push([at, gap]); gap = null; out.push([at + o - from, t]); }
        }
        if (gap != null) out.push([at, gap]);
        return [start + note + win.slice(j), out];
    };
    const send = (): void => { last = Date.now(); const [text, m] = view(); emit(text, m); };
    return {
        push(text: string, ts?: number, skipped?: number): void {
            if (closed) return;
            let s = String(text);
            // Characters the producer's sender left out before `text` (stream-sender.ts). It forwards the stream's
            // first cap whole, so the head is already full; what it skipped never arrived, so the window cannot hold
            // it, and `text` starts the window afresh.
            if (skipped) {
                total += skipped; winAt += win.length + skipped; win = ""; prevNl = false;
                const behind = marks.filter(([o]) => o >= h && o < winAt);
                if (behind.length > 1) { const keep = behind[behind.length - 1]; marks = marks.filter((m) => m[0] < h || m[0] >= winAt || m === keep); }
            }
            // The EXECUTOR's timestamp wins (it may have crossed a worker/network hop); fall back to now only
            // when the producer is this realm. One mark per push — the UI maps a line back to the mark at or
            // before its offset.
            if (s) marks.push([total, ts ?? Date.now()]);
            total += s.length;
            if (start.length < h) {
                const take = s.slice(0, h - start.length);
                start += take; s = s.slice(take.length);
                if (start.length === h) prevNl = start.endsWith("\n");
            }
            if (s) {
                win += s;
                if (win.length > room) {
                    const cut = win.length - room;
                    prevNl = win[cut - 1] === "\n";
                    win = win.slice(cut); winAt += cut;
                    // Bounded: drop the marks the window has left behind, but the latest of them, which may still
                    // stamp the tail's first line.
                    const behind = marks.filter(([o]) => o >= h && o < winAt);
                    if (behind.length > 1) { const keep = behind[behind.length - 1]; marks = marks.filter((m) => m[0] < h || m[0] >= winAt || m === keep); }
                }
            }
            if (Date.now() - last >= STREAM_EMIT_MS) { if (timer) { clearTimeout(timer); timer = null; } send(); }   // leading edge
            else if (!timer) timer = setTimeout(() => { timer = null; send(); }, STREAM_EMIT_MS);                    // trailing, coalesced
        },
        done(): void { closed = true; if (timer) { clearTimeout(timer); timer = null; } },   // the DONE result supersedes the live view
        discard(): void {
            if (closed) return;
            if (timer) { clearTimeout(timer); timer = null; }
            const shown = last > 0;
            start = ""; win = ""; winAt = h; prevNl = h === 0; total = 0; last = 0; marks = [];
            if (shown) emit("", []);
        },
    };
}

// Normalize an approval gate's return (boolean OR the rich contract) into a decision. Inlined (not
// imported from approval.ts) so this module stays DOM/chrome-free for the standalone build.
/** What the model reads for a call the run was stopped before or at the gate of: it never ran. */
const CANCELLED_RESULT = "The user cancelled the run. Stop here and wait for their next instructions — do not retry this call.";
/** A call Stop landed on while it RAN, which the loop no longer waits for. Its host may not be able to stop it (an
 *  approved exec is the page's own JavaScript), so this never says it stopped. */
const STOPPED_RUNNING = "Error: the user cancelled the run while this call was running, so its result was not waited for; it may not have stopped. Stop here and wait for their next instructions — do not retry this call.";
/** A read-only survey Stop landed on: the interpreter is not resumed again (readonly-exec.md), so this one did stop. */
const STOPPED_SURVEY = "Error: the user cancelled the run while this survey was running, and it was stopped. Stop here and wait for their next instructions — do not retry this call.";
/** {@link orStopped}'s answer when the run's signal aborted first. */
const STOPPED: unique symbol = Symbol("stopped");

const normalize = (d: ApprovalDecision, orig: Record<string, unknown>): { approved: boolean; feedback: string | null; arguments: Record<string, unknown>; source: "user" | "external" | "policy" | "worker"; cancelled: boolean } => {
    if (d && typeof d === "object") return {
        approved: !!d.approved,
        feedback: typeof d.feedback === "string" && d.feedback.trim() ? d.feedback.trim() : null,
        arguments: d.approved && d.arguments && typeof d.arguments === "object" ? d.arguments : orig,
        source: d.source === "external" || d.source === "policy" || d.source === "worker" ? d.source : "user",
        // The worker only ever closes a card as a denial.
        ...(d.source === "worker" ? { approved: false } : {}),
        cancelled: !!d.cancelled,
    };
    return { approved: !!d, feedback: null, arguments: orig, source: "user", cancelled: false };
};

// Returns AgentResult WITHOUT `hash` — this loop is identity-agnostic; the page-side ml.agent
// caller stamps the run's hash onto the result (it owns runHash). See injected.ts's background path.
/** How long a PRE-RUN In render may take before the step goes ahead without one. A pretty In is a nicety; a
 *  step that never runs is not — and on the background path this is a round-trip to the PAGE, which on a
 *  CSP-blocked page never answers at all, because injected.js was never allowed to load there. Unbounded,
 *  that wedged the whole step before it even attempted the tool, turning a fast, actionable "this page blocks
 *  the extension" into a run that simply stopped. (It only surfaced once the pre-render stopped being gated
 *  on `stream` — the bound is what makes running it on every step safe.) */
const PRE_RENDER_MS = 1500;

/** Ask the host for the pending step's In render, but never let it hold the step up. */
async function preRender(
    fn: NonNullable<AgentLoopDeps["renderFor"]>,
    name: string,
    args: Record<string, unknown>,
): Promise<RenderDescriptor | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            fn(name, args),
            new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), PRE_RENDER_MS); }),
        ]);
    } catch { return undefined; }   // a host that throws is the same as one that cannot answer
    finally { if (timer) clearTimeout(timer); }
}

/** The engine's count for an assistant message, when it measures the message. The completion count is the whole
 *  GENERATION, so it measures the message only when nothing else was generated: a turn that also produced reasoning
 *  counted that too, and reasoning is re-sent only to an endpoint that asked for it (`ml_wants_reasoning`) and only
 *  on a tool-call turn, so its count would overstate what compacting the message reclaims. Null then, and the size is estimated from what is actually in the context. (A model whose reasoning is
 *  hidden entirely, never returned, cannot be told apart here and is counted.) */
function countedFor(msg: { usage?: unknown; reasoning?: unknown }): number | null {
    if (!msg.usage) return null;
    if (typeof msg.reasoning === "string" ? msg.reasoning.trim() : msg.reasoning) return null;
    const n = usageTokens(msg.usage).completion;
    return n > 0 ? n : null;
}

/** Whether a tool's output was cut BEFORE the model saw it: the render says how many characters the model
 *  received (`seen`, `valueSeen`), and the panel holds more. Absent means the model got all of it. */
/** What a `dereference` step draws: the value it read, without the notes addressed to the model around it. An
 *  exec's value cell, so a JSON value gets the same tree toggle a returned value does. */
const derefRender = (text: string): RenderDescriptor => ({ type: "exec-out", value: text });

function cutBeforeModel(r: RenderDescriptor | undefined): boolean {
    if (!r || (r.type !== "exec-out" && r.type !== "python-out")) return false;
    return (r.seen != null && (r.stdout?.length ?? 0) > r.seen) || (r.valueSeen != null && (r.value?.length ?? 0) > r.valueSeen);
}

export async function runAgentLoop(task: string, opts: AgentLoopOptions, deps: AgentLoopDeps): Promise<Omit<AgentResult, "hash">> {
    const { tools, signal } = opts;
    // maxSteps is read LIVE each iteration (not destructured) so a handle can raise the cap mid-run
    // (a.maxSteps = 40) and the loop keeps going instead of stopping at the original value.
    const maxSteps = () => { const m = typeof opts.maxSteps === "function" ? opts.maxSteps() : opts.maxSteps; return m ?? 10; };
    const byName = new Map(tools.map(t => [t.name, t]));
    // The surface of the LATEST instruction: the run's own to begin with, replaced by a steering message
    // that says where it was typed. `chat_metadata` reports this one, not the run's first.
    let lastOrigin: PromptOrigin | null = opts.origin ?? null;
    const messages = deps.buildMessages(task);
    // WHAT IS KNOWN ABOUT EACH MESSAGE, recorded at the moment it is appended, since nothing can reconstruct it
    // afterwards (when it arrived, which step and tool, where it was typed, the engine's own size for it). Parallel
    // to `messages`; read only through `contextSink`.
    const startedTs = Date.now();
    const recorded: (RecordedMeta | undefined)[] = [];
    // The system prompt is built for this run; history carried in from an earlier turn is not this turn's, so it
    // stays unknown rather than being stamped now; the task is the last message when it is this turn's prompt.
    messages.forEach((m, i) => {
        const role = (m as { role?: string }).role;
        if (role === "system") recordAppended(recorded, i, i + 1, { ts: startedTs, step: 0 });
        else if (i === messages.length - 1 && role === "user" && (m as { content?: unknown }).content === task)
            recordAppended(recorded, i, i + 1, { ts: startedTs, step: 0, surface: opts.origin?.surface ?? null, client: clientOf(opts.origin) });
    });
    let currentStep = 0;
    // A run with no hash still gets stable ids within itself.
    const contextId = opts.runHash ?? `run-${startedTs.toString(36)}`;
    opts.contextSink?.((extra) => snapshotCurrent({
        run: { id: contextId, model: extra?.model ?? null, step: currentStep, maxSteps: maxSteps(), startedTs },
        messages: messages as import("../contract/contract-chat").NeutralMessage[], recorded, log: extra?.log, now: Date.now(),
    }));
    /** Run one of the host's push helpers and record whatever it appended. */
    const pushed = (push: () => void, fact: Partial<RecordedMeta>): void => {
        const from = messages.length;
        push();
        recordAppended(recorded, from, messages.length, { ts: Date.now(), step: currentStep, ...fact });
    };
    const transcript: AgentTranscriptEntry[] = [];
    // Per-step render data for citable steps, so the outputs resolver can turn a cited/designated token into its
    // structured value (res.outputs — the headless-scripting payload).
    const tokenRenders: TokenRender[] = [];
    /** seq -> the id a PIPED dereference minted for its reduction, so the emit path can carry it onto that
     *  step. Keyed by seq because that is what both sides already agree on. */
    const mintedViews = new Map<number, string>();
    // Values addressable by `@tool:<id>` for THIS run — what `dereference` reads. Populated at mint time below,
    // so the pointer store and the citation ids can never disagree. Owned by the LOOP (not the page), which is
    // why dereference resolves here instead of being delegated: it is a pure read of run state, identical on
    // the page-hosted and background-hosted paths, and needs no page round-trip or approval.
    // The caller may own the store so it spans a SESSION (every turn of a handle) rather than one turn: the
    // model sees `@tool:` pointers in its own history from earlier turns, so they have to keep resolving —
    // a follow-up "how did you compute that?" dereferencing the previous turn's python_exec used to get
    // "Nothing has been captured in this run yet". Ids stay unique across turns via `seqBase`, so a shared
    // store cannot collide. No store passed (a one-shot run) → a fresh one, as before.
    const tokenStore = opts.tokenStore ?? new TokenStore();
    /** Give a PIPED dereference view its own pointer, so the model can cite the reduction it just built instead
     *  of the whole original. Returns the line telling it the new id (empty when tool tokens are off). */
    const mintView = (src: TokenValue, text: string, args: Record<string, unknown>, step: number, seq: number): string => {
        if (!opts.toolTokens || !opts.runHash) return "";
        const id = toolToken(opts.runHash, (opts.seqBase ?? 0) + seq);
        tokenStore.note({
            id, tool: DEREF_TOOL, kind: /^\s*[[{]/.test(text) ? "json" : "text", out: text,
            // The label says what this view IS — its source and the reduction that produced it — so a later
            // read (or the nearest-pointer list on a typo) reads as "dereference: python_exec | .rows | head 5".
            label: cleanLabel(`${nameOf(src)} | ${String(args?.pipe ?? "")}`),
            in: JSON.stringify(args), t: Date.now(), step, seq: (opts.seqBase ?? 0) + seq,
        });
        tokenRenders.push({ id, tool: DEREF_TOOL, render: derefRender(text), result: text });   // citable in the answer
        // …and onto the STEP. The answer renderer resolves a citation by matching `step.token`, and this id is
        // minted outside the generic path (dereference is not `citable`), so without this the model was handed
        // a pointer, told to cite it, and the citation rendered as "unresolved @tool:…" — a handle the run had
        // genuinely produced, reported as one it had invented.
        mintedViews.set(seq, id);
        return `\n\n[this view is @tool:${id} — to SHOW this reduction rather than the whole output, embed it with image syntax: ![label](@tool:${id}:out). It expands in place; don't retype it.]`;
    };
    /** Resolve a `dereference` call against this run's pointer store. Side-effect-free by construction (it only
     *  reads values already captured), so it needs no approval and never touches the page. Every answer leads
     *  with WHAT is at the pointer and WHEN it was captured: a pointer aliases a snapshot with no invalidation,
     *  so a survey taken before a click still resolves, and a model would otherwise read it as current. */
    /** A retry's link back to the call it revises. Resolved HERE for the same reason `dereference` is: it is
     *  a pure read of run state the loop owns, so it behaves identically on the page-hosted and
     *  background-hosted paths with no round-trip and no approval.
     *
     *  We carry the OLD SOURCE and let the panel compute the diff — it already owns both formatters, and both
     *  sides have to be reflowed before comparing or pure spacing differences drown the real change. The
     *  model's `changed` line rides along as a CLAIM, never instead of the diff: a model asked what it changed
     *  answers from what it MEANT to change, and the two disagree exactly when the diff is worth reading.
     *  An unresolvable pointer yields nothing rather than a fabricated comparison — the run is unaffected. */
    const revisionOf = (args: Record<string, unknown>): import("../contract").CodeRevision | undefined => {
        const ref = typeof args.revises === "string" ? args.revises.trim() : "";
        if (!ref) return undefined;
        const prev = tokenStore.get(ref);
        if (!prev?.in) return undefined;
        let before = "";
        try {
            const a = JSON.parse(prev.in) as Record<string, unknown>;
            before = typeof a.code === "string" ? a.code : typeof a.js === "string" ? a.js : "";
        } catch { return undefined; }
        if (!before) return undefined;
        const claim = typeof args.changed === "string" ? args.changed.trim().slice(0, 200) : "";
        return { ref: `@tool:${prev.id}`, tool: prev.tool, before,
                 ...(prev.seq != null ? { seq: prev.seq } : {}), ...(prev.label ? { label: prev.label } : {}),
                 ...(claim ? { claim } : {}) };
    };

    const derefLocally = async (args: Record<string, unknown>, step: number, seq: number): Promise<ToolRunResult> => {
        const ref = String(args?.token ?? "").trim();
        const pipe = args?.pipe == null ? "" : String(args.pipe);
        // NO argument is a legitimate read: the INVENTORY of what this session holds. It used to be reachable
        // only by triggering the "token is required" error, which is backwards for a mechanism whose whole job
        // is confidence — a model that cannot cheaply see what it has will guess, and a model that expects to
        // guess wrong retypes the data instead, which is the cost this exists to avoid.
        // A `pipe` with no token is a slip, not an inventory request — the model meant to reduce SOMETHING.
        // Still answer with the inventory (that is what it needs to recover), but say the pipe was dropped
        // rather than silently ignoring an argument it deliberately wrote.
        if (!ref) return { result: pipe.trim() ? `${inventory()}\n\n(Your \`pipe\` was not applied: no pointer was named to apply it to.)` : inventory() };
        if (ref.startsWith(FILE_PREFIX)) return await derefFile(ref, pipe);
        const { value: v, matched, score, via } = tokenStore.resolveRef(ref, opts.labelMatch);
        // A pointer that doesn't resolve is usually a HALLUCINATED id (six plausible hex characters that were
        // never minted), so name the closest real ones rather than just saying no — the model can then correct
        // itself in one step instead of guessing again.
        if (!v) return { result: `Error: ${memoryFault(ref, tokenStore.nearest(ref), step)}` };
        const slot = TokenStore.slotOf(ref);
        const age = step - v.step;
        // The staleness line is not decoration: this is the failure mode of pointer-passing.
        const when = age <= 0 ? "captured this step" : `captured at step ${v.step}, ${age} step${age === 1 ? "" : "s"} ago — the page may have changed since`;
        // The model's own label leads (it is what it will recognise), but the DERIVED description always
        // follows it — the label is a claim it wrote, the description is what the value actually is.
        try {
            // A text pointer whose whole body is in the value store reads THAT, and says how large it is; the read is
            // clipped like the panel's copy, so an unpiped read still fits the context and a pipe is how to go further.
            // A whole that is gone fails the read with the store's reason, never the preview (POINTER_VALUES.md).
            const whole = slot === "out" && v.value && v.kind !== "table" && opts.readText ? await opts.readText(v.value) : undefined;
            const src: TokenValue = whole != null ? { ...v, full: whole } : v;
            const read = (p: string): string => whole != null ? clipOut(derefPipe(src, slot, p), UI_OUT_CAP) : derefPipe(src, slot, p);
            const head = `@tool:${v.id} (${nameOf(v)}${slot === "in" ? ", the call" : ""}) — ${describeToken(src)}${extraBeyondModel(src)}, ${when}.`;
            const text = read(pipe);
            // MINT a pointer for a PIPED view. A no-pipe read really is "no new data" — the header above already
            // names the source's id, so a second handle for identical bytes would just clutter the store (the
            // reason `dereference` is excluded from `citable`). A PIPE is the case that reasoning doesn't cover:
            // the reduction is something the model just CONSTRUCTED, and a model often only decides an output is
            // worth showing after it has narrowed it. Without a pointer its only options are citing the whole
            // original or retyping the view into the answer — the second costs context and loses the render.
            // Minted here rather than through `citable` because the generic path would read this tool's `token`
            // PARAMETER (the pointer being read) as the model's opt-in/label. Uses the call's own seq, which the
            // generic path leaves unused for dereference, so ids cannot collide.
            const derived = pipe.trim() && text !== read("") ? mintView(v, text, args, step, seq) : "";
            // BIND the alias. `python_exec` means "the LATEST python_exec call" — a moving target that changes
            // the next time the tool runs. A model that didn't pass `token: true` at the time was never told
            // that call's id (it is minted for a citable builtin either way, just not surfaced), so the alias is
            // the only handle it has, and it often only decides an output is worth keeping AFTER seeing it.
            // Reading through the alias is exactly that moment, so hand back the stable id and say it is one.
            // Only when the model came in via a NAME: given the hex it already holds the pin.
            // A label that did NOT match exactly was resolved by similarity. Say so, every time: an address
            // dereference must never quietly change which data the computation ran on, and the model can only
            // notice a wrong resolution if it is told one happened.
            const soft = matched
                ? `\n\n[resolved by similarity, not an exact name: you asked for ${JSON.stringify(parseLabel(ref) ?? ref)} and the closest label was ${JSON.stringify(matched)} (${score?.toFixed(2)}). If that is not what you meant, list what you have with dereference and no token.]`
                : "";
            // Only the BARE TOOL NAME is a moving target. It was keyed on "the ref is not the id", which is
            // also true of a LABEL — so a label read was told its own handle "always means the LATEST call and
            // will move", which is false, and the model repeated it back as a rule it had learned. A label
            // names one captured value; the id is what it resolves to, worth handing over so the model can
            // cite it, but nothing about it moves. And the alias message quoted `nameOf(v)` — a DISPLAY string
            // (`look: "hud render check"`) that is not a reference form at all — where it had to quote the
            // alias actually used, or it teaches a spelling that does not resolve.
            const pin = via === "tool"
                ? `\n\n[pinned: this call is @tool:${v.id}. @tool:${v.tool} always means the LATEST ${v.tool} call and will move when you run it again — @tool:${v.id} always means THIS one. Cite it with ![label](@tool:${v.id}:out).]`
                : via === "label"
                ? `\n\n[this label names @tool:${v.id}. Cite it with ![label](@tool:${v.id}:out) — the id stays with this capture even if you label something else the same way later.]`
                : "";
            // The RENDER is the value alone. Everything around it (what the pointer is, when it was captured, how to
            // cite the view) is said TO THE MODEL, and drawn as the step's default and as an embed in the answer it
            // was a paragraph of instructions above and below the data a reader wanted. The raw view keeps it all.
            return { result: `${head}\n\n${text}${derived}${soft}${pin}`, renderOut: derefRender(text) };
        } catch (e) {
            // Any stage that fails throws with an actionable message — the pipe dialect's existing contract.
            // Surface it verbatim so the model corrects the pipe rather than abandoning the pointer.
            return { result: `Error: ${(e as Error)?.message || e}` };
        }
    };
    /** `dereference` of an attached file: a PDF's pages as `<page>` sections, a text file's text, through the pipe
     *  (`pages 3-5 | grep …`, `grep -n …`), clipped like any read from the value store. Read from the value store each
     *  time, so a file whose rows are gone fails with the store's reason. */
    const derefFile = async (ref: string, pipe: string): Promise<ToolRunResult> => {
        const r = tokenStore.files.resolve(ref);
        if (!r.file) return { result: `Error: ${r.error}` };
        const f = r.file;
        try {
            if (!opts.readText) throw new Error("this run cannot read attached files.");
            const stored = await opts.readText(f.doc);
            const body = isTextFile(f) ? stored : fileSections(JSON.parse(stored) as PdfDoc);
            const text = clipOut(pipe.trim() ? runPipe(body, pipe) : body, UI_OUT_CAP);
            const head = `${fileRef(f)} ${quoteName(f.name)}: attached by the person. ${fileKindSaid(f)}.`;
            return { result: `${head}\n\n${text}`, renderOut: derefRender(text) };
        } catch (e) {
            return { result: `Error: ${(e as Error)?.message || e}` };
        }
    };
    const tokenList = (): string =>
        tokenStore.size ? tokenStore.all().map(v => `@tool:${v.id} (${nameOf(v)}, step ${v.step})`).join(", ") : "(nothing captured yet)";
    /** Everything this session holds a pointer to — what it is, what it was called, and how far back. The
     *  answer to "what do I have?", so the model never has to recall an id to find out. Also teaches the
     *  reference forms by example, which is cheaper than a paragraph in the tool description that is paid on
     *  every run. One line each, no column padding (it is read by a model). */
    const inventory = (): string => {
        const all = tokenStore.all();
        const files = tokenStore.files.all();
        const attached = files.length
            ? `${files.length} file${files.length === 1 ? "" : "s"} attached by the person:\n${files.map((f) => `  ${fileRef(f)} ${quoteName(f.name)} ${fileKindSaid(f)}, turn ${f.turn}`).join("\n")}\n`
                + `Read one ${isTextFile(files[files.length - 1]) ? "through a pipe" : "by pages"}: token "${fileRef(files[files.length - 1])}", pipe "${firstRead(files[files.length - 1])}".`
            : "";
        if (!all.length) return attached ? `${attached}\nNo tool outputs captured yet.` : "No pointers captured yet this session. Run a tool with `token: true` (or a short label) and its output becomes readable here.";
        const lines = all.map((v) => `  @tool:${v.id} (${nameOf(v)}) ${shortType(v)}, step ${v.step}`);
        const labelled = all.find((v) => v.label);
        const byLabel = labelled ? ` — or by its label: @tool:${JSON.stringify(labelled.label)}.` : "";
        return `${attached ? `${attached}\n` : ""}${all.length} pointer${all.length === 1 ? "" : "s"} in this session:\n${lines.join("\n")}\n`
            + `Read one by passing it as \`token\`, e.g. "@tool:${all[all.length - 1].id}"${byLabel}`;
    };
    /** `look` at an IMAGE POINTER. A screenshot the run already captured is addressable like any other output,
     *  so `look { selector: "@tool:abc123" }` re-examines it — a different question about the SAME pixels —
     *  instead of re-screenshotting a page that has since scrolled or changed. The store lives here, so the
     *  loop resolves the pointer and hands the image down; `look` never learns about tokens.
     *  Returns null when the selector isn't a pointer (the ordinary path), or an error string when it is one
     *  but can't be looked at. */
    const resolveLookPointer = (args: Record<string, unknown>, step: number): { args?: Record<string, unknown>; error?: string } | null => {
        const sel = String(args?.selector ?? "").trim();
        if (!/^@tool:/.test(sel)) return null;
        const v = tokenStore.get(sel);
        if (!v) return { error: memoryFault(sel, tokenStore.nearest(sel), step) };
        if (!v.image) return { error: `@tool:${v.id} is ${describeToken(v)}, not an image — there is nothing to look at. Read it with dereference instead.` };
        // Only python_exec DRAWS an image; every other image pointer is a capture of the page, which may since have changed.
        const drawn = v.tool === "python_exec";
        return { args: { ...args, _image: v.image, _imageLabel: `@tool:${v.id} (${drawn ? "drawn by python_exec" : "captured"} at step ${v.step})`, ...(drawn ? { _imageDrawn: true } : {}) } };
    };
    // Hand the resolver to the host (see tokenSink). Throws exactly what the tool would return, so a failed
    // read inside exec surfaces the same MemoryFault / pipe error the model sees from the tool itself.
    // `mask` is code's (worker-readonly-ml.ts `derefWhole`, ruling 133): the value faked before any pipe reads it, so
    // the pipe, the meta and the answer all read the fake.
    opts.tokenSink?.((ref: string, pipe?: string | string[], limits?: PipeLimits, mask?: (v: TokenValue) => TokenValue): DerefRead => {
        // An attached file: what it is, and the key of what code reads, never the text: a text file's bytes as
        // attached (`data`, which derefWhole masks), a PDF's read document. The read is the worker's (derefWhole),
        // which can wait on the store; a caller that cannot is refused there (preReadsFor).
        if (String(ref).trim().startsWith(FILE_PREFIX)) {
            const r = tokenStore.files.resolve(String(ref));
            if (!r.file) throw new Error(r.error);
            const f = r.file;
            const file = { name: f.name, type: f.type, bytes: f.bytes, turn: f.turn, ...(isTextFile(f) ? { lines: f.lines } : { pages: f.pages }) };
            return { value: `${fileRef(f)} ${quoteName(f.name)}: attached by the person. ${fileKindSaid(f)}.`, meta: { id: f.id, tool: "attached", kind: "text", step: 0, value: isTextFile(f) ? f.data : f.doc, file } };
        }
        const { value: found, matched, score } = tokenStore.resolveRef(ref, opts.labelMatch);
        if (!found) throw new Error(memoryFault(ref, tokenStore.nearest(ref), seq));
        const v = mask ? mask(found) : found;
        // A soft label match travels BESIDE the value, never inside it: the caller here is a script that will
        // parse/split/pipe what it gets back, so a note appended to the value would corrupt the data.
        const warning = matched
            ? `ml.dereference: resolved ${JSON.stringify(parseLabel(ref) ?? ref)} to the label ${JSON.stringify(matched)} by similarity (${score?.toFixed(2)}), not an exact name.`
            : undefined;
        // The METADATA travels with the value. The store knows what this is (a table, an image, JSON) and
        // when it was captured; flattening all of it to text made every caller re-sniff the bytes.
        const meta = {
            id: v.id, tool: v.tool, kind: v.kind, step: v.step,
            ...(v.label ? { label: v.label } : {}),
            ...(v.table ? { table: v.table } : {}),
            // The stored table's key. It travels on every host: the worker serves the read either way, to a run it
            // hosts or to the tab it disclosed the key to (background.ts, pageValueSession).
            ...(v.value ? { value: v.value } : {}),
            ...(v.image ? { image: v.image } : {}),
            ...(v.latex ? { latex: v.latex } : {}),
        };
        return { value: derefPipe(v, TokenStore.slotOf(ref), pipe, limits), ...(warning ? { warning } : {}), meta };
    });
    /** `python_exec` whose code names a TABLE POINTER as an `ml.table("@tool:…")` literal (table-literals.ts). The store
     *  lives here, so the loop resolves each such pointer and hands the TABLE down by value (with the pointer's name for
     *  the log) as `_tablePointers`; a page-hosted cell reads it before the cell runs (ml-python.ts `hoistTables`), and a
     *  worker-hosted one reads the pointer itself when the cell calls it. A bad pointer, or one that is not a table, is
     *  held as its fault, which the cell's call raises at the line that names it. Null when the code names none. */
    const resolveTablePointers = (args: Record<string, unknown>, step: number): { args?: Record<string, unknown>; error?: string } | null => {
        if (typeof args?.code !== "string") return null;
        const refs = [...new Set(tableLiterals(args.code).map((l) => l.src.trim()).filter((s) => /^@tool:/.test(s)))];
        if (!refs.length) return null;
        const resolved: Record<string, unknown> = {};
        for (const ref of refs) {
            const { value: v } = tokenStore.resolveRef(ref, opts.labelMatch);
            if (!v) { resolved[ref] = { error: memoryFault(ref, tokenStore.nearest(ref), step) }; continue; }
            if (!v.table) { resolved[ref] = { error: `@tool:${v.id} is ${describeToken(v)}, not a table, so ml.table cannot read it as a DataFrame. Pass a pointer to a table (a fetch_url of a CSV/TSV/Parquet/Arrow file, a python_exec that returned a DataFrame), a URL fetch_url read, or a CSS selector.` }; continue; }
            // `value` names the WHOLE table in the value store when `table` is its preview: the read takes that instead.
            // Both hosts qualify: the worker gates the read itself, on the run it hosts or on the tab it gave the key to.
            resolved[ref] = { ...v.table, pointer: `@tool:${v.id}${v.label ? ` (${JSON.stringify(v.label)})` : ""}`, ...(v.value ? { value: v.value } : {}) };
        }
        return { args: { ...args, _tablePointers: resolved } };
    };
    /** `look` at an ATTACHED DOCUMENT (`look({ doc: "@file:…", pages: "4" })`): the loop holds the shelf, so it draws the
     *  pages from the file's stored bytes and hands the images down, as for an image pointer. Null when the call names no
     *  `doc`; an error string for a file it cannot look at (unknown, a text file, a page it lacks, past the bound). */
    const resolveLookDoc = async (args: Record<string, unknown>): Promise<{ args?: Record<string, unknown>; error?: string } | null> => {
        if (args?.doc == null) return null;
        if (args.selector != null || args.scope != null) return { error: "look takes a `doc` or a `selector`/`scope`, not both: a document's pages are not on the page." };
        const r = tokenStore.files.resolve(String(args.doc));
        if (!r.file) return { error: r.error };
        const f = r.file;
        if (isTextFile(f)) return { error: `${fileRef(f)} ${quoteName(f.name)} is a text file, with no pages to look at. Read it with dereference instead.` };
        let ns: number[];
        try { ns = pageSpans(String(args.pages ?? ""), LOOK_DOC_PAGES_MAX, "in one look; look at the rest in another call"); }
        catch (e) { return { error: (e as Error).message }; }
        const missing = ns.filter((n) => n > f.pages);
        if (missing.length) return { error: `${fileRef(f)} ${quoteName(f.name)} has ${f.pages} page${f.pages === 1 ? "" : "s"}; it has no page ${missing.join(", ")}.` };
        if (!opts.renderPages) return { error: "this run cannot draw an attached file's pages." };
        const drawn = await opts.renderPages(f.data, ns);
        const images: { image: string; label: string }[] = [], failed: string[] = [];
        drawn.forEach((d, i) => { if ("image" in d) images.push({ image: d.image, label: `${fileRef(f)} page ${ns[i]}` }); else failed.push(`page ${ns[i]}: ${d.failed}`); });
        if (!images.length) return { error: `${fileRef(f)} ${quoteName(f.name)}: no page would draw (${failed.join("; ")}).` };
        const said = `${images.length === 1 ? "page" : "pages"} ${images.map((m) => m.label.slice(m.label.lastIndexOf(" ") + 1)).join(", ")} of ${fileRef(f)} ${quoteName(f.name)}, attached by the person`;
        return { args: { question: args.question, _images: images, _imageLabel: said, ...(failed.length ? { _imagesFailed: failed.join("; ") } : {}) } };
    };
    /** Rewrite a `look` at an image pointer into a look at that image, and a `python_exec` table pointer into the table;
     *  anything else passes through. A bad pointer becomes an ERROR RESULT, never a throw: the model should read the fault and correct the
     *  call, exactly as it does for `dereference`, rather than the run dying on a mistyped id. */
    const lookArgs = async (name: string, a: Record<string, unknown>, step: number): Promise<{ args: Record<string, unknown> } | { error: string }> => {
        if (name !== "look" && name !== "python_exec") return { args: a };
        const r = name === "look" ? (await resolveLookDoc(a)) ?? resolveLookPointer(a, step) : resolveTablePointers(a, step);
        if (!r) return { args: a };
        return r.error ? { error: r.error } : { args: r.args! };
    };
    // How long the last tool actually RAN, excluding the approval gate — the human deciding for thirty seconds
    // is not the tool being slow, and a span that conflated them would say the wrong thing about both. Written
    // by runTool, read by the DONE emit; safe as a single holder because the loop dispatches tools one at a
    // time (delegation is sequential).
    let lastToolMs: number | undefined;
    /** How long the approval GATE was open for this step, when it opened at all. */
    let lastApproveMs: number | undefined;
    /** When the model call for the current turn RETURNED. Everything between that instant and the tool
     *  actually starting is plumbing — parsing the call, validating its arguments, building the context,
     *  the hop to the page on a delegated run. Measured rather than inferred, for the same reason
     *  `approveMs` is: the timeline reconstructs a block's start by subtracting the parts it knows about,
     *  so an unmeasured part does not merely go unlabelled, it shifts the whole block later than the work
     *  happened — against a shared axis with the memory trace, which is the one error that matters. */
    let turnReturnedAt: number | undefined;
    /** That gap, for the step being emitted. */
    let lastDispatchMs: number | undefined;
    /**
     * A tool's dispatch threw at `phase`. While the run is cancelled the throw is the cancel's, and is rethrown so the
     * run still ends; otherwise the host is told (`toolThrew`) and the caller turns it into an error result or a gate.
     */
    const threw = (name: string, phase: ToolThrowPhase, e: unknown): void => {
        if (signal?.aborted) throw e;
        try { deps.toolThrew?.(name, phase, e); } catch { /* a record that cannot be written is not the run's end */ }
    };
    /** Set when Stop landed while the current call was running: its answer was not waited for, and the run ends after
     *  this step. One holder for the same reason as `lastToolMs`. */
    let stoppedMidCall = false;
    /** `p`, or {@link STOPPED} the moment the run's signal aborts. A delegated tool has no abort of its own (a page
     *  survey, an exec, a click all answer when they answer), so without this a Stop waited for the call to end on its
     *  own: 50 s for a survey printing through `ml.ps()`. What the call still does is its host's to stop. */
    const orStopped = <T>(p: Promise<T>): Promise<T | typeof STOPPED> => {
        if (!signal) return p;
        return new Promise((resolve, reject) => {
            // One macrotask late: a call that aborted the run and then answered or threw in the same turn (a tool
            // pressing Stop, a cancel's own AbortError) finished, and its own outcome is the one that stands.
            const onStop = (): void => { p.catch(() => {}); setTimeout(() => resolve(STOPPED), 0); };
            p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onStop));
            if (signal.aborted) onStop();
            else signal.addEventListener("abort", onStop, { once: true });
        });
    };
    /** Every tool dispatch goes through here so `dereference` is answered from run state instead of delegated. A throw
     *  from the tool or its host becomes an error result the model reads, never the run's end (`threw`). */
    const runTool = async (name: string, a: Record<string, unknown>, push: ((t: string, ts?: number) => void) | undefined, step: number, seq: number, person = false): Promise<ToolRunResult> => {
        const t0 = Date.now();
        // The gap since the model call returned, minus any time a human held the gate open — that wait is
        // already its own phase, and counting it here would draw the same seconds twice.
        if (turnReturnedAt != null) lastDispatchMs = Math.max(0, t0 - turnReturnedAt - (lastApproveMs ?? 0));
        // A `_`-prefixed argument (`_image`, `_images`, `_imageLabel`, …) is the loop's alone, added below: one the model
        // writes is dropped for EVERY tool, so no tool that reads a `_` key can be handed a forged one.
        a = Object.fromEntries(Object.entries(a ?? {}).filter(([k]) => !k.startsWith("_")));
        try {
            if (name === DEREF_TOOL) return await derefLocally(a, step, seq);
            const l = await lookArgs(name, a, step);
            if ("error" in l) return withText({ result: `Error: ${l.error}` });
            const r = await orStopped(deps.runTool(name, l.args, push, { seq, step, ...(person ? { person: true } : {}) }));
            if (r === STOPPED) { stoppedMidCall = true; return { result: STOPPED_RUNNING }; }
            return withText(r);
        } catch (e) {
            threw(name, "run", e);
            return { result: toolThrewResult(name, e) };
        } finally { lastToolMs = Date.now() - t0; if (waited !== "human") waited = "tool"; }
    };
    /** The doomed-action precheck's verdict as text, or "" to go on to the gate. A throw, synchronous or not, and a
     *  verdict that cannot be made a string go on to the gate too (`threw`). */
    const precheckText = async (name: string, a: Record<string, unknown>): Promise<string> => {
        try { const v = await deps.precheck?.(name, a); return v ? String(v) : ""; }
        catch (e) { threw(name, "precheck", e); return ""; }
    };
    let seq = 0;
    // WHAT THE NEXT MODEL CALL WAITED ON, for the request hint: a person at an approval gate outranks a tool
    // running, since the person is the long, unpredictable part of the gap. Cleared once a call carries it.
    let waited: "human" | "tool" | undefined = opts.after;
    // Live token stats for the chat_metadata tool: promptLast = the last call's prompt tokens (current
    // context occupancy), genTotal = completion tokens summed across the run. Accurate on both worlds since
    // the loop is shared. `calls` = model turns so far.
    let promptLast = 0, genTotal = 0, modelCalls = 0;
    const usages: TokenUsage[] = [];   // every call's usage sample → runStats (cumulative in/out spend + tok/s) for chat_metadata
    /** Mint the pointer to a task result's stored whole as it arrives through the inbox, and the line that names it
     *  (empty when tool tokens are off, or the whole is no longer than what the model reads). */
    const taskPointer = (task: string, value: string, chars: number, text: string, step: number): string => {
        if (!opts.toolTokens || !opts.runHash || chars <= text.length) return "";
        const s = ++seq;
        const id = toolToken(opts.runHash, (opts.seqBase ?? 0) + s);
        try {
            opts.claimValue?.(value);
            tokenStore.note({ id, tool: "task", kind: "text", out: text, value, label: cleanLabel(`task ${task} result`), in: JSON.stringify({ id: task }), t: Date.now(), step, seq: (opts.seqBase ?? 0) + s });
        } catch (e) { threw("task", "run", e); return ""; }
        return cutNote(id, chars);
    };
    const cancelled = (steps: number): Omit<AgentResult, "hash"> => ({ summary: "Cancelled by the caller.", steps, transcript, elements: [], cancelled: true, tokenRenders });

    for (let step = 1; step <= maxSteps(); step++) {
        currentStep = step;
        if (signal?.aborted) return cancelled(step - 1);
        // Mid-run steering: inject any user messages queued via a.say() since the last step, so the model
        // sees them on THIS turn — landing after the previous step's tool resolved, before the next model call.
        for (const queued of deps.drainInbox?.() ?? []) {
            // A steering message may say where IT was typed, and that supersedes the run's own: a run started
            // from the HUD and steered from the chat app is being driven by someone who has stopped looking at
            // the page. A plain string carries no origin and leaves the current one standing.
            const text = typeof queued === "string" ? queued : queued.text;
            // A detached call's result (ASYNC_CALLS.md, mode 1) arrives here too: no one typed it, so it has no surface or
            // client, and says which task it is.
            // A cut one carries its stored whole, which gets the pointer the call's own step would have minted, named on it.
            if (typeof queued !== "string" && queued.task) {
                const said = queued.value ? `${text}${taskPointer(queued.task, queued.value, queued.chars ?? 0, text, step)}` : text;
                pushed(() => deps.pushUser?.(messages, said, queued.images), { surface: null, client: null, task: queued.task });
                continue;
            }
            if (typeof queued !== "string" && queued.origin) lastOrigin = queued.origin;
            const images = typeof queued === "string" ? undefined : queued.images;
            pushed(() => deps.pushUser?.(messages, text, images), { surface: lastOrigin?.surface ?? null, client: clientOf(lastOrigin) });
        }
        // A CANCEL_RUN mid-generation aborts the in-flight fetch, which REJECTS here — convert that to a
        // clean cancel (don't propagate as a run error), same as the boundary check. Re-throw a real error.
        let msg;
        deps.emitTurn?.({ step });   // the call is going out NOW — the only stamp for "the model started"
        try { msg = await deps.callModel(messages, { tools, step, ...(waited ? { after: waited } : {}) }); }
        catch (e) { if (signal?.aborted) return cancelled(step - 1); throw e; }
        waited = undefined;
        turnReturnedAt = Date.now();
        if (signal?.aborted) return cancelled(step - 1);
        if (msg.usage) { const u = usageTokens(msg.usage); modelCalls++; if (u.prompt) promptLast = u.prompt; genTotal += u.completion; usages.push(msg.usage as TokenUsage); }
        if (!msg.tool_calls || !msg.tool_calls.length) {
            // Final-answer step: emit its usage (the run's peak context) + any reasoning so the sidebar's
            // gauge/think-section match the page-side loop even on a content-less final turn.
            if (msg.usage || msg.reasoning) deps.emit?.({ step, usage: msg.usage, reasoning: msg.reasoning });
            // Record the answer in history so a background-hosted RESUME continues WITH it in context
            // (mirrors the page loop). Harmless for a one-shot run — the messages array is then dropped.
            pushed(() => deps.pushAssistant(messages, { content: msg.content || "" }), { counted: countedFor(msg) });
            // Record the answer in the transcript too, so res.transcript is a complete turn (its actions
            // AND its reply) — otherwise a run reads as tool calls with no conclusion. Skip an empty answer.
            // SALVAGE: a thinking model can put its whole conclusion in the reasoning/thinking channel and
            // leave `content` empty (seen with gemma right after a vision step) — the loop would otherwise
            // return a blank answer even though the model "knew" it. Fall back to the reasoning text so the
            // caller gets the conclusion, not nothing.
            const reasoningText = typeof msg.reasoning === "string" ? msg.reasoning.trim() : "";
            const answer = (msg.content || "").trim() || reasoningText;
            if (answer) transcript.push({ assistant: answer });
            return { summary: answer, steps: step - 1, transcript, elements: [], tokenRenders };
        }
        // The step's prose (content), token usage, and the separate reasoning channel ride one emit
        // (or a usage/reasoning-only emit when there's no prose — a model that thinks in reasoning_content
        // and leaves content empty while tool-calling). `thought` = the assistant's prose; `reasoning` =
        // its thinking (rendered as a collapsible think section, distinct from the prose).
        const thought = (msg.content || "").trim();
        if (thought || msg.usage || msg.reasoning) {
            if (thought) transcript.push({ thought });
            deps.emit?.({ step, thought: thought || undefined, reasoning: msg.reasoning, usage: msg.usage });
        }
        pushed(() => deps.pushAssistant(messages, msg), { counted: countedFor(msg) });

        const pendingImages: { image: string; label: string }[] = [];   // inline vision — injected after the step
        let stopRun = false;   // a gate resolved as CANCELLED (Stop) → exit after this step, even if the signal never aborted
        for (const call of msg.tool_calls) {
            const meta = byName.get(call.name);
            let args = (call.arguments || {}) as Record<string, unknown>;
            const s = ++seq;
            let gateWhy: string | undefined;   // why the gate asked (a policy that covered this call is gone), told to the model with the result
            lastToolMs = undefined; lastApproveMs = undefined; lastDispatchMs = undefined; stoppedMidCall = false;   // this step's own measurements, never the previous step's
            // A PENDING step shows a pretty In from the moment it starts, not raw JSON args. This used to be
            // gated on `stream`, on the reasoning that only a streaming run leaves the row on screen long
            // enough to matter — which confused two different clocks. Streaming is about how the MODEL's
            // output arrives; how long a TOOL sits pending is about the tool, and a python call pays a
            // multi-second cold start before a line of it runs either way. So it is asked for whenever the
            // host can answer (the gated path also does this via approve; this covers auto-approved calls).
            let preIn = deps.renderFor ? await preRender(deps.renderFor, call.name, args) : undefined;
            // The In a page-side render drew (an element's label, its text) is stored and exported like the Out.
            if (preIn && deps.scrubStored) {
                try { preIn = await deps.scrubStored(preIn); }
                catch { preIn = undefined; }
            }
            deps.emit?.({ step, seq: s, pending: true, tool: call.name, arguments: args, renderIn: preIn });   // in-flight START
            // Live tool-output fan for THIS call (opt-in `stream`): a delta emit carries only { step, seq,
            // streamOutput } so the reducer patches the pending row additively; the DONE below supersedes it.
            // Its head is the model's cut, for a tool that has one, so the part the model read stays in view.
            const cut = call.name === "exec" || call.name === "python_exec" ? resolveOutputCap(call.name, args.maxChars, args.maxCharsReason).cap : 0;
            const fan = makeStreamFan(opts.stream, (out, marks) => deps.emit?.({ step, seq: s, streamOutput: deps.scrubText ? deps.scrubText(out, true) : out, streamMarks: marks }), panelHead(cut));
            let result: string, approval: Approval | undefined;
            let tr: ToolRunResult | undefined;   // the full result — its render slots ride the DONE emit
            if (stopRun || signal?.aborted) {
                // Stopped by an earlier call of this same message: the rest are answered, since every call needs a
                // result, and none of them runs.
                approval = "cancelled";
                result = CANCELLED_RESULT;
            } else if (!meta) {
                result = `Error: no tool named "${call.name}".`;
            } else if (typeof call.arguments === "string" && call.arguments) {
                // Arguments that are not JSON: a call cut off mid-stream, or fragments that stopped being JSON (a server
                // whose parser saw a parameter written twice). Never run on a guess; the model is told and can call again.
                result = `Error: the arguments of this "${call.name}" call did not arrive as complete JSON, so it did not run. Call it again.`;
            } else if (deps.unrunnable?.(call.name, args)) {
                // Nothing to ask about: the host has nowhere to run it (a page tool with no page), so no gate opens.
                result = deps.unrunnable(call.name, args)!;
            } else if (meta.capabilities?.includes("meta")) {
                // Self-introspection (chat_metadata): the LOOP answers it — it holds the live token counts
                // and message list, so the numbers are accurate on both the page and background paths with no
                // extra plumbing. Never gated, never delegated to runTool (it only reads its own run's state).
                const cm = deps.chatMeta ? await deps.chatMeta() : null;
                result = formatChatMeta(cm, { promptLast, genTotal, calls: modelCalls, sub: deps.subcallTokens?.() }, runStats(usages), messages, tools, lastOrigin);
            } else if (meta.requiresApproval) {
                // Read-only try FIRST: the mediated interpreter can't mutate, so if the call is in its
                // dialect it's already run safely — auto-approve with its result, no gate, no runTool.
                // A throw in any step that only DECIDES (the read-only try, auto-approve, the precheck) falls through to
                // the gate: the person is asked, which is never less safe than the step that threw.
                let ro: ToolRunResult | null = null;
                // The try is a DISPATCH like runTool's: its own clock, so a step it answers records `toolMs` as every other
                // approval does. Kept only when the try answered (a refused one is timed by the runTool that follows).
                const roT0 = Date.now();
                if (turnReturnedAt != null) lastDispatchMs = Math.max(0, roT0 - turnReturnedAt);
                try {
                    const r = deps.tryReadonly ? await orStopped(deps.tryReadonly(call.name, args, fan ?? undefined, { seq: s, step })) : null;
                    // Stopped mid-try: its lines so far stay (they ran). An exec survey's host stops its interpreter
                    // (readonly-exec.md); a Python cell's sandbox is not told, so it is not said to have stopped.
                    if (r === STOPPED) { stoppedMidCall = true; ro = { result: call.name === "exec" ? STOPPED_SURVEY : STOPPED_RUNNING }; }
                    else ro = r ? withText(r) : null;
                }
                catch (e) { threw(call.name, "readonly", e); ro = null; }
                if (ro) lastToolMs = Date.now() - roT0; else lastDispatchMs = undefined;
                // A refused try leaves nothing behind, and lines it streamed are something (docs/dev/readonly-exec.md).
                if (!ro) fan?.discard();
                let autoRaw: AutoApproval = null;
                try { autoRaw = ro ? null : ((await deps.autoApprove?.(call.name, args)) || null); }
                catch (e) { threw(call.name, "auto-approve", e); autoRaw = null; }
                // autoApprove may return the bare provenance OR { approval, reused } (grants it reused).
                const auto: { approval: Approval; reused?: import("../contract").ReusedGrant[]; refused?: string } | null = autoRaw ? (typeof autoRaw === "string" ? { approval: autoRaw, reused: undefined } : autoRaw) : null;
                if (ro) {
                    approval = call.name === "python_exec" ? "sandbox" : "readonly";   // a Python cell ran inside the dialect, in the sandbox
                    tr = ro; result = ro.result;   // the interpreter already produced the result
                } else if (auto?.refused) {
                    // A POLICY refused it (sw-policies.ts): no card, and runTool is never called. The model is told which
                    // policy, so it can stop trying rather than rephrase.
                    approval = "denied";
                    result = auto.refused;
                } else if (auto) {
                    approval = auto.approval;
                    tr = await runTool(call.name, args, fan?.push, step, s); result = tr.result;   // trusted auto-approve → execute
                    if (auto.reused?.length) tr = { ...tr, reused: [...(tr.reused || []), ...auto.reused] };   // surface the reused grants
                } else if (deps.precheck && (result = await precheckText(call.name, args))) {
                    // Doomed-action skip: a side-effect-free precheck (click/type target resolution) found
                    // the action can only fail (no element / stale @pt / bad selector), so return that error
                    // WITHOUT gating — approving something that will just fail is pointless friction. It
                    // never ran; the "skipped" provenance tells the UI why there was no prompt. `result` set above.
                    approval = "skipped";
                } else if (opts.unattended) {
                    // Unattended run: nothing auto-approved it and there's no human to ask, so REFUSE (never
                    // prompt) and steer to read-only. Mirrors the page loop; same clean message on both paths.
                    approval = "denied";
                    result = UNATTENDED_REFUSAL;
                } else {
                    // The gate's own duration. It is the HUMAN's time, not the machine's, and leaving it out of
                    // the picture entirely made a step that waited two minutes for a click look identical to
                    // one that ran instantly.
                    const gateT0 = Date.now();
                    // A gate that THREW decided nothing: the call does not run, and the model reads why.
                    let rawDecision: ApprovalDecision | undefined, gateErr: { e: unknown } | undefined;
                    let askWhy: import("../contract").AskWhy | undefined;
                    try { askWhy = deps.askWhy?.(call.name, args); } catch (e) { threw(call.name, "auto-approve", e); }
                    try { rawDecision = await deps.approve({ tool: call.name, arguments: args, seq: s, step, ...(askWhy ? { askWhy } : {}) }); }
                    catch (e) { threw(call.name, "approve", e); gateErr = { e }; }
                    lastApproveMs = Date.now() - gateT0;
                    if (gateErr) {
                        result = toolThrewResult(call.name, gateErr.e);
                    } else {
                        gateWhy = askWhy?.detail;   // read by the model after the call (below)
                        // A PERSON decided at the gate, so the gap before the next call is theirs — unless the decision
                        // came through the external channel (a harness, an orchestrator): that is code, in
                        // milliseconds, and there is no honest label for it, so it adds none.
                        if (!(typeof rawDecision === "object" && (rawDecision?.source === "external" || rawDecision?.source === "policy" || rawDecision?.source === "worker"))) waited = "human";
                        const d = normalize(rawDecision as ApprovalDecision, args);
                        // CANCELLED while the gate was open (Stop pressed) — two channels, either suffices:
                        // `signal.aborted` (CANCEL_RUN aborted the run's controller) OR `d.cancelled` (CANCEL_RUN
                        // resolved this gate with a cancellation decision). The SECOND is essential when the
                        // controller is GONE (an evicted/re-adopted run): aborting can't reach the loop, so without
                        // it the gate would resolve to a plain `false` → read as a DENY → the loop steps on forever
                        // ("auto-denied + can't Stop", the reported bug). Store a generic, non-accusatory result —
                        // NOT "denied" — and set `stopRun` so the loop EXITS after this step's DONE even if the
                        // signal never aborted (the top-of-step signal check alone wouldn't catch the no-controller
                        // case). The DONE emit below clears the approve/deny buttons on every surface.
                        if (signal?.aborted || d.cancelled) {
                            approval = "cancelled";
                            result = CANCELLED_RESULT;
                            stopRun = true;
                        } else {
                            if (!d.approved) {
                                approval = "denied";
                                // Attribute the denial accurately: a human in a browser surface, or an external
                                // approver (the __mlApprovals IPC channel — an orchestrator / policy driver).
                                const who = d.source === "external" ? "an external approver" : d.source === "policy" ? "a policy the person set while the card was showing" : d.source === "worker" ? "the extension, before the person answered" : "the user";
                                result = d.feedback
                                    ? `Denied by ${who}: ${d.feedback}\nDo not retry this exact call unchanged; address the feedback or try another approach.`
                                    : `Denied by ${who}. Do not retry this exact call; try another approach.`;
                                // NB: runTool is NOT called — the security invariant.
                            } else {
                                approval = d.source === "policy" ? "consented" : "user";
                                args = d.arguments;                                   // possibly gate-edited
                                // A person saw the card (a policy or the external channel did not): what only a card can
                                // grant, a python_exec cell's JavaScript bridges (bridge-names.ts), rides on this.
                                const person = d.source !== "policy" && d.source !== "external";
                                tr = await runTool(call.name, args, fan?.push, step, s, person); result = tr.result;   // EXECUTE ONLY AFTER APPROVE
                            }
                        }
                    }
                }
            } else {
                tr = await runTool(call.name, args, fan?.push, step, s); result = tr.result;   // non-approval tool
            }
            fan?.done();   // the tool finished — stop any trailing live emit; the DONE below carries the full result
            if (stoppedMidCall) stopRun = true;
            result = String(result);
            if (gateWhy && approval !== "cancelled") result += `\n${gateWhy}`;
            let redactions: RedactionCut[] | undefined;
            if (deps.forModel) {
                try {
                    const r = await deps.forModel(call.name, result, tr?.redactions);
                    if (typeof r === "string") result = r;
                    else { result = String(r.text); if (r.redactions?.length) redactions = r.redactions; }
                }
                catch { result = `Error: the "${call.name}" call's result could not be checked before you read it, so it is withheld.`; }
            }
            // What the run keeps beside the result crosses the same scrub, or the panel, the exports and a pointer
            // would hold what the model was kept from.
            if (tr?.renderOut && deps.scrubStored) {
                try { tr = { ...tr, renderOut: await deps.scrubStored(tr.renderOut) }; }
                catch { tr = { ...tr, renderOut: undefined }; }
            }
            if (tr?.renderIn && deps.scrubStored) {
                try { tr = { ...tr, renderIn: await deps.scrubStored(tr.renderIn) }; }
                catch { tr = { ...tr, renderIn: undefined }; }
            }
            // The step's ml.sh spans (argv, held file names) are stored and exported too.
            if (tr?.shCalls && deps.scrubStored) {
                try { tr = { ...tr, shCalls: await deps.scrubStored(tr.shCalls) }; }
                catch { tr = { ...tr, shCalls: undefined }; }
            }
            const entry: AgentTranscriptEntry = { tool: call.name, arguments: args, result };
            // Real result nodes ride the transcript ENTRY too (page-side only — undefined for the delegated
            // path). They reach the caller's res.transcript / onStep, never the model.
            if (tr?.elements && tr.elements.length) entry.elements = tr.elements as AgentTranscriptEntry["elements"];
            transcript.push(entry);
            // Tool token: surface an `@tool:<id>` line ONLY when this step has a rich render (renderIn/renderOut —
            // OPT-IN: the model asks for a token by setting `token: true` on a call whose output it intends to
            // CITE (exec/python_exec/look/locate/fetch_url expose the param). So exploratory/intermediate steps —
            // and inspection tools (describeElement/sampleText/…) that never expose the param — produce none,
            // keeping the model from being spammed with tokens it won't use. NOT on a FAILED call either: a token
            // pointing at "not a valid selector" is pointless; the model should fix + retry. Deterministic id so
            // the answer/final-text renderer re-derives it from `seq`.
            // A token points at a REAL, usable output — so never mint one for a call that didn't produce one:
            //  · BLOCKED — the gate was denied / cancelled / skipped, so the tool never ran (no output at all).
            //  · ERRORED — it ran but failed: an `Error:`/`Denied` string, OR (robust to any prefix, e.g. a
            //    ">1 table matched" note the python tool prepends) the python render's own `error` flag.
            const blocked = approval === "denied" || approval === "cancelled" || approval === "skipped";
            // Match the error marker at a LINE start, not just string start — `exec` prepends any `console.log`
            // output (`console:\n…\n\nError: …`) and `python_exec` can prepend a table note, so `^Error:` alone
            // A RETRY's link to what it revises — resolved HERE, BEFORE this step mints its own pointer,
            // because a tool-NAME alias (`@tool:python_exec`) means "the latest call of that tool" and this
            // call is about to become it. Resolved after the mint, every retry diffs against ITSELF and
            // reports no change — a wrong answer that looks like a working feature.
            const revision = revisionOf(args);
            // misses a logged-then-failed call. Biasing toward "failed" is the safe direction: a false positive
            // just withholds a token (degrades to plain prose); a false negative would cite an ERROR as an answer.
            // A `cite` (a tail of a running task) is a builtin the worker ran, asking that its snapshot be named: honoured
            // only for one (WORKER_BUILTINS), so a site's, a remote or a delegated page tool cannot ask it (the run host
            // also drops it off any envelope the worker did not make). Its text is the PROGRAM's output, where an
            // `Error:` line is data (a CLI's own message beside a sign-in link), so the text test below does not withhold it.
            const cite = typeof tr?.cite === "string" && tr.cite && WORKER_BUILTINS.has(call.name) && !meta?.remote ? tr.cite : undefined;
            const failed = blocked || stoppedMidCall
                || (!cite && /(^|\n)(Error:|Denied|Python error:)/.test(result))
                || (tr?.renderOut?.type === "python-out" && !!tr.renderOut.error);
            // `token` is either `true` (opt in) or a SHORT LABEL the model writes for itself — a string is both
            // the opt-in and the name, so naming a pointer costs no extra field.
            const rawToken = (args as Record<string, unknown>)?.token;
            const wantsToken = rawToken === true || (typeof rawToken === "string" && !!rawToken.trim());
            const label = cleanLabel(rawToken);
            // Mint a stable id onto EVERY non-failed citable step (when the feature's on) and CARRY it on the step
            // — the answer renderer matches this stored id EXACTLY (never re-derives runHash:seq, which could
            // resolve a citation to the WRONG step). The id is INVISIBLE to the model unless it opted IN
            // (`token: true`): only then is the `@tool:` line appended to what the model sees (`forModel`), so it
            // isn't spammed with ids on every intermediate call. Nothing is EVER auto-surfaced from a minted id:
            // an output reaches the answer only if the model explicitly cites it (inline or via `answer`).
            // Citable = a builtin whose output is worth citing (minted so the model CAN cite it), OR ANY call the
            // model explicitly opted into (`token: true` — e.g. a custom tool that has no param but whose output
            // the model wants to cite). Never a failed call (nothing to cite).
            // `dereference` is never citable: it produces no new data, only a VIEW of a pointer that already
            // exists, so minting one would clutter the store with self-referential handles. It also has its own
            // `token` PARAMETER — the pointer being read — which would otherwise be misread here as a label.
            // A REMOTE tool is citable too, and by DECLARATION rather than by name: its name is generated from
            // the server's own bundle, so it can never be in a hardcoded list — and its schema comes from the
            // server, so it has no `token` parameter for the model to opt in with either. Which would leave
            // the one kind of output pointers most exist for — large, expensive to reproduce, fetched from
            // off the machine — as the only kind that can never become one.
            const citable = call.name !== DEREF_TOOL && (CITABLE_TOOLS.has(call.name) || !!meta?.remote || wantsToken || typeof tr?.textValue === "string" || !!cite) && !failed;
            // Seed the id from the GLOBAL seq (base + per-turn) so a multi-turn run never mints a colliding id
            // (turn 2's step 1 vs turn 1's step 1) that a citation would then resolve to the wrong, earlier step.
            // A PIPED dereference mints its own id (mintView) and has already registered it — carry that one
            // rather than minting a second, so the step the answer resolves to is the step that produced it.
            const mintedView = mintedViews.get(s);
            let heldChars: number | undefined;   // what the pointer holds past the model's copy, when it holds more
            // A cited result byte-identical to the LAST one cited under its key (a model polling a task's tail that has not
            // moved) reuses that pointer: nothing new in the store, the same line shown.
            const reused = !mintedView && cite && opts.toolTokens && opts.runHash ? lastCited(tokenStore, call.name, cite, result) : undefined;
            let tokenId = mintedView ?? reused
                ?? ((opts.toolTokens && opts.runHash && citable) ? toolToken(opts.runHash, (opts.seqBase ?? 0) + s) : undefined);
            if (reused) {
                if (typeof tr?.textChars === "number" && tr.textChars > result.length) heldChars = tr.textChars;
                if (!tokenRenders.some((r) => r.id === reused)) tokenRenders.push({ id: reused, tool: call.name, render: tr?.renderOut, result });
            }
            // The pointer carries the value's TYPE, taken from the render descriptor the step already produced —
            // so `dereference … | keys` on a DataFrame means its COLUMNS, without re-parsing a rendered grid.
            // A minted VIEW was already stored by mintView, with the label and kind that describe the
            // reduction. Re-noting it here would overwrite that with the dereference step's own result.
            // The render descriptor is the tool host's data (a page's envelope can carry any shape): a pointer that
            // cannot be described from it is not minted, and the step keeps its result (`threw`, phase "run").
            if (tokenId && !mintedView && !reused) try {
                const r = tr?.renderOut;
                const df = r?.type === "python-out" ? r.df : undefined;
                // Described through tableOf, so a POINTER to a table carries the same pandas surface a fetched
                // one does (`shape`, `dtypes`) rather than a bare grid — `dereference` and `ml.fetch` then hand
                // back the same kind of object, which is the whole point of there being one table type.
                // How a delimited body was split travels with it: a stored value is re-read the same way, so pandas
                // cannot disagree with the preview the model was shown.
                const tbl = df ? tableOf(df.columns, df.rows, df.rowCount)
                    : r?.type === "table" ? { ...tableOf(r.columns, r.rows, r.rowCount), ...(r.delimiter ? { delimiter: r.delimiter } : {}), ...(r.headerless ? { headerless: true } : {}) } : undefined;
                // The WHOLE table, when the render is a preview of one the store holds: the pointer names it, so the
                // run holds it.
                // Or the whole TEXT a clipped result was cut from (fetch_url past its preview), which the host passes only
                // for a tool the worker ran itself.
                const value = (r?.type === "table" ? r.value : df?.value) ?? (!tbl && typeof tr?.textValue === "string" ? tr.textValue : undefined);
                if (value) opts.claimValue?.(value);
                const looksJson = /^\s*[[{]/.test(result);
                const kind: TokenKind = tbl ? "table"
                    // A python_exec that drew a figure is an IMAGE pointer too: typed text, a listing called it "text 40
                    // chars" and nothing told the model there was a picture to `look` at.
                    : (r?.type === "image" || r?.type === "look" || (r?.type === "python-out" && r.image)) ? "image"
                    : (r?.type === "code" || r?.type === "python-in") ? "code"
                    : looksJson ? "json" : "text";
                // Store the FULLER capture beside the model-facing one. `result` is already clipped to the
                // model's context budget, so a pointer holding only that would hand back exactly what the model
                // already has — useless. The render descriptor kept far more (UI_OUT_CAP), and reaching THAT is
                // the main reason to dereference at all.
                // `capture` when the panel's copy dropped a middle part: the pointer keeps one contiguous piece (contract-render.ts).
                // An exec that printed nothing and RETURNED a long value has only `value`: without it, a cut return value
                // got a pointer holding exactly the clipped part the model already had, and no note saying it was cut.
                const fuller = (r?.type === "python-out" || r?.type === "exec-out") ? (r.capture ?? r.stdout ?? (r.type === "exec-out" ? r.value : undefined)) : undefined;
                const full = fuller && fuller.length > result.length ? fuller : undefined;
                if (full) heldChars = full.length;
                // A stored whole (fetch_url past its preview, a cut `task tail`) is not in the render capture, so its own length is what the cut line names.
                if (!tbl && value && value === tr?.textValue && typeof tr.textChars === "number" && tr.textChars > result.length) heldChars = Math.max(heldChars ?? 0, tr.textChars);
                // Carry the typed PAYLOADS too, not just the kind — an image pointer with no image is what
                // `look` would resolve to, and a `latex` cast needs the symbolic string.
                const image = tr?.image
                    ?? (r?.type === "image" ? r.src : r?.type === "look" ? r.image : r?.type === "python-out" ? r.image : undefined);
                const latex = r?.type === "python-out" && r.latex && r.value != null ? String(r.value) : undefined;
                tokenStore.note({ id: tokenId, tool: call.name, kind, out: result, ...(full ? { full } : {}), ...(image ? { image } : {}), ...(latex ? { latex } : {}), ...(label ? { label } : {}), ...(cite ? { citeKey: cite } : {}), in: JSON.stringify(args), t: Date.now(), step, seq: (opts.seqBase ?? 0) + s, ...(tbl ? { table: tbl } : {}), ...(value ? { value } : {}) });
                tokenRenders.push({ id: tokenId, tool: call.name, render: tr?.renderOut, result });   // → res.outputs (only if CITED)
            } catch (e) {
                threw(call.name, "run", e);
                tokenId = undefined; heldChars = undefined;
            }
            // Not for a minted view: mintView appended its own line explaining what the reduction is, and
            // `dereference`'s `token` PARAMETER is the pointer being READ, so `wantsToken` is true for every
            // call — which would staple a second, contradictory citation instruction onto the same result.
            const embedLine = (tokenId && (wantsToken || !!cite) && !mintedView)
                ? `\n\n[output token @tool:${tokenId} — EMBED this exact output in your final answer with image syntax: ![label](@tool:${tokenId}:out) (use ":in" for the call/code). It expands in place; don't retype it.]`
                : "";
            // A CUT copy says where the rest is, on the result itself (`cutNote`).
            const cutLine = tokenId && !mintedView && heldChars ? cutNote(tokenId, heldChars) : "";
            // The step budget, said on the last result of a step once few are left: the cap is read live (a handle or
            // Continue can raise it mid-run), so a number in the system prompt would go stale.
            const left = maxSteps() - step;
            const budgetLine = call === msg.tool_calls[msg.tool_calls.length - 1] && left > 0 && left <= 2
                ? `\n[${left} step${left === 1 ? "" : "s"} left this turn: answer before it runs out, or say what is left undone.]`
                : "";
            const appended = `${cutLine}${embedLine}${budgetLine}`;
            const forModel = `${result}${appended && deps.scrubText ? deps.scrubText(appended, false) : appended}`;
            // The DONE event carries the clean `result` for the pretty Out AND — when a token line was appended —
            // `modelResult` (what the model ACTUALLY saw), so the log's raw view stays complete (the AGENTS rule).
            // Folded onto the In render — the slot that already shows the code, since a diff of it belongs
            // beside it and not in a block of its own.
            const renderInWithDiff = revision && tr?.renderIn && (tr.renderIn.type === "code" || tr.renderIn.type === "python-in")
                ? { ...tr.renderIn, revision } : tr?.renderIn;
            // The cell's recorded facts, after everything above has decided: a recorder that throws leaves the step without them.
            let cell: import("./cell-facts").CellFacts | undefined;
            if (deps.cellFacts && (call.name === "exec" || call.name === "python_exec")) {
                try { cell = await deps.cellFacts(call.name, s, approval); } catch { cell = undefined; }
            }
            deps.emit?.({ step, seq: s, tool: call.name, arguments: args, result, ...(tokenId ? { token: tokenId } : {}), ...(forModel !== result ? { modelResult: forModel } : {}), approval, renderIn: renderInWithDiff, renderOut: tr?.renderOut, feedback: tr?.feedback, elements: tr?.elements, reused: tr?.reused, ...(lastToolMs != null ? { toolMs: lastToolMs } : {}), ...(lastApproveMs != null ? { approveMs: lastApproveMs } : {}), ...(lastDispatchMs ? { dispatchMs: lastDispatchMs } : {}), ...(tr?.remoteMs ? { remoteMs: tr.remoteMs } : {}), ...(tr?.shCalls?.length ? { shCalls: tr.shCalls } : {}), ...(redactions ? { redactions } : {}), ...(tr?.strippedInside ? { strippedInside: tr.strippedInside } : {}), ...(cell ? { cell } : {}) });   // DONE (patches the START)
            pushed(() => deps.pushToolResult(messages, call, forModel), { seq: s, tool: call.name, truncated: cutBeforeModel(tr?.renderOut) });
            if (tr?.image) pendingImages.push({ image: tr.image, label: tr.imageLabel || "screenshot" });
            // Multiple images from one call (look's overlay + no-overlay) → each becomes its own inline image.
            if (tr?.images) for (const im of tr.images) pendingImages.push({ image: im.image, label: im.label || "screenshot" });
        }
        // A gate was CANCELLED this step (Stop) — exit now as cancelled, even if the AbortSignal never fired
        // (the no-controller case the top-of-step check can't catch). The cancelled step's DONE already emitted.
        if (signal?.aborted || stopRun) return cancelled(step);
        // Inline vision: hand any screenshots this step captured to the model as a user turn, so the
        // next step reasons over the real pixels (the native `look` path; a text-only driver omits the dep).
        if (pendingImages.length) pushed(() => deps.pushToolImages?.(messages, pendingImages), {});
    }
    return { summary: `Stopped at the ${maxSteps()}-step cap without finishing.`, steps: maxSteps(), transcript, elements: [], hitCap: true, tokenRenders };
}
