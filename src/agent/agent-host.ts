// Design A — the BACKGROUND agent host. Assembles the world-agnostic loop (runAgentLoop, agent-loop.ts)
// with the format-neutral message builders + the TRUSTED auto-approve decision, leaving the truly
// chrome-specific capabilities injected: the model call (background fetchLLM), tool delegation to the
// page (RUN_TOOL_IN_PAGE — run-delegation.ts on the page side), the approval gate (the sidebar), and
// the debug emitter (agent-step fan-out). background.ts provides those; this module is chrome/DOM-free
// so the assembly + message handling unit-test standalone (dist/agent-host.js).
//
// Why the auto-approve lives HERE (trusted) and not in the injected delegateTool: `autoApprovePython`
// is the decision that lets a privileged python_exec SKIP the human gate. It must be made where the
// page can't forge it — the whole point of design A. So the host makes it; the page only ever EXECUTES
// what the host already decided to run.  (exec's read-only fast-path is deliberately NOT here — exec is
// page-context, so a forged "it's read-only" gains nothing the page couldn't already do; it stays a
// page-side concern of the delegated exec path. See principle-adding-a-privileged-tool.)
import type { InFlightCall } from "./cut-call";
import type { NeutralMessage, ToolCall } from "../contract/contract-chat";
import type { AgentResult, ApprovalDecision } from "../contract/contract-agent";
import type { DerefRead } from "../pointers/token-pipe";
import type { PipeLimits } from "../pointers/text-pipe";
import { runAgentLoop, shotTurnMessage } from "./agent-loop";
import type { ToolMeta, AgentLoopDeps, ToolRunResult, LiveOutput } from "./agent-loop";
import { autoApprovePython } from "./auto-approve";
import { firstUserTurn } from "./run-assembly";
import { externalSheetIds } from "../dom/dom";
import { isSelfSourceUrl } from "./self-source";
import { BUILD_INFO } from "../build-info.gen";

/** The run's resolved setup, sent from ml.agent's START_RUN shim. The system prompt is built PAGE-SIDE
 *  (it needs page context + the vision/answer/compute clauses + the toolset), so the background receives
 *  it ready-made; the tools are serializable descriptors only (their run() stays on the page). */
export interface RunAgentConfig {
    task: string;
    systemPrompt: string;
    /** the page's context, at the front of a FRESH run's first user message (`firstUserTurn`); a resume has it already */
    pageContext?: string;
    tools: ToolMeta[];
    model?: string | null;
    think?: boolean | null;
    maxSteps?: number;
    autoApprovePython?: boolean;   // the trusted config flag, read background-side
    autoApproveSelfSource?: boolean;       // default on: auto-approve an uncredentialed read of the agent's OWN repo source
    unattended?: boolean;          // headless run: refuse any call that reaches the human gate (see ml.agent's `unattended`)
    toolTokens?: boolean;          // surface `@tool:<id>` on rich tool results (see ml.agent's `toolTokens`)
    stream?: boolean;              // opt-in live streaming: the model's thinking AND each tool's live output (ctx.stream)
    runId?: string;                // the run's hash — seeds the deterministic tool-token ids
    seqBase?: number;              // per-turn seq offset so a multi-turn run mints globally-unique token ids (see AgentLoopOptions.seqBase)
    tokenStore?: import("../pointers/token-pipe").TokenStore;
    labelMatch?: import("../contract").LexicalMetric;   // which lexical metric ranks a near-miss on a pointer label   // the SESSION's `@tool:` pointer store, so pointers span a handle's turns
    after?: "human";               // this turn's first request follows a person (a follow-up, Continue, Retry) — see AgentLoopOptions.after
    resumeMessages?: NeutralMessage[];   // RESUME: continue this prior history (+ `task` as a new user turn) instead of a fresh system+task
    origin?: import("../contract/contract-run").PromptOrigin | null;   // where this turn's prompt was typed: stamped on the task's `meta` and what `chat_metadata` reports until a steer says otherwise
    images?: string[];   // native-vision composer attachments (data URLs) → attached to THIS turn's user message. The OCR fallback for a text-only driver already folded into `task` page-side.
}

export interface RunAgentHostDeps {
    // One model turn (background fetchLLM) → a normalized assistant message.
    callModel(
        messages: NeutralMessage[],
        opts: { tools: ToolMeta[]; model?: string | null; think?: boolean | null; step: number; after?: "human" | "tool" },
    ): Promise<{ content?: string | null; tool_calls?: ToolCall[]; usage?: unknown; reasoning?: unknown }>;
    // Delegate a tool call to the page (RUN_TOOL_IN_PAGE) → its serializable result string. Reached for
    // a requiresApproval tool ONLY after the gate — the untrusted execution point.
    // `onStream` (opt-in streaming) is forwarded to the PAGE tool as its ctx.stream, so live output
    // (console.log / print) streams back while the delegated tool runs. Omitted → no live output.
    /** `call.person`: a person approved the call on its card; trusted only where the loop is the worker's own (sw-run-host.ts). */
    delegateTool(name: string, args: Record<string, unknown>, onStream?: (text: string, ts?: number) => void, call?: { seq: number; step: number; person?: boolean }): Promise<ToolRunResult>;
    /** A step's result as the model may read it (agent-loop.ts `forModel`; sw-scrub.ts takes the config's secrets out). */
    forModel?: AgentLoopDeps["forModel"];
    /** The same crossing for a live output's view and the loop's appended lines (agent-loop.ts `scrubText`). */
    scrubText?: AgentLoopDeps["scrubText"];
    /** The same crossing for the Out render and a pointer's fuller capture (agent-loop.ts `scrubStored`). */
    scrubStored?: AgentLoopDeps["scrubStored"];
    /** What an exec or python_exec cell did, once its step is final (agent-loop.ts `cellFacts`). */
    cellFacts?: AgentLoopDeps["cellFacts"];
    // Self-introspection (chat_metadata): the run's model + its context window + capability list, from the
    // SW's caches. The loop supplies the token/message counts; this only adds the model facts. Optional.
    chatMeta?(): Promise<{ model: string | null; contextWindow: number | null; capabilities: string[] | null } | null>;
    // This turn's delegated vision sub-call tally (look/locate/verify's own calls) — accumulated background-
    // side from each delegated tool's envelope delta, so chat_metadata reports the real number here too.
    subcallTokens?: AgentLoopDeps["subcallTokens"];
    // Read-only try (exec only): page-delegated attempt via the mediated interpreter. A non-null result
    // means it ran safely (no mutation) → skip the gate. Wired only when autoApproveReadonly is on.
    tryReadonly?(name: string, args: Record<string, unknown>, live?: LiveOutput, call?: { seq: number; step: number }): Promise<ToolRunResult | null>;
    /** Receives this run's pointer resolver at start, so the host can answer a page-side `ml.dereference`
     *  (the loop, and the store, live here; the tool runs in the page). See background's derefByRun. */
    tokenSink?(resolve: (ref: string, pipe?: string | string[], limits?: PipeLimits, mask?: (v: import("../pointers/token-pipe").TokenValue) => import("../pointers/token-pipe").TokenValue) => DerefRead): void;
    /** Receives the run's context snapshot function (agent-loop.ts `contextSink`), for `ml.current` in a read-only
     *  survey evaluated in the worker (sw-readonly.ts). */
    contextSink?(snapshot: (extra?: { model?: string | null; log?: readonly import("../log/run-log").RunLogEvent[] }) => import("./current-context").CurrentSnapshot): void;
    /** Hold a stored value for this run's session (the value store; see AgentLoopOptions.claimValue). */
    claimValue?(key: string): void;
    /** The whole of a stored text this run holds (see AgentLoopOptions.readText). */
    readText?(key: string): Promise<string>;
    /** Draw pages of a stored PDF this run holds (see AgentLoopOptions.renderPages). */
    renderPages?(key: string, pages: number[]): Promise<({ image: string } | { failed: string })[]>;
    // Pre-run In render for a PENDING step (streaming runs) — the page computes the tool's In descriptor
    // without running it, so a watched streaming step shows a pretty In, not raw JSON args.
    renderFor?: AgentLoopDeps["renderFor"];
    precheck?(name: string, args: Record<string, unknown>): Promise<string | null>;   // doomed-action skip (click/type)
    unrunnable?(name: string, args: Record<string, unknown>): string | null;   // a call the host cannot run at all (a page tool with no tab): answered, never gated
    /** A tool's dispatch threw and the loop turned it into an error result (agent-loop.ts `toolThrew`): the host records it. */
    toolThrew?: AgentLoopDeps["toolThrew"];
    // The approval gate — the sidebar, in design A (origin-authed; the decision never crosses the page).
    approve(req: { tool: string; arguments: Record<string, unknown>; seq?: number; step?: number; askWhy?: import("../contract").AskWhy }): Promise<ApprovalDecision>;
    /** Why a call that asks is asking, when a policy that used to allow it is gone (sw-policies.ts `lapsed`). */
    askWhy?(name: string, args: Record<string, unknown>): import("../contract").AskWhy | undefined;
    // Whether an external Google spreadsheet was already approved this run (trusted, background-side) —
    // lets a repeat python_exec on the same sheet skip the re-prompt without re-escalating.
    isSheetApproved?(id: string): boolean;
    // Cross-origin navigation consent: true → this `navigate` leaves the run's consented origins, so it must
    // GATE (a page can't silently send the agent to another site); false → same-site (or an already-consented
    // origin) → auto-approve. Trusted (background-decided from the tab's real origin), not page-forgeable.
    navNeedsConsent?(url: string): boolean;
    /** What the person's policies say about a navigate to `url`, judged as the `fetch` consumer in its interactive mode
     *  (sw-policies.ts `navigateFacts`), or undefined when none decides. A `deny` refuses it without a card, an `ask`
     *  always shows the card, an `allow` skips the card a cross-origin navigate would show. */
    navPolicy?(url: string): { decision: "allow" | "deny" | "ask"; label: string } | "unknown" | undefined;
    /** What the person's policies say of the click or type about to be gated (sw-policies.ts `actFacts`), judged on the element
     *  the page resolves for it: a `deny` refuses it without a card, an `allow` skips the card, an `ask` shows it. Undefined when
     *  none decides. */
    actPolicy?(tool: string, args: Record<string, unknown>): Promise<{ decision: "allow" | "deny" | "ask"; label: string; text?: string } | undefined>;
    /** What the worker says of a `change_setting` call before any card (docs/spec/MODEL_SETTINGS.md): `refused` when the
     *  key or value is refused, the key was declined earlier in the run, or a `deny` policy covers it; `allow` (the policy's
     *  label) when an `allow` frees an ordinary key's change; undefined when the person is asked. */
    settingPolicy?(args: Record<string, unknown>): Promise<{ refused: string } | { allow: string } | undefined>;
    /** The model's text when the run is held on a page a `deny` policy denies (sw/nav-arrival.ts): every call is refused
     *  with it, without a card; undefined when the run may act on its page. */
    arrivalRefused?(): string | undefined;
    // ml.fetch consent: true → this exact URL hasn't been approved on this tab yet → GATE; false → already
    // approved this session → auto-approve (no re-prompt). Trusted (background-side, per-URL), not forgeable.
    fetchNeedsConsent?(url: string): boolean;
    /** What the person's policies say about a fetch_url call (sw-policies.ts), or undefined when none decides. A `deny`
     *  refuses it without a card; an `allow` skips the card for an uncredentialed fetch only; an `ask` always shows the card. */
    fetchPolicy?(url: string, opts: { credentials: boolean; rendered: boolean }): { decision: "allow" | "deny" | "ask"; label: string } | "unknown" | undefined;
    // true → this UNCREDENTIALED fetch is same-origin as the run (its own / consented origins) → FREE (no
    // prompt), like a same-origin navigate: the page could fetch its own origin itself. Background-decided.
    fetchSameOrigin?(url: string): boolean;
    // true → `url` is the page the run's tab is on NOW → every mode is free, as-you included (the page already
    // holds it and can fetch its own URL with its own cookies). Prompt-only: FETCH_URL re-judges against the
    // sender's real frame URL.
    fetchIsCurrentPage?(url: string): boolean;
    // true → `url` is on the ORIGIN of the page the run's tab is on now → an as-you fetch of it is free, as navigating
    // there is (docs/spec/POLICIES.md, "One free tier"). Prompt-only: FETCH_URL re-judges against the sender's frame URL.
    fetchOnPageOrigin?(url: string): boolean;
    // true → the person approved a navigate to `url`'s origin this run, an as-you grant for that origin in every mode.
    // Prompt-only: the worker's fetch choke point reads the same grant (worker-tools.ts `grantRunOrigin`).
    fetchOriginGranted?(url: string): boolean;
    // Debug fan-out (agent-step events: the pending START then the DONE).
    emit?: AgentLoopDeps["emit"];
    // Debug fan-out for a model call being UNDERWAY (agent-turn).
    emitTurn?: AgentLoopDeps["emitTurn"];
    // Durable resume: called with the run's live message array at the step's thought and after each tool result is in it,
    // so the background can snapshot it to storage: a re-spawned SW (MV3 evicts ~30s idle) can then rehydrate an in-flight
    // run. Also at each call's START with `inFlight`, the call the run is on (cut-call.ts): a resume after a cut there
    // writes that call a result saying it may or may not have taken effect.
    checkpoint?(messages: NeutralMessage[], inFlight?: InFlightCall): void;
    // Mid-run steering (a.say() → INJECT_MESSAGE): the run's SW-side inbox, drained at each step boundary.
    drainInbox?: AgentLoopDeps["drainInbox"];
    signal?: AbortSignal | null;
}

/** The origin of `url` for a "reused a grant" note, or the URL itself when it has none. */
const originOf = (url: string): string => { try { return new URL(url).origin; } catch { return url; } };

/** Run one agent task in the background, delegating tool execution to the page. This is the design-A
 *  counterpart of the page-side ml.agent loop; both share runAgentLoop's gate-before-execute invariant. */
// Returns AgentResult WITHOUT `hash` (see runAgentLoop): the page-side ml.agent caller owns the
// run's hash (runHash) and stamps it onto the result it hands back — the background never mints one.
export function runBackgroundAgent(cfg: RunAgentConfig, deps: RunAgentHostDeps): Promise<{ result: Omit<AgentResult, "hash">; messages: NeutralMessage[] }> {
    // Format-neutral message plumbing — the background's fetchLLM (callModel) converts to the wire form
    // per API format, so the host only deals in NeutralMessage.
    // `built` retains the run's message array so the caller can persist the final history for a RESUME
    // (the loop mutates it in place). A resume seeds it with the prior turns + the new task; a fresh run
    // starts with system + task.
    let built: NeutralMessage[] = [];
    const buildMessages = (task: string): NeutralMessage[] => {
        // This turn's user message — carries native-vision composer images when present. Emitted only when
        // there's text OR an image (a.run() with no arg + no image runs over what say() already queued).
        const resume = !!cfg.resumeMessages?.length;
        const text = resume ? task || "" : firstUserTurn(task || "", cfg.pageContext);
        const userTurn = (text || cfg.images?.length)
            ? [{ role: "user", content: text, ...(cfg.images?.length ? { images: cfg.images } : {}) } as NeutralMessage] : [];
        built = resume && cfg.resumeMessages
            // Continue the handle's prior history. Ensure a system prompt heads it (an idle say() before the
            // first run() has none).
            ? [
                ...(cfg.resumeMessages[0]?.role === "system" ? [] : [{ role: "system", content: cfg.systemPrompt } as NeutralMessage]),
                ...cfg.resumeMessages,
                ...userTurn,
            ]
            : [{ role: "system", content: cfg.systemPrompt }, ...userTurn];
        return built;
    };
    const pushAssistant = (messages: NeutralMessage[], msg: { content?: string | null; tool_calls?: ToolCall[]; reasoning?: unknown }): void => {
        // The thinking rides only a turn that called tools: that is where a thinking-mode server wants it back.
        const reasoning = msg.tool_calls?.length && typeof msg.reasoning === "string" && msg.reasoning ? msg.reasoning : undefined;
        messages.push({ role: "assistant", content: msg.content || "", tool_calls: msg.tool_calls, ...(reasoning ? { reasoning } : {}) });
    };
    const pushToolResult = (messages: NeutralMessage[], call: ToolCall, result: string): void => {
        messages.push({ role: "tool", tool_call_id: call.id, content: result });
        // The call's result is in the history: the snapshot holds it, and no longer names the call in flight.
        deps.checkpoint?.(built);
    };
    // Inline vision: a tool RESULT can't carry an image, but a user turn can — so a native `look`
    // screenshot reaches the (vision-capable) driver model on its next turn. Mirrors the page loop.
    const pushToolImages = (messages: NeutralMessage[], images: { image: string; label: string }[]): void => {
        messages.push({
            role: "user",
            content: shotTurnMessage(images.map(p => p.label).join(", "), images.length),
            images: images.map(p => p.image),
        });
    };

    const loopDeps: AgentLoopDeps = {
        callModel: (messages, o) => deps.callModel(messages as NeutralMessage[], { tools: o.tools, model: cfg.model, think: cfg.think, step: o.step, ...(o.after ? { after: o.after } : {}) }),
        // Live tool output on the background path: `onStream` rides to the PAGE tool as its ctx.stream
        // (RUN_TOOL_IN_PAGE `stream` → the page posts PAGE_TOOL_STREAM chunks back, correlated by runId).
        runTool: (name, args, onStream, call) => deps.delegateTool(name, args, onStream, call),
        tryReadonly: deps.tryReadonly,
        forModel: deps.forModel,
        scrubText: deps.scrubText,
        scrubStored: deps.scrubStored,
        cellFacts: deps.cellFacts,
        renderFor: deps.renderFor,
        precheck: deps.precheck,
        unrunnable: deps.unrunnable,
        approve: deps.approve,
        askWhy: deps.askWhy,
        // Trusted auto-approve: only python_exec today; a tool not modelled here simply always asks
        // (friction, never less safety — see auto-approve.ts).
        autoApprove: (name, args) => {
            const held = deps.arrivalRefused?.();
            if (held) return { approval: "denied", refused: held };
            if (name === "python_exec") {
                const isApproved = deps.isSheetApproved || (() => false);
                const prov = autoApprovePython(args, { autoApprovePython: !!cfg.autoApprovePython }, isApproved);
                if (!prov) return null;
                // Parity with the page loop (injected.ts): surface which already-approved external sheet(s)
                // this call REUSED as a "reused a grant" note — else the background path silently drops it.
                const reusedSheets = externalSheetIds(args).filter(id => isApproved(id));
                return reusedSheets.length ? { approval: prov, reused: reusedSheets.map(id => ({ kind: "sheet" as const, detail: id })) } : prov;
            }
            // click and type: the `act` consumer. An `allow` row (or the self-approval list) skips the card; anything else asks as before.
            if (name === "click" || name === "type") {
                return (deps.actPolicy?.(name, args) ?? Promise.resolve(undefined)).then((pol) => {
                    if (pol?.decision === "deny") return { approval: "denied" as const, refused: pol.text ?? `Refused by the policy "${pol.label}", without asking: the ${name} was not made. Do not retry it; the person set this rule.` };
                    return pol?.decision === "allow" ? { approval: "consented" as const, reused: [{ kind: "policy" as const, detail: pol.label }] } : null;
                });
            }
            // change_setting: the `setting` consumer. Refused without a card, freed by an `allow` (ordinary keys only), or asked.
            if (name === "change_setting") {
                return (deps.settingPolicy?.(args) ?? Promise.resolve(undefined)).then((v) => {
                    if (v && "refused" in v) return { approval: "denied" as const, refused: v.refused };
                    return v ? { approval: "consented" as const, reused: [{ kind: "policy" as const, detail: v.allow }] } : null;
                });
            }
            // navigate: the interactive mode of a fetch as you (docs/spec/POLICIES.md, "Navigate is a fetch"). A POLICY first,
            // as for fetch_url: a `deny` wins over the free same-origin navigate, an `ask` shows the card. Then a cross-origin
            // nav that needs consent GATES, unless an `allow` covers it; same-site (or already-consented) auto-approves.
            if (name === "navigate") {
                const url = String((args as { url?: unknown }).url ?? "");
                const pol = deps.navPolicy?.(url);
                if (pol === "unknown") return null;
                if (pol?.decision === "deny") return { approval: "denied", refused: `Refused by the policy "${pol.label}", without asking. Do not navigate there; the person set this rule.` };
                if (pol?.decision === "ask") return null;
                if (!deps.navNeedsConsent?.(url)) return "same-origin";
                if (pol?.decision === "allow") return { approval: "consented", reused: [{ kind: "policy", detail: pol.label }] };
                return null;
            }
            // fetch_url: a CREDENTIALED (fetch-as-the-user — raw cookies, or a rendered load in the user's
            // session) call ALWAYS gates — never auto-approved, never remembered. An UNCREDENTIALED url (a raw
            // GET, or an INCOGNITO rendered load — no session, lower risk) already approved this session
            // auto-approves; a new one gates once, then is remembered.
            if (name === "fetch_url") {
                const url = String((args as { url?: unknown }).url ?? "");
                // A POLICY first: a `deny` wins over every free tier below, as it wins over any `allow`.
                const pol = deps.fetchPolicy?.(url, { credentials: !!(args as { credentials?: unknown }).credentials, rendered: !!(args as { rendered?: unknown }).rendered });
                // The saved policies are not read yet (a worker that just woke): a `deny` may exist, so nothing below
                // may answer for the person, and the call asks.
                if (pol === "unknown") return null;
                if (pol?.decision === "deny") return { approval: "denied", refused: `Refused by the policy "${pol.label}", without asking. Do not retry this fetch; the person set this rule.` };
                // An `ask` policy matched: the person is asked, and nothing below answers for them (the page you are on, a
                // same-origin fetch, the self-source setting, a URL approved earlier, an `allow` policy).
                if (pol?.decision === "ask") return null;
                if (deps.fetchIsCurrentPage?.(url)) return "same-origin";   // the page you are on: any mode, no prompt
                const sameOrigin = !!deps.fetchSameOrigin?.(url);
                if ((args as { credentials?: unknown }).credentials) {
                    // CREDENTIALED (as-you): free on the origin of the page the run is on, as navigating there is, and on an
                    // origin the person approved a navigate to this run (an origin grant). Anything else asks.
                    if (deps.fetchOnPageOrigin?.(url)) return "same-origin";
                    return deps.fetchOriginGranted?.(url) ? { approval: "consented", reused: [{ kind: "origin", detail: originOf(url) }] } : null;
                }
                // Uncredentialed same-origin → free (a plain GET, or an incognito render). Cross-origin gates.
                if (sameOrigin) return "same-origin";
                // ...UNLESS it's an uncredentialed read of the agent's OWN repo source (code / structural API,
                // NOT a prose endpoint) — free via the Self-source setting. Plain GET only (a rendered load asks).
                if (cfg.autoApproveSelfSource && !(args as { rendered?: unknown }).rendered && isSelfSourceUrl(url, BUILD_INFO.repoUrl)) return "self-source";
                // An `allow` policy covers an uncredentialed fetch (the credentialed branch above always asks).
                if (pol?.decision === "allow") return { approval: "consented", reused: [{ kind: "policy", detail: pol.label }] };
                if (deps.fetchOriginGranted?.(url)) return { approval: "consented", reused: [{ kind: "origin", detail: originOf(url) }] };
                return deps.fetchNeedsConsent?.(url) ? null : "consented";
            }
            return null;
        },
        buildMessages: buildMessages as AgentLoopDeps["buildMessages"],
        pushAssistant: pushAssistant as AgentLoopDeps["pushAssistant"],
        pushToolResult: pushToolResult as AgentLoopDeps["pushToolResult"],
        pushToolImages: pushToolImages as AgentLoopDeps["pushToolImages"],
        // Mid-run steering: drain the SW-side inbox (a.say() → INJECT_MESSAGE) and inject as user turns.
        drainInbox: deps.drainInbox,
        pushUser: (messages, text, images) => (messages as NeutralMessage[]).push({ role: "user", content: text, ...(images?.length ? { images } : {}) }),
        // Wrap emit to checkpoint the live history at the step's thought (an emit with no seq: the reply is not pushed yet)
        // and at each call's START, naming it in flight. A result's checkpoint is `pushToolResult`'s; the DONE and a stream
        // delta (both carry a seq) write nothing, since the result is not in `built` yet at either.
        emit: (deps.emit || deps.checkpoint) ? ((ev) => {
            deps.emit?.(ev);
            if (!deps.checkpoint || ev.step == null) return;
            if (ev.seq == null && !ev.pending) deps.checkpoint(built);
            else if (ev.pending && ev.seq != null && ev.tool) deps.checkpoint(built, { tool: ev.tool, step: ev.step, seq: ev.seq });
        }) : undefined,
        emitTurn: deps.emitTurn,
        chatMeta: deps.chatMeta,   // resolve model/caps/window SW-side (background provides the caches)
        toolThrew: deps.toolThrew,
        subcallTokens: deps.subcallTokens,   // this turn's delegated vision sub-call tally (background-accumulated)
    };
    return runAgentLoop(cfg.task, { tools: cfg.tools, maxSteps: cfg.maxSteps, signal: deps.signal, unattended: cfg.unattended, toolTokens: cfg.toolTokens, runHash: cfg.runId, seqBase: cfg.seqBase, after: cfg.after, stream: cfg.stream, ...(cfg.origin ? { origin: cfg.origin } : {}), tokenStore: cfg.tokenStore, labelMatch: cfg.labelMatch, tokenSink: deps.tokenSink, contextSink: deps.contextSink, claimValue: deps.claimValue, readText: deps.readText, renderPages: deps.renderPages }, loopDeps)
        .then(result => ({ result, messages: built }));
}
