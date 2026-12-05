// Agent-run debug detail views — the trace an ml.agent run renders in the sidebar/DevTools detail (and,
// reused, in the HUD "Show work"): per-turn thought + tool-call steps (ToolStep / AgentTurn), the
// approval / grant / host-access chrome, the JSON-tree tool-def viewer, the agent-options block, nav
// dividers, and the run container (AgentRunView / LiveStream / PendingNote). Extracted from app.tsx; it
// sits above ./reply (uses ReplyBubble) and the ui-kit / answer-render / render-panel / debug-reducer layers.
import { pythonResumeParts } from "../../python/ns-reset";
import { ArrivingMsg, PROMPT_RAW_TIPS, RawToggle, SentAsIs, SentContext, SentImages, UserActions, UserText } from "./user-text";
import type { ComponentChildren } from "preact";
import { services } from "../services";
import { useState, useEffect, useRef, useContext } from "preact/hooks";
import type { PersistGrant } from "../../contract/contract-agent";
import type { RenderDescriptor } from "../../contract/contract-render";
import type { DebugAgentConfig } from "../../contract/contract-debug";
import type { PromptDisplay } from "../../contract/contract-run";
import { resolveOutputCap } from "../../contract/contract-pointers";
import { jsBridgeLine } from "../../python/bridge-names";
import { runStats, fmtTokPerSec, runStatsProvenance } from "../../contract/contract-chat";
import { externalSheetIds } from "../../dom/dom";
import { TaskResultLine } from "./task-line";
import { surface, view, rev, sessionMap, turnsRun, atBottom, showStatsTokens, showStatsTps, laneLitSeqs, focusMode, groupAllTools } from "../store";
import type { Session, AgentStep, Status } from "../store";
import { pretty, truncate, markdown, collapsedPreview, toolFailed } from "../format";
import { sessionProfile } from "../model";
import { cssDurationMs, useCloseAnimation } from "../use-close";
import { IconChevron, IconWarn, IconCopy, IconCheck, IconIn, IconOut } from "../icons";
import { usageSamples, liveOutTokens } from "./usage";
import { currentTurnSteps, liveShownByTranscript, orbStatus } from "./orb-status";
import { fmtDur } from "../timestamps";
import {
    FieldBusy, Code, CopyBtn, SheetChip, Stamp, Dot, InlineFold,
    decideGate, decidedSteps, stepKey, grantHostPattern, inlineJson, inlineText, cursorTipOn, cursorTipPlain, PointerChip, TipText,
} from "../ui-kit";
import { Disclosure } from "../disclosure";
import { Hash } from "../copy-hash";
import { FeedbackBlock, ReusedBlock } from "./answer-render";
import { foldStreaks, StepStreak, InStreak } from "./step-streak";
import { isSettling, isYoung, noteSteps, noteStreamed } from "./step-settle";
import { FoldRail } from "./fold-rail";
import { AskList } from "./ask-card";
import { ShCalls } from "./sh-calls";
import { CALL_TITLE } from "../../tools/tool-params";
import { justArrived, liveHandoff } from "./just-arrived";
import { useHistoryPaint } from "./history-paint";
import { deepestUserLine } from "../../python/py-format";
import { StartAskCard, SiteWaitPrompt } from "../card/card-start";
import { hostOf } from "../../agent-start";
import { JsonNode, type JsonSchemaNode } from "./json-tree";
import { LiveCall } from "./live-call";
import { HeldLive, HeldStep, foldPauseOwed, noteFold } from "./live-hold";
import { liveCallView } from "./live-call-view";
import { isRefusedPkgCard } from "../card/pkg-card-view";
import { filesRuleAnswers } from "../card/files-rule-card-view";
export { JsonNode, JtKey, jtPreview, type JsonSchemaNode } from "./json-tree";
import { RenderPanel, OutputCell, SeenSplit, PlainOutput, StrippedInside, RanFor, RunningFor, inLineMap, type CodeCtx } from "./render-panel";
import { ReplyBubble } from "./reply";
import { noteLiveAnswer } from "./streaming-md";
import { CodeExplain, IntentSentence, codeOf, intentFor } from "./summaries";
import { groupTurns } from "../debug-reducer";
import { EarlierInThread, tail } from "./transcript-window";
import type { AgentTurnGroup } from "../debug-reducer";
import { ApprovalRow } from "./approval-row";
import { useRawView } from "../raw-view";
import { useHeightEase } from "../ease-height";
import { afterOwnAnimations } from "../after-animations";

// A Jupyter-style In:/Out: block: a gutter label + content, collapsible on its
// own (a grey inline preview shows when collapsed). If a descriptor targets THIS
// block it renders by default with a per-block rendered⇄raw toggle (e.g. exec's
// In renders pretty JS while its Out stays raw). `raw` is the plain fallback.
/** Which citation slot this block IS, for the anchors below. Only In and Out are cited. */
const slotOf = (label: string): "in" | "out" | undefined =>
    label === "In" ? "in" : label === "Out" ? "out" : undefined;

/** ONE HALF OF A STEP — the In (what the model sent) or the Out (what it got back), each with a
 *  rendered⇄raw toggle. The raw view is the model-facing text VERBATIM and is never optional: that is
 *  the raw-view rule, and this is where it is enforced. Both views carry the slot's `data-cite` anchor,
 *  so a citation lands on the half it named. */
export function IoBlock({ label, tip, preview, render, raw, rawText, marks, reserve, failLine, live, ranMs, ranSince, ctx, lineMap, remoteMs, failed }: { label: string; tip?: string; preview: string; render?: RenderDescriptor; raw: ComponentChildren; rawText?: string; marks?: [number, number][]; reserve?: boolean; failLine?: number | null; live?: boolean; ranMs?: number; ranSince?: number; ctx?: CodeCtx; lineMap?: number[] | null; remoteMs?: { durationMs: number; bootMs?: number } | null; failed?: boolean }) {
    const [showRaw, setShowRaw] = useRawView();   // rendered by default when a descriptor targets this block
    // The capped, scrollable, FINDABLE cell wraps the RAW view of either slot — which is the view you go to
    // in order to search for a token, and the one with no structure of its own to cap it. It is also where an
    // In block gets big: a call carrying a base64 image or a wide table stretches the step to any height,
    // exactly the case the cap exists for. The RENDERED views are not wrapped here — an Out's renderer puts
    // its own sections in cells, and a rendered In is already a code block with its own chrome.
    // `text`: the RAW view is plain model-facing lines, so it honours the wrap preference like any other
    // output. One setting called "line breaking" that reached only `.code` blocks meant turning it off left
    // the raw JSON, the console and every traceback wrapping anyway — the setting quietly meaning less than
    // it said. (A RENDERED view is not wrapped here at all: its renderer puts its own sections in cells.)
    const cell = (body: ComponentChildren) => (
        <OutputCell text corner={rawText ? <CopyBtn text={rawText} tip="copy raw" /> : undefined}>{body}</OutputCell>);
    return (
        <details class="io" open>
            <summary class="io-label" {...(tip ? cursorTipPlain(tip) : {})}>{label}: <span class="io-preview">{preview}</span></summary>
            <div class="io-body">
                {/* The toggle is also rendered (DISABLED) while output is still streaming: the descriptor only
                    arrives when the step settles, and letting the row appear then pushed everything down — the
                    same jump as the live rail, vertically. `reserve` holds its space until it's usable. */}
                {render || reserve
                    ? <>
                        <RawToggle raw={showRaw} onRaw={setShowRaw} disabled={!render}
                            tips={render ? { rendered: "A debug visualisation for you — not shown to the model.", raw: "Exactly what the model sent/received. All it knows." } : { rendered: "Available once this step finishes.", raw: "Available once this step finishes." }} />
                        {render && !showRaw ? <RenderPanel d={render} marks={marks} failLine={failLine} live={live} ranMs={ranMs} ranSince={ranSince} ctx={ctx} lineMap={lineMap} remoteMs={remoteMs} failed={failed} />
                            /* RAW is shared by every tool and has no renderer-specific structure, so it
                               carries the DEFAULT anchor for the slot. A rendered view may declare a finer
                               one (python-in's code, python-out's value) and wins by being the visible
                               match; when it declares none, this is still the right half of the step. */
                            : <div class="io-raw" data-cite={slotOf(label)}>{cell(raw)}</div>}
                    </>
                    /* THE SAME CONTAINER either way. A block with no rendered view to toggle to drew its raw
                       content in a bare div, so the one case where raw is ALL there is — most tools — was the
                       one without the surface that says "this is the model's own text". `.io-raw` is that box. */
                    : <div class="io-raw" data-cite={slotOf(label)}>{cell(raw)}</div>}
                {/* WHILE IT RUNS the footer lives HERE, outside the branches, because there is no render
                    descriptor yet — one only lands when the step settles, and a pending step with nothing
                    streamed yet takes the other branch entirely. Settled, the descriptor owns it (inside the
                    console when there is one, after the last section when there is not), so exactly one is
                    ever drawn. This is the case it matters most for: the number moving is what says the
                    thing is alive rather than stuck. */}
                {live && !render ? <RanFor live since={ranSince} /> : null}
            </div>
        </details>
    );
}


/** WHAT THE RESUME DID TO A CALL THE RUN WAS STOPPED ON: the mark under its result, which is the line the resume gave the model in the tool's place, not anything the tool returned. The call may or may not have taken effect.
 * @gallery cut call {}
 * @group card */
export function ResumeResultMark() {
    return <div class="appr-note resume-result"><IconWarn /><span>No result: the run stopped while this call ran, and the resume told the model so. It may or may not have taken effect.</span></div>;
}
/** THE CALLS OF A CUT REPLY THAT NEVER STARTED, by tool name, one line. The names come from the model, so they are drawn as text and nothing else.
 * @gallery never started {"names":["fetch_url","<img src=x onerror=1>**bold**"]}
 * @group card */
export function NeverStartedLine({ names }: { names: string[] }) {
    return <div class="appr-note never-started"><IconWarn /><span>Never started: {names.join(", ")} — not sent to the model after the resume.</span></div>;
}

/** The `step 3/20` counter on a step header. */
export const StepPill = ({ step, max }: { step: number; max?: number }) =>
    <span class="step-pill">step {step}{max ? `/${max}` : ""}</span>;

// The turn's separate reasoning channel (reasoning_content) — how the model THINKS, distinct from
// what it says (the prose). Dim, COLLAPSED by default (its text is mostly noise); the preview is its token count:
// COUNTED when the turn has one (`tokens`, see TokenUsage.reasoningTokens), else a `~` estimate from the text.
// No status dot — it's not a step that fails.
export function ThoughtBlock({ thought, live, tokens }: { thought: string; live?: boolean; tokens?: number }) {
    const [open, setOpen] = useState(false);
    const bodyRef = useRef<HTMLDivElement>(null);
    // The SAME way out a tool step has. Without it this one disclosure eased open and snapped shut, which reads
    // as a different control on the row most likely to be opened and closed repeatedly while reading a run.
    const { closing, close, cancel } = useCloseAnimation(bodyRef);
    const toggleThought = (): void => { if (!open) { cancel(); setOpen(true); } else close(() => setOpen(false)); };
    // While LIVE (streaming), keep the expanded body scrolled to the newest text.
    useEffect(() => { if (live && open && bodyRef.current) bodyRef.current.scrollTop = bodyRef.current.scrollHeight; });
    // The engine's count when there is one; chars/4 only when there is not, and then marked `~` as the guess it is.
    const tokLabel = tokens != null ? `${tokens.toLocaleString("en-US")} tokens` : `~${Math.max(1, Math.round(thought.length / 4)).toLocaleString("en-US")} tokens`;
    return (
        <div class={`athought athinking${live ? " live" : ""}`}>
            <button class="astep-head" onClick={toggleThought}>
                <span class={`tri${open ? " open" : ""}`} aria-hidden="true"><IconChevron /></span>
                <span class="who">thinking</span>
                {/* The ~token estimate is a debug detail — hidden in the user-facing HUD card, EXCEPT while live,
                    where the ticking count (with a trailing "…") IS the "it's working" cue. No live DOT: it
                    would take a slot that vanishes on settle, jerking "thinking" left. The row's structure is
                    IDENTICAL live vs settled, so nothing shifts. */}
                {/* Its OWN class beside the shared one. `.astep-preview` is also the collapsed TOOL row's output
                    preview, which focus mode hides as spam — and hiding this with it took away the only sign
                    that a long think is progressing rather than stuck, which is the opposite of what a reading
                    mode wants. Two classes rather than a new one: the styling is shared, the visibility is not. */}
                {!open && (surface.value !== "card" || live) ? <span class="astep-preview astep-tokest">{tokLabel}{live ? "…" : ""}</span> : null}
            </button>
            {/* Live: plain text (partial markdown mid-stream renders ugly); finished: markdown. */}
            {open
                ? (live
                    ? <div class={`astep-body live-scroll${closing ? " closing" : ""}`} ref={bodyRef}>{thought}</div>
                    : <div class={`md astep-body${closing ? " closing" : ""}`} ref={bodyRef} dangerouslySetInnerHTML={{ __html: markdown(thought, { math: true }) }} />)
                : null}
        </div>
    );
}

// Where the MODEL's copy of this tool's output will be cut, for a step that's still streaming — so the
// doomed tail can be greyed AS IT ARRIVES instead of springing the truncation on you at the end. Derived from
// the call's own args, so a model-requested (human-approved) larger cap is respected automatically. Only the
// tools that HAVE an output cap report one; everything else streams unmarked.
export function liveCutoff(st: AgentStep): number | undefined {
    if (st.tool !== "exec" && st.tool !== "python_exec") return undefined;
    const a = st.arguments || {};
    return resolveOutputCap(st.tool, a.maxChars, a.maxCharsReason).cap;
}

// One tool call: collapsed by default. Expanded, a descriptor renders by default
// with a rendered⇄raw toggle (raw = the In:/Out: args+result); no descriptor →
// In:/Out: directly.
// How an approval-gated call was decided — a green/red provenance pill. This is
// also the slot a future interactive-approval control will resolve into.
export const APPROVAL = {
    readonly: { label: "auto-approved", tip: "Auto-approved by the read-only exec setting." },
    sandbox: { label: "auto-approved", tip: "Auto-approved by the python_exec setting — the cell is inside the read-only Python dialect, in a sandbox with no network / JS scope / DOM / filesystem." },
    "same-origin": { label: "auto-approved", tip: "Same-site action — a navigation or an uncredentialed fetch to this origin (or one you already allowed this run). The page could do it itself, so no prompt." },
    consented: { label: "auto-approved", tip: "A URL you already approved fetching this session — no re-prompt." },
    "self-source": { label: "auto-approved", tip: "An uncredentialed read of the agent's OWN repo source (code / structural API, not issues or other user-generated prose) — free via the Self-source setting." },
    user: { label: "approved", tip: "Approved by you." },
    denied: { label: "denied", tip: "Denied by you." },
    skipped: { label: "skipped", tip: "No prompt needed — the target didn't resolve (no element / stale @pt / bad selector), so the action could only fail. It never ran." },
    cancelled: { label: "cancelled", tip: "You cancelled the run while this call was awaiting approval — it never ran." },
} as const;
/** WHY a gated call ran — auto-approved read-only, sandboxed, you clicked, you denied. The provenance
 *  badge, in the colour that says which; a step's left border matches it. */
export const ApprovalBadge = ({ approval }: { approval: keyof typeof APPROVAL }) => {
    // A value THIS BUILD DOES NOT KNOW is not a crash. The provenance comes off the wire from a runtime that may
    // be newer than the client reading it — a hub puts a phone in front of a browser that ships a different
    // version — and a bare `APPROVAL[approval].label` took the whole transcript down with a TypeError rather than
    // drawing one unfamiliar badge. Found by a demo passing a string that was nearly right.
    const a = APPROVAL[approval] ?? { label: String(approval), tip: "This client does not know this approval kind — it came from a newer runtime." };
    return (
        <span class={`tt appr-badge appr-${approval}`}>
            <span class={`appr ${approval === "denied" ? "no" : (approval === "skipped" || approval === "cancelled") ? "skip" : "yes"}`}>{a.label}</span>
            <span class="tt-pop left" role="tooltip">{a.tip}</span>
        </span>
    );
};

// The distinct EXTERNAL Google Sheet ids a python_exec call will load — read from the ARGS (the code's
// `ml.table("…")` literals), NOT the rendered In: at approval time the tables aren't fetched yet (the pre-run preview is code-only),
// so the render has no sheet source. Approving grants the run those spreadsheets for the rest of the
// page-session, so the gate discloses it. Same detection as the background's escalation (externalSheetIds).
export function externalSheetGrant(args?: Record<string, unknown>): string[] {
    return args ? [...new Set(externalSheetIds(args))] : [];
}

// A first-time fetch of a new origin needs the extension's host access to that site (the background SW fetch
// is withheld under "On click" site access). Because this iframe is extension-origin, approving the gate can
// grant the host in the same gesture (decideGate) — this note tells the user a Chrome permission prompt will
// appear, so it isn't a surprise. Asks the host (`services().hostAccess`); renders nothing when already granted,
// or where the host has no host permissions (a phone), so a normal already-allowed fetch stays silent.

export function HostAccessNote({ st }: { st: AgentStep }) {
    const pat = grantHostPattern(st);
    const [missing, setMissing] = useState(false);
    useEffect(() => {
        let live = true;
        const access = services().hostAccess;
        if (!pat || !access) { setMissing(false); return; }
        void access.has(pat).then((has) => { if (live) setMissing(!has); });
        return () => { live = false; };
    }, [pat]);
    if (!pat || !missing) return null;
    const host = pat.replace(/^https?:\/\//, "").replace(/\/\*$/, "");
    // A navigate needs the host so the content script can re-inject on the new site (re-adoption); a fetch
    // needs it so the background fetch can reach the URL. Same grant, different reason — say which.
    const why = st.tool === "navigate" ? "so the agent can keep working on it after navigating" : "so the fetch can reach it";
    return (
        <div class="action-host">
            <IconWarn />
            <span>First-time access to <b class="action-target">{host}</b> — approving asks Chrome to grant this site {why}.</span>
        </div>
    );
}

/**
 * A python_exec cell that names one of the browser's JavaScript bridges (`js`, `pyodide.ffi`) says so on its approval
 * card, in the approved line (bridge-names.ts): approved with it showing, the cell runs with those imports allowed;
 * without it they are refused. A cell that names none, in a run where an earlier cell ran with them lifted (`why.bridged`),
 * says the run's namespace may still hold what that cell took. Renders nothing for any other call.
 *
 * @gallery {"tool":"python_exec","args":{"code":"import js\njs.console.log(1)"}}
 * @gallery pyodide.ffi {"tool":"python_exec","args":{"code":"from pyodide.ffi import to_js"}}
 * @gallery kept {"tool":"python_exec","args":{"code":"_x = T"},"why":{"line":"Outside the read-only Python dialect","detail":"","cause":"outside-dialect","bridged":true}}
 * @group card
 */
export function JsBridgeNote({ tool, args, why }: { tool?: string; args?: Record<string, unknown>; why?: import("../../contract").AskWhy }) {
    if (tool !== "python_exec" || typeof args?.code !== "string") return null;
    const line = jsBridgeLine(args.code, why?.bridged === true);
    if (!line) return null;
    return (
        <div class="action-raise js-bridge">
            <IconWarn />
            <span>{line.split("`").map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))}</span>
        </div>
    );
}

// A raised output cap on exec/python_exec is worth calling out on the approval card: the agent is asking to
// let its own result run longer than the default (its context, your tokens). Show the ceiling-clamped size +
// the model's required justification (warm/dotted, like a significant action). Renders nothing when unraised.
export function OutputRaiseNote({ tool, args }: { tool?: string; args?: Record<string, unknown> }) {
    if (tool !== "exec" && tool !== "python_exec") return null;
    const c = resolveOutputCap(tool, args?.maxChars, args?.maxCharsReason);
    if (!c.escalated) return null;
    const reason = typeof args?.maxCharsReason === "string" ? args.maxCharsReason.trim() : "";
    return (
        <div class="action-raise">
            <IconWarn />
            <span>Raise output limit to <b class="action-submit">{c.cap.toLocaleString()} chars</b> (default {c.def.toLocaleString()}){reason ? <> — <span class="action-target">“{reason}”</span></> : null}.</span>
        </div>
    );
}

// The items a persistable grant would remember (today only `fetch-url` → its URLs). Extensible: a new grant
// kind returns its own detail strings here + a label in GRANT_KIND + a detail branch in GrantCard.
export const GRANT_KIND: Record<string, { noun: string; nounN: string }> = {
    "fetch-url": { noun: "URL", nounN: "URLs" },
};
/** The URLs one persisted grant covers — what "remember this" actually authorised. */
export function grantUrlsOf(g: PersistGrant): string[] { return g.kind === "fetch-url" ? [...new Set(g.urls)] : []; }
/** Would approving this ALSO grant something for the rest of the session? The difference between a
 *  one-shot yes and a standing one, which the button cannot show by itself. */
export function hasPersistGrants(grants?: PersistGrant[]): boolean { return !!grants?.some(g => grantUrlsOf(g).length > 0); }

// The collapsed "Keep" grant card shown above the approval buttons — a deterministic per-kind SUMMARY of
// what approving-and-remembering will persist for the session ("Keep remembers 1 URL …"), expand for the
// exact items. Driven by the step's `grants` BY KIND, so a new grant kind slots in with no layout change.
// Shared by the sidebar step and the HUD card. (The "Keep" button does approve + persist.)
// Deliberate two-key combo for Keep (⌘K on mac, Ctrl+K elsewhere) — NOT Enter-adjacent, on purpose.
export const KEEP_HINT = (typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent || "")) ? "⌘K" : "Ctrl K";
/** WHY A CALL IS ASKING when a policy that used to allow it is gone (archived, removed, edited) or an `ask` policy matched it: one line on the approval
 *  card, the sentence the model read in the tooltip. Text only: it never changed the decision.
 * @gallery gone policy {"why":{"line":"Asking because the policy \"fetch https://example.com/a\" was removed when this session was archived.","detail":"This call needed approval because the policy was removed when this session was archived; the call itself did not change.","cause":"archived","policy":"fetch https://example.com/a"}}
 * @gallery broken policy {"why":{"line":"Asking because the policy \"never reach tracker.example\" is broken: it reads a field the call does not have ('hostt'). It may have been meant to refuse calls like this. Edit it to fix it.","detail":"Asked the person because the policy \"never reach tracker.example\" is broken (it reads a field the call does not have ('hostt')) and could not be checked. Nothing is wrong with the call.","cause":"broken-policy","policy":"never reach tracker.example","policyId":"p4d5e6f"}}
 * @gallery ask policy {"why":{"line":"Asking because the policy \"ask before any rm\" asks about calls like this.","detail":"This call needed approval because the policy \"ask before any rm\" asks the person about calls like it; the call itself did not change.","cause":"ask-policy","policy":"ask before any rm"}}
 * @group card */
export function AskWhyLine({ why }: { why: import("../../contract").AskWhy }) {
    // A broken policy: the card says which and offers to open it for editing. It never offers "remember" (askedByPolicy).
    const edit = why.cause === "broken-policy" && why.policyId ? why.policyId : undefined;
    return <div class="appr-note appr-askwhy" {...cursorTipPlain(why.detail)}><IconWarn /><span>{why.line}</span>
        {edit ? <button class="test-btn appr-askwhy-edit" onClick={() => services().openAddress?.({ tab: "permissions", section: "policies", policy: edit })} {...cursorTipOn("Open this policy in Settings, Permissions, Policies, ready to edit")}>Edit policy</button> : null}
    </div>;
}
/** What approving this call also GRANTS for the rest of the session — a host you will not be asked
 *  about again. Shown before you decide, because a one-shot approval and a session grant are different
 *  decisions and the button looks the same. */
export function GrantCard({ grants }: { grants: PersistGrant[] }) {
    const byKind = new Map<string, number>();
    for (const g of grants) { const n = grantUrlsOf(g).length; if (n) byKind.set(g.kind, (byKind.get(g.kind) || 0) + n); }
    const summary = [...byKind.entries()].map(([k, n]) => { const nm = GRANT_KIND[k]; return `${n} ${n === 1 ? nm?.noun || k : nm?.nounN || k}`; }).join(" · ");
    return (
        <details class="appr-grant">
            <summary class="appr-grant-head"><span class="tri" aria-hidden="true"><IconChevron /></span><IconWarn /><span class="appr-grant-sum"><b>Keep</b> lets the agent fetch {summary} WITHOUT approval for the rest of this session</span></summary>
            <div class="appr-grant-detail">
                {grants.map((g, i) => grantUrlsOf(g).length ? <ul class="grant-url-list" key={i}>{grantUrlsOf(g).map((u, j) => <li key={j}><code>{u}</code></li>)}</ul> : null)}
                <div class="appr-grant-note">Fetched results are cached and reused — the agent won't re-ask for {grants.length === 1 && grantUrlsOf(grants[0]).length === 1 ? "it" : "them"} until you reload.</div>
            </div>
        </details>
    );
}

/** A step's pointer, click-to-copy. Copies the full `@tool:<id>` rather than the bare hex: that is the form
 *  that resolves everywhere — in the composer, in `ml.dereference`, in a `@tool:` macro inside `exec` — and
 *  making someone add the prefix by hand is how you get a fault instead of a read. */
function TokenChip({ token }: { token: string }) {
    const [done, setDone] = useState(false);
    const ref = `@tool:${token}`;
    const copy = () => {
        // `navigator.clipboard` needs a secure context and can reject; the textarea fallback is what makes
        // this work in an extension iframe where it sometimes does not.
        const ok = () => { setDone(true); setTimeout(() => setDone(false), 1200); };
        try {
            navigator.clipboard?.writeText(ref).then(ok, () => fallback());
            if (!navigator.clipboard) fallback();
        } catch { fallback(); }
        function fallback() {
            try {
                const ta = document.createElement("textarea");
                ta.value = ref; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
                document.body.appendChild(ta); ta.select(); document.execCommand("copy"); ta.remove();
                ok();
            } catch { /* nothing else to try; the text is on screen to read */ }
        }
    };
    return (
        <div class="astep-token">
            {/* The trailing GLYPH is a glyph, not a word. A hover-only label changes the chip's width, and
                the chip is right-aligned, so the pointer text jumped sideways every time the cursor
                arrived. Two icons of the same box mean the affordance is always visible and the
                confirmation costs no layout either. */}
            <PointerChip label={ref} onClick={copy}
                trailing={<span class="tok-chip-icon">{done ? <IconCheck /> : <IconCopy />}</span>}
                tip={<>This step's output kept as a pointer. Copy it and paste it into the composer to ask about this exact output, or read it in `exec` as {ref}.</>} />
        </div>
    );
}

/** How long, in ms, a step that has just settled stays open before the reading view folds it. */
const SETTLE_DWELL_MS = 900;

/** ONE TOOL CALL in a run — the header (name, status, approval badge, live preview), the approval gate
 *  when it is waiting on you, and both I/O halves when it is open. The step is where the two render
 *  descriptors meet, so it is also what passes the failing line and the reflow map from the Out to the
 *  In: neither renderer can see the other.
 *
 *  `slot` is the call's index in its turn, used only to stagger a batch that lands together. */
export function ToolStep({ st, hash, slot }: { st: AgentStep; hash?: string; slot?: number }) {
    const [expanded, setExpanded] = useState(false);
    const [decided, setDecided] = useState(false);   // hide the controls the instant we click (before the DONE lands)
    const [fading, setFading] = useState(false);     // …but keep the CARD on screen while it animates away
    // A CALL ARRIVING slides itself in — the row is what the model just decided to do, and a turn that batched
    // three of them would otherwise replace its whole height in one frame. Captured on mount, like the turn's own
    // `fresh`: it is a fact about how this row got here. A member of a streak does NOT self-animate (`InStreak`):
    // the group's collapse or head is already saying what happened, and a slide would fight it. Same clock test
    // the turn uses, so a transcript opened later never plays a page of these.
    const inStreak = useContext(InStreak);
    const history = useHistoryPaint();
    // TAKING OVER FROM A LIVE CALL, not arriving: the row that was being typed out is replaced by this one, so fading
    // it in from nothing blinked the block out and back. It starts at the live block's height instead and lets the
    // reformatted code settle into it (`.handoff`, chat.css), for the length of that animation only. A member of a streak
    // takes over too: the one that opens to ask for approval is the block that was just typed.
    const [handoff, setHandoff] = useState(() => (!history ? liveHandoff() : null));
    // Dropping `.handoff` flips the body's animation back to its OPEN one, which would play it a second time: `handed`
    // holds it still instead (`animation: none`), and a body that opens again later eases as usual.
    const [handed, setHanded] = useState(false);
    useEffect(() => { if (handoff == null) return; const t = setTimeout(() => { setHandoff(null); setHanded(true); }, 400); return () => clearTimeout(t); }, []);
    const [fresh] = useState(() => !inStreak && !history && handoff == null && justArrived(st.ts));
    const args = st.arguments && Object.keys(st.arguments).length ? st.arguments : null;
    // The run's def for THIS tool — its summary (hover on the name) + its parameter schema (the raw In view
    // annotates each arg key with its schema description). Absent on older debug events (names only).
    const toolDef = hash ? sessionMap.get(hash)?.agentConfig?.tools?.find(t => t.name === st.tool) : undefined;
    const toolSummary = toolDef?.summary;
    // What the MODEL said this call was for. Read off the arguments rather than off a field of its own: the step
    // event carries what the model actually sent, whole, which is the log's standing promise — so there is nothing
    // to add to the wire, and the raw-args view shows it where it was written.
    const saidTitle = typeof st.arguments?.[CALL_TITLE] === "string" ? String(st.arguments[CALL_TITLE]).trim() : "";
    const paramSchema = toolDef?.parameters as JsonSchemaNode | undefined;
    // Each slot renders from its own descriptor; the block falls back to raw when absent.
    const inRender = st.renderIn;
    const outRender = st.renderOut;
    const issues = st.argIssues?.length ? st.argIssues : null;
    // The DEEPEST user frame of a python traceback, or — for JS, which has no traceback to read — the line
    // `exec` measured off the stack (exec-trace.ts). Both are a line of the model's own source, so both
    // travel the same route into the In block's rendered code. Read here because the step holds both
    // descriptors and neither renderer can see the other.
    const failLine = outRender && outRender.type === "python-out" && outRender.error
        ? deepestUserLine(outRender.error)
        : outRender && outRender.type === "exec-out" ? outRender.errorLine ?? null : null;
    // …and the In block's reflow map, handed ACROSS to the Out block. A failure reports a line of the model's
    // source, but the reader is looking at reflowed code — so the rendered error names the row on screen
    // while the raw view keeps the number the model was given. Only the step can pass this across.
    const inMap = inLineMap(inRender);
    // DID THIS STEP FAIL. Only the step knows — a python error lives on the Out descriptor and a JS one in
    // the result text — and the In block needs it to decide whether a retry's diff opens: "what did I
    // change" is the question you are asking about a FAILURE, and pinning a diff open above a step that
    // worked pushes the output you actually came for out of the viewport.
    const stepFailed = toolFailed(st.result)
        || (outRender?.type === "python-out" && !!outRender.error)
        || (outRender?.type === "exec-out" && !!outRender.error);
    // Design A: a background-hosted call blocked on the human gate. Render approve/deny here — the
    // decision is made in this (extension-origin) iframe, unforgeable by the page. Needs the run hash +
    // the step seq to correlate; without them (a page-loop run) fall back to the plain pending view.
    const awaiting = !!(st.awaitingApproval && st.pending && !decided && hash && st.seq != null);
    // What the call WANTS, deterministically, from the tool's own render — null for a tool that offers none.
    const intent = (awaiting || fading) ? intentFor(st) : null;
    // A pending approval AUTO-UNFURLS the In so you review the call before deciding (no extra click).
    // So does being the step someone just navigated TO — from a lane block or an answer citation, both of
    // which say "open this step". Landing on a collapsed row that merely pulses is the promise half-kept:
    // you are shown WHERE it is and not WHAT it was, which is the thing you clicked for.
    //
    // Derived DURING RENDER into a sticky flag, the same way the containing block does it (card-showwork's
    // `stuckOpen`): `revealSeq` auto-clears about a second later so a re-click of the same seq re-triggers,
    // and reading it directly would collapse the step again right after it opened. Sticky also means the
    // header toggle still works afterwards — it clears the flag, so a collapse actually collapses.
    // Hovering a block in the event lane dims every step outside its lineage, the same way the lane dims its
    // own bars — so the bar and the rows it is about are picked out together.
    const litSeqs = laneLitSeqs.value;
    const dimmed = !!litSeqs && st.seq != null && !litSeqs.has(st.seq);
    // An approval that SAYS what it will do in words does not also need its arguments unfurled underneath: the
    // sentence names the same host or element, and showing both made the card state the one fact you are judging
    // twice. Only in FOCUS (the chat page's calm view), though — the busy view is the developer's projection of the
    // run, where the raw call is the point and the same trace the DevTools panel shows must stay whole. Where there
    // is no sentence at all (a code tool: you cannot approve code you cannot see) the In opens itself either way,
    // and it is always one click from closed.
    // A gate holds its own step open — EXCEPT in calm, where the intent line above says what is being asked and the
    // card is reachable without the body. Named, because whether a step can close at all is asked twice.
    // …EXCEPT a code tool, whose sentence says only WHERE it runs. The source is the thing being judged and no
    // sentence stands in for it, so it unfurls either way. This used to ride on `intentFor` returning null for a
    // code tool; now that it returns one, the rule has to say what it meant.
    // A nested ask waiting inside this running step: the step reads as needing approval while it does.
    const askWaiting = !!st.pending && !!st.asks?.some((a) => a.state === "pending" && !a.external);
    // …and a CODE step holds itself open while a command it started waits on the person: that card asks about one call
    // inside the code, and over a folded row it does not say which. This is the step's own state, not something the
    // gate's `decide` has to remember: the gate may be answered from the footer or by a remembered grant, and the step
    // then arrives here shut.
    const holdsForAsk = askWaiting && !!codeOf(st);   // in every view: the code is the context the card's command came from
    const forcedOpen = (awaiting && !(intent && !codeOf(st) && focusMode.value)) || holdsForAsk;
    const open = expanded || forcedOpen;
    // CLOSING A STEP, on a surface that animates it shut. The body is unmounted the moment it closes, so there is
    // nothing left to animate — the way to give it a way out is to keep it mounted for exactly as long as the
    // surface says its own animation lasts, and the surface says so in CSS (`--astep-close-ms`) rather than here.
    // A surface that sets nothing (the panel, the overlay) reads 0 and closes in the same tick it always did, so
    // this costs them neither a frame nor a behaviour change.
    const bodyRef = useRef<HTMLDivElement>(null);
    // The duration is read from the STEP ROOT, not the body: in calm a gated step is not forced open, so there may
    // be no body mounted to read it from at the moment the gate has to animate away. The property inherits, so the
    // body still sees the same number.
    const rootRef = useRef<HTMLDivElement>(null);
    const { closing, close, cancel } = useCloseAnimation(rootRef);
    const closeOnSettle = useRef(false);
    // The step folds a moment AFTER it settles, not in the render its result arrives in: the result was drawn and gone in the same
    // breath, and a reader approving a call never saw what it returned.
    // state: ui — the pending fold of a settled step
    const settleTimer = useRef(0);
    useEffect(() => {
        if (closeOnSettle.current && !st.pending) {
            closeOnSettle.current = false;
            // The next model turn often starts streaming while this step is still open: it waits for the fold (the dwell, then the close) and a beat more.
            noteFold(SETTLE_DWELL_MS + 400);
            settleTimer.current = setTimeout(() => close(() => setExpanded(false)), SETTLE_DWELL_MS) as unknown as number;
        }
    });
    useEffect(() => () => clearTimeout(settleTimer.current), []);
    // `handed` holds the body's open animation still for a step that has just taken over from a live call. It ends with the step's
    // being open: kept past a fold, the next unfurl played no animation at all (it snapped open, where every other step eased).
    useEffect(() => { if (!open && handed) setHanded(false); }, [open, handed]);
    // What the body holds, as far as its height is concerned: the running output, the result, the commands it ran. A change in any of
    // them eases the body to its new height in the calm view, where it used to jump.
    useHeightEase(bodyRef, `${st.pending ? 1 : 0}${awaiting ? 1 : 0}${decided ? 1 : 0}${st.approval ?? "-"}${st.result == null ? 0 : 1}${st.asks?.length ?? 0}.${st.shCalls?.length ?? 0}${st.renderOut ? 1 : 0}`, focusMode.value && !closing);
    // Once a command has asked, the code stays open after it is answered too (the rest of the script is still running). The
    // reading view folds it when the step settles, as it does after its own approval; the panel never folds a step by itself.
    useEffect(() => { if (holdsForAsk) { if (focusMode.value) closeOnSettle.current = true; setExpanded(true); } }, [holdsForAsk]);
    const toggle = (): void => {
        clearTimeout(settleTimer.current);   // a hand on the step ends the wait to fold it
        // `forcedOpen`, not `awaiting`: a step that CANNOT close has nothing to animate, but a gated step in calm
        // closes like any other and was snapping shut while every step beside it eased. It read as a different
        // control on the one step you are most likely to be poking at.
        if (!open || forcedOpen) { cancel(); setExpanded((v) => !v); return; }
        close(() => setExpanded(false));
    };
    // Keep the step expanded after you decide (setExpanded), so it doesn't collapse when `awaiting`
    // clears — you see the Out result fill in on the same open cell.
    //
    // FOCUS MODE inverts that, because it is reading the run as a conversation: a call you have just
    // decided on is finished being the thing you are looking at, and leaving it open means every approval
    // permanently widens the transcript you came to read. It collapses to its one-line preview instead,
    // which still fills in with the result. Deciding is also the one moment a collapse cannot lose you
    // anything — you have just read the call in order to approve it.
    //
    // THROUGH THE SAME CLOSE the header toggle uses, or deciding is the one collapse on the page that snaps:
    // `decided` clears `awaiting` in the same render, so the body unmounted in one tick and a card you had just
    // been reading became a one-line row with no motion between the two. You are not told where it went.
    const decide = (ok: boolean, persist = false, feedback?: string) => {
        setDecided(true);
        // `fading` keeps the GATE CARD mounted for the same beat. It is the biggest thing on the step and it is
        // what you were looking at, so animating only the body left the card itself blinking out. A flag of its
        // own rather than reusing `closing`, which is also how a long-decided step collapses — that must not
        // conjure the card back.
        // A CODE STEP STAYS OPEN while it runs: the program it starts (an `ml.sh` inside the cell) asks next, and a card
        // over a collapsed row does not say which code wants it. It folds when the step settles (`closeOnSettle`).
        if (focusMode.value && codeOf(st) && st.pending) { closeOnSettle.current = true; setExpanded(true); setFading(true); }
        else if (focusMode.value) { noteFold(400); setFading(true); close(() => setExpanded(false)); }
        else setExpanded(true);
        if (hash && st.seq != null) decidedSteps.add(stepKey(hash, st.seq));
        void decideGate(st, hash!, st.seq!, ok, persist, feedback);   // fetch_url: grant its host in-gesture, then post
        rev.value++;   // re-render the run footer so it drops "waiting for your approval" at once
    };
    // When a step starts awaiting approval, scroll it into view so a gate mid-run isn't missed.
    const approveRef = useRef<HTMLDivElement>(null);
    // The CARD LEAVES WHEN ITS OWN FOLD HAS RUN, not on a clock (`afterOwnAnimations`): a 220 ms timer under a 400 ms fold took it
    // away half-folded on a loaded machine, the cell jumping by what was left of it. With nothing animating it leaves at once.
    useEffect(() => fading ? afterOwnAnimations(approveRef.current, () => setFading(false)) : undefined, [fading]);
    // Reveal a new approval prompt ONLY when the user has scrolled up to read — if they're parked at
    // the bottom, App's stick-to-bottom pins to the true bottom (this scrollIntoView would fight it:
    // block:"nearest" lands shy of the bottom AND its scroll event flips `atBottom` false, defeating
    // the pin so the post-approval Out no longer sticks).
    useEffect(() => { if (awaiting && !atBottom.v) approveRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, [awaiting]);
    // Consent scope: approving a python_exec that loads an EXTERNAL Google Sheet caches that
    // spreadsheet for the rest of the page-session (later calls to it won't re-prompt). Tell the
    // human the approval is a session-scoped grant, not a one-shot.
    // `gate`, not `awaiting`: everything the card SAYS has to stay put while it animates away, or its last beat
    // on screen is a different card — the intent sentence replaced by the generic question, the grant note gone.
    const gate = awaiting || fading;
    // Whether the RUNTIME would still act on it — the other reducer over the same events. A run that died without a
    // terminal event leaves this client's step `awaitingApproval` for ever, so the card is drawn with live buttons
    // over a gate nothing holds.
    // Subscribed to `rev` for the same reason the run view is, and kept in the output: this reads the seam, which
    // reads the runtime's index signal, which would otherwise memoize the step on a `st` that is mutated in place.
    const stepRev = rev.value;
    const live = !hash || services().stillLive(hash);
    // THE STEP THE RUN DIED ON: pending here, with nothing on the other side left to finish it. Every cue that means
    // "this is still happening" is then a claim from a clock that stopped — and the step was making three of them in
    // three vocabularies at once, beside a card that already said the run had ended. The amber gate rail, the
    // collapsed row's "needs approval", and worst of all the dot, which falls through to `ok` once nothing is in
    // flight and drew a call that never ran as one that had succeeded.
    //
    // It is not a FAILURE either, which is why the dot takes `warn` rather than `err`: nothing went wrong with the
    // call. The step keeps its own state; only the live chrome is withheld.
    const cut = !!st.pending && !live;
    const inFlight = !!st.pending && !cut;
    // The rail is drawn on a gate held open too, STILL (it cannot be folded yet): the line is there through the whole approval and
    // becomes the control in place when the call is decided, instead of appearing under the click.
    const railed = focusMode.value;
    const sheetGrants = gate ? externalSheetGrant(st.arguments) : [];
    const showGrants = gate && hasPersistGrants(st.grants);
    return (
        // A batch of calls from one model answer enters as a short cascade rather than as a block: `slot` sets
        // each row's entrance delay on the custom property below (not `animationDelay`, which would also delay
        // a pending step's own `busy-fade` pulse).
        <div ref={rootRef} data-astep-seq={st.seq} data-rev={stepRev}
            class={`astep tool${fresh ? " fresh" : ""}${dimmed ? " away" : ""}${open ? " open" : ""}${closing ? " closing" : ""}${handoff != null ? " handoff" : handed && open ? " handed" : ""}${inFlight ? " pending" : ""}${(awaiting || askWaiting) && !cut ? " awaiting" : ""}${st.approval ? (st.approval === "denied" ? " appr-no" : (st.approval === "skipped" || st.approval === "cancelled") ? " appr-skip" : " appr-yes") : ""}`}
            style={handoff ? { "--handoff-h": `${handoff}px` } : fresh && slot ? { "--in-delay": `${Math.min(slot, 5) * 45}ms` } : undefined}>
            <button class="astep-head" onClick={toggle}>
                <span class={`tri${open ? " open" : ""}`} aria-hidden="true"><IconChevron /></span>
                {/* WHEN and HOW LONG ride the dot's tip: both facts already existed on the step — the stamp in the
                    gutter, the duration in the Out block — which is to say behind a scroll and behind a disclosure,
                    while the dot is what the eye is on when the question is asked. `toolMs` is the TOOL's clock and
                    not the step's, because a step's time is mostly a human standing at an approval gate. */}
                <Dot status={inFlight ? "pending" : toolFailed(st.result) ? "err" : "ok"} ts={st.ts} ms={st.toolMs}
                    tip={inFlight && !cut && (awaiting || askWaiting) ? (awaiting ? "Waiting for your approval to run it." : "Running, and waiting for your answer to the command it started.") : undefined}
                    warn={cut ? (awaiting ? "The run ended before anyone answered, so this call never ran." : "The run ended before this call finished.") : undefined} />
                {/* Tool-authored short summary (contract MlTool.summary) → hover tooltip, both surfaces. */}
                {/* THE MODEL'S OWN ACCOUNT of this call (the reserved `title` argument), where it wrote one. It is a
                    CLAIM about what it meant to do — not derived from anything, not checked against anything — so
                    it is quoted, and it sits UNDER the tool's own description rather than replacing it.
                    Always in the tip. Inline only in the reading view and only inside an OPEN group, which the
                    stylesheet decides: expanding a folded run is the gesture that means "I am investigating", and
                    there the line earns its place; watching a run go, it is one more thing per row. */}
                {toolSummary || saidTitle
                    ? <span class="tt tool-name-wrap"><span class="tool-name">{st.tool}</span>
                        <span class="tt-pop left" role="tooltip">
                            {toolSummary}
                            {saidTitle ? <span class={`tt-said${toolSummary ? "" : " bare"}`}>“{saidTitle}”</span> : null}
                        </span></span>
                    : <span class="tool-name">{st.tool}</span>}
                {saidTitle ? <span class="astep-said">“{saidTitle}”</span> : null}
                {st.approval ? <ApprovalBadge approval={st.approval} /> : null}
                {st.elements ? <span class="tt el-count">{st.elements} el<span class="tt-pop wrap" role="tooltip">DOM nodes returned (reach them in the console via onStep).</span></span> : null}
                {issues ? <span class="arg-warn" {...cursorTipPlain(issues.join("; "))}><IconWarn />{issues.length}</span> : null}
                {!open ? <span class="astep-preview">{cut ? <span class="dim">{awaiting ? "never ran" : "never finished"}</span> : awaiting || askWaiting ? <span class="dim">needs approval</span> : inFlight ? (st.streamOutput ? <span class="astep-livepreview">{collapsedPreview(st.streamOutput).text}</span> : <span class="dim">running…<RunningFor since={st.ts} /></span>) : collapsedPreview(st.result || "").text}</span> : null}
            </button>
            {open
                ? <div class={`astep-body${closing ? " closing" : ""}${railed ? " railed" : ""}`} ref={bodyRef}>
                    {/* The reading view's fold rail, as an open group has: the line that says where this call ends
                        closes it. A gate held open wears it still: nothing closes it yet. */}
                    {railed ? <FoldRail onFold={forcedOpen ? () => {} : toggle} tip="Collapse this call" cls={forcedOpen ? "fold-rail-still" : undefined} /> : null}
                    {issues ? <div class="tt tt-row arg-issues"><IconWarn /><span>arg schema: {issues.join("; ")}</span><span class="tt-pop wrap left" role="tooltip">The args don't match this tool's parameter schema.</span></div> : null}
                    {st.reused?.length ? <ReusedBlock reused={st.reused} /> : null}
                    {args || inRender
                        ? <IoBlock label="In" tip="The arguments the model passed to this tool call."
                            preview={inlineJson(args || {})} render={inRender}
                            /* WHERE IT BROKE, from the Out's traceback, marked on the In's code. The step is
                               the only place that holds both halves — the two RenderDescriptors are rendered
                               in separate blocks and neither can see the other. */
                            failLine={failLine}
                            /* Which step this code came from, and what it produced — so the block can ask
                               the utility model to annotate ITSELF. Only the step holds both halves. */
                            ctx={hash && st.seq != null ? { hash, seq: st.seq, result: st.result } : undefined}
                            failed={stepFailed}
                            raw={<RawArgs args={args || {}} schema={paramSchema} />} rawText={rawArgsText(args || {})} />
                        : null}
                    {/* THE PROGRAMS THIS STEP STARTED (`ml.sh`), between the code that started them and what it printed: it is the order
                        things happened in, and it folds and unfolds with the step. A call still WAITING on you stays outside
                        (`AskList`, below the step), where it can be answered. */}
                    <ShCalls st={st} />
                    <IoBlock label="Out" tip="What the tool returned to the model." marks={st.streamMarks} reserve={inFlight && st.streamOutput != null}
                        /* HOW LONG IT RAN. `toolMs` is the tool's own wall clock, not the step's — a human at
                           an approval gate is the step's time and none of the machine's work. Live, it ticks
                           from when the step started, which is the difference between "slow" and "stuck". */
                        live={inFlight} ranMs={st.toolMs} ranSince={st.ts} lineMap={inMap} remoteMs={st.remoteMs}
                        preview={inFlight ? (st.streamOutput ? inlineText(st.streamOutput) : "running…") : inlineText(st.result || "")} render={outRender}
                        raw={inFlight
                            ? (st.streamOutput != null
                                // LIVE tool output (ctx.stream — console.log / print) filling in Jupyter-style while it runs.
                                ? <div class="astep-streaming"><SeenSplit text={st.streamOutput} seen={liveCutoff(st)} live marks={st.streamMarks} /></div>
                                : <span class="dim">running…</span>)
                            : (st.modelResult ?? st.result) ? <PlainOutput text={st.modelResult ?? st.result ?? ""} cuts={st.redactions} /> : <span class="dim">(no output)</span>}
                        rawText={inFlight ? undefined : (st.modelResult ?? st.result ?? "") || undefined} />
                    {st.resumeResult ? <ResumeResultMark /> : null}
                    {st.neverStarted?.length ? <NeverStartedLine names={st.neverStarted} /> : null}
                    {inFlight ? null : <StrippedInside counts={st.strippedInside} />}
                    {st.feedback ? <FeedbackBlock fb={st.feedback} /> : null}
                    {/* The step's POINTER, when the run minted one — a first-class handle the model reads its
                        own outputs back through and can cite in an answer, which until now existed only in
                        the model's context. Click to copy: paste it into the composer to ask about this exact
                        output. Under the Out it names, because it is a handle ON that output, not a property
                        of the call — putting it above made it the first thing you read about a step, which it
                        is not.

                        DevTools only. The HUD is a glance surface for someone driving a task and a hex handle
                        there is noise; this belongs on the surface you open when you are debugging. */}
                    {st.token && surface.value !== "card" ? <TokenChip token={st.token} /> : null}
                </div>
                : null}
            {/* On-demand plain-English gloss for a code step — CARD's Show-work trace only (the debug panel
                keeps the raw code); needs a utility model. Lives UNDER the (collapsed) step, not inside the
                expand, so you can annotate a call without opening its whole In/Out. */}
            {surface.value === "card" && (st.tool === "exec" || st.tool === "python_exec") && hash && st.seq != null && !st.pending && services().sideCalls(hash)
                ? <CodeExplain hash={hash} seq={st.seq} lang={st.tool === "python_exec" ? "python" : "javascript"} code={codeOf(st)?.text || ""} result={st.result} />
                : null}
            {/* Approval bar at the BOTTOM — after In/Out — so you review the call (its rendered In)
                before the approve/deny controls, and it reads as the last thing to act on. */}
            {gate
                ? <div class={`astep-approve${fading ? " closing" : ""}`} ref={approveRef}>
                    {sheetGrants.length
                        ? <div class="appr-note"><IconWarn /><span>Approving grants this run access to {sheetGrants.map((id, i) => <SheetChip key={i} id={id} />)} for the rest of this session — later calls to {sheetGrants.length === 1 ? "it" : "them"} won't re-prompt.</span></div>
                        : null}
                    {st.askWhy ? <AskWhyLine why={st.askWhy} /> : null}
                    <HostAccessNote st={st} />
                    <JsBridgeNote tool={st.tool} args={st.arguments} why={st.askWhy} />
                    <OutputRaiseNote tool={st.tool} args={st.arguments} />
                    {showGrants ? <GrantCard grants={st.grants!} /> : null}
                    {/* WHAT is being approved, in the same sentence the off-mode card uses. "Approve running
                        `fetch_url`?" named the least interesting part of the call: a person says yes to a HOST or
                        an element, not to a tool. Where a tool has no deterministic intent the old wording stands
                        in — the rendered arguments are directly above either way. */}
                    {intent
                        ? <IntentSentence intent={intent} />
                        : <span class="appr-ask">Approve running <b>{st.tool}</b>?</span>}
                    {/* THE REQUEST STAYS, THE BUTTONS GO, when the runtime no longer holds this gate. `approval.answer`
                        does not refuse one it has forgotten — it resolves nothing and reports it — so the buttons sat
                        there and silently did nothing, which is worse than being told no. What was ASKED is still
                        worth reading, so only the row is replaced. */}
                    {live
                        ? <ApprovalRow grants={!!showGrants} decide={decide} dismissOnly={isRefusedPkgCard(st.renderIn)} filesRule={filesRuleAnswers(st.renderIn)} />
                        : <span class="appr-dead">This run ended before anyone answered, so there is nothing left to approve.</span>}
                </div>
                : null}
            {/* NESTED ASKS: calls made while this step ran that need the person (an ml.sh from an approved exec). Below
                the step, open or not, like the step's own gate: a card for each waiting; the answered ones are the footer below them. */}
            <AskList st={st} hash={hash ?? undefined} live={live} />
        </div>
    );
}

// A turn's PROSE (content) — what the model SAYS this step. Rendered like the final answer: plain
// markdown, EXPANDED by default, no status dot / "thought" label / box. Collapsible via a subtle
// chevron (→ a one-line preview), same affordance the answer bubble uses.
export function TurnProse({ text, ts }: { text: string; ts?: number }) {
    const [collapsed, setCollapsed] = useState(false);
    const p = collapsedPreview(text);
    // The row UNDER the prose, the final answer's own: copy at the right, then the time it was said. `mrow` and
    // `sp` are the answer's classes, so the two read as one family in every view.
    const meta = <div class="mrow prose-meta"><span class="sp" /><CopyBtn text={text} tip="copy markdown" />{ts ? <Stamp ts={ts} /> : null}</div>;
    // Nothing to collapse (a short single-line thought that fits the preview whole) → no toggle chevron; it
    // would only mislead ("expand" reveals nothing). Just render the prose.
    if (!p.more) return <div class="aturn-prose no-toggle"><div class="md" dangerouslySetInnerHTML={{ __html: markdown(text, { math: true }) }} />{meta}</div>;
    return (
        <div class={`aturn-prose${collapsed ? " collapsed" : ""}`}>
            <button class="who-toggle prose-tri" title={collapsed ? "expand" : "collapse"} onClick={() => setCollapsed(v => !v)}>
                <span class={`tri${collapsed ? "" : " open"}`} aria-hidden="true"><IconChevron /></span>
            </button>
            {collapsed
                ? <span class="asst-collapsed" onClick={() => setCollapsed(false)}>{p.text}{p.more ? " …" : ""}</span>
                : <div class="md" dangerouslySetInnerHTML={{ __html: markdown(text, { math: true }) }} />}
            {meta}
        </div>
    );
}
// One turn = the pill + the thinking + the prose + the tool calls it batched.
export function AgentTurn({ turn, max, hash }: { turn: AgentTurnGroup; max?: number; hash?: string }) {
    // A TURN ARRIVING IS THE LOG MOVING, and in the reading view it should look like it. A new turn appearing at
    // full height in one frame is a developer-tooling cut: everything under it jumps and you lose your place in
    // the thing you were reading. It drifts up instead, fast enough not to be in the way.
    //
    // Only a turn that landed WHILE YOU WERE WATCHING (`justArrived`), and captured once on mount: without that
    // test, opening any transcript plays the same animation over fifty items at once, about turns the reader
    // never saw happen.
    // NOT INSIDE A GROUP that is folding it (`InStreak`), as for its tool rows: the turn was on screen before the
    // group formed, and drifting it in again from nothing while the group collapses over it was a row you were
    // reading blinking out and coming back.
    const history = useHistoryPaint();
    const inStreak = useContext(InStreak);
    const [fresh] = useState(() => !inStreak && !history && liveHandoff() == null && justArrived(turn.tools[turn.tools.length - 1]?.ts));
    return (
        <div class={`aturn${fresh ? " fresh" : ""}`}>
            {turn.half === "tools" || (turn.neverStarted?.length && !turn.tools.length && !turn.thought && !turn.reasoning) ? null : <div class="aturn-head"><StepPill step={turn.localStep} max={max} /></div>}
            {turn.reasoning ? <ThoughtBlock thought={turn.reasoning} tokens={turn.reasoningTokens} /> : null}
            {turn.thought ? <TurnProse text={turn.thought} ts={turn.thoughtTs} /> : null}
            {turn.tools.map((st, i) => <HeldStep key={`${st.tool}-${i}`} st={st} slot={i} young={isYoung(hash ?? "", st)}><ToolStep st={st} hash={hash} slot={i} /></HeldStep>)}
            {turn.neverStarted?.length ? <NeverStartedLine names={turn.neverStarted} /> : null}
        </div>
    );
}

// The agent run's setup (model, maxSteps, tools, env/vision/systemAppend, + the resolved
// system prompt) — a collapsed block at the top, the agent analogue of chat's
// OptionsBlock.
// The raw In view: an always-expanded, schema-annotated JSON tree (hover a key with a schema description
// for its docs). A tree isn't selectable like the old text block, so it carries a COPY button. And anything
// that isn't a plain object/array — or that won't serialize — falls back to the old code renderer, which is
// always valid + copyable. `args` is already a parsed value off the bus, so this is belt-and-braces.
export function RawArgs({ args, schema }: { args: unknown; schema?: JsonSchemaNode }) {
    let json = "", ok = true;
    try { json = pretty(args ?? {}); } catch { ok = false; }   // circular / non-serialisable → use the fallback
    const tree = ok && !!args && typeof args === "object";
    return <div class="jt-args">
        {tree ? <JsonNode v={args} schema={schema} allOpen defaultOpen /> : <Code text={ok ? json : String(args)} lang="json" />}
    </div>;
}

/** The text `RawArgs` would copy — so the copy button can live on the CELL, outside the scrolling area,
 *  while still offering exactly what the view below it shows. */
export function rawArgsText(args: unknown): string {
    try { return pretty(args ?? {}); } catch { return String(args); }
}

// The agent's full tool definitions — name, approval/vision badges, description, and a JSON tree of
// the parameter schema the model actually sees. Older debug events carry names only; those degrade
// to just the head + description (no tree), since parameters weren't plumbed through then.
export function ToolDefCard({ t }: { t: DebugAgentConfig["tools"][number] }) {
    const [open, setOpen] = useState(false);   // collapsed → just the tool name + badges
    const hasBody = !!(t.description || t.parameters);
    return <div class="tooldef">
        <div class={`tooldef-head${hasBody ? " clickable" : ""}`} role={hasBody ? "button" : undefined} onClick={hasBody ? () => setOpen(v => !v) : undefined}>
            {hasBody ? <span class={`tri${open ? " open" : ""}`} aria-hidden="true"><IconChevron /></span> : null}
            <b class="tooldef-name">{t.name}</b>
            {t.requiresApproval ? <span class="tt tooldef-warn"><IconWarn /><span class="tt-pop wrap left" role="tooltip">Calling this tool requires your approval.</span></span> : null}
            {t.vision ? <span class="tt tooldef-badge">vision<span class="tt-pop wrap left" role="tooltip">A vision tool — it sends a screenshot to a vision-capable model (the agent's own model if it sees, else the OCR/vision reader). Only wired when such a model resolves.</span></span> : null}
        </div>
        {open ? <>
            {t.description ? <div class="tooldef-desc md" dangerouslySetInnerHTML={{ __html: markdown(t.description) }} /> : null}
            {t.parameters ? <div class="tooldef-params"><JsonNode k="parameters" v={t.parameters} defaultOpen={false} /></div> : null}
        </> : null}
    </div>;
}
/** The agent's full TOOL DEFINITIONS — name, badges, description, and a tree of the parameter schema
 *  the model actually sees. Shared by a run's "agent options" block and the Settings server-tool
 *  browser, so a remote tool and a local one are read the same way rather than in two dialects. */
export function ToolDefsView({ tools }: { tools: DebugAgentConfig["tools"] }) {
    return <div class="tooldefs">{tools.map((t, i) => <ToolDefCard key={i} t={t} />)}</div>;
}

/** WHAT THIS RUN WAS GIVEN — the system prompt, the toolset, maxSteps, vision, systemAppend, streaming, and
 *  every option that shapes behaviour. The first thing to read when a run did something surprising:
 *  usually it was configured to. */
export function AgentOptionsBlock({ s }: { s: Session }) {
    const c = s.agentConfig;
    const [open, setOpen] = useState(false);
    if (!c) return null;
    // The full defs (description + parameter schema) are only in newer events; older ones carry names
    // only, so the "show tool defs" viewer would just repeat the summary line — hide it then.
    const hasToolDefs = c.tools.some(t => t.description || t.parameters);
    const lines = [`model: ${s.model || "default"}`, `maxSteps: ${c.maxSteps}`, `streaming: ${c.stream ? "on" : "off"}`];
    if (c.think != null) lines.push(`think: ${c.think}`);
    if (!c.env) lines.push("env: false");
    // Vision: what was PASSED + what RESOLVED — the debug line for "native / delegated / no-vision run".
    // `passed`: auto (null) · true (forced native) · false (off) · "model" (forced reader). `driverSees` +
    // `visionModel` are the resolved facts (newer events); fall back to just the passed value for old ones.
    if (c.vision === false) {
        lines.push("vision: false");
    } else if (c.driverSees !== undefined || c.visionModel !== undefined) {
        const passed = c.vision === true ? "true (forced native)" : typeof c.vision === "string" ? `${JSON.stringify(c.vision)} (forced reader)` : "auto";
        const resolved = c.driverSees ? "local-sees: yes (native)" : c.visionModel ? `local-sees: no · reader: ${c.visionModel}` : "local-sees: no · no reader";
        lines.push(`vision: ${passed} · ${resolved}`);
    } else if (c.vision != null && c.vision !== true) {
        lines.push(`vision: ${JSON.stringify(c.vision)}`);
    }
    if (c.systemAppend) lines.push(`systemAppend: ${truncate(c.systemAppend, 140)}`);
    // The full-defs viewer below lists every tool; only fall back to a one-line names summary when
    // those defs aren't available (older events), so the two don't duplicate.
    if (!hasToolDefs) lines.push(`tools (${c.tools.length}): ${c.tools.map(t => t.name + (t.requiresApproval ? " ⚠" : "")).join(", ")}`);
    // Vision wasn't disabled, yet nothing vision-capable got wired → no reader
    // resolved, so look/locate silently aren't available. Flag it.
    const noVision = c.vision !== false && !c.tools.some(t => t.vision);
    return (
        <div class="block agent-opts">
            <div class="block-head" role="button" onClick={() => setOpen(v => !v)}>
                <span class={`tri${open ? " open" : ""}`} aria-hidden="true"><IconChevron /></span>
                <span class="block-label">agent options</span>
                {noVision ? <span class="tt arg-warn"><IconWarn />no vision<span class="tt-pop wrap left" role="tooltip">No vision-capable model resolved (agent model → OCR model). The look and locate tools aren't available this run; set an OCR/vision model in Settings → Models.</span></span> : null}
            </div>
            {open
                ? <div class="tbody">
                    {noVision ? <div class="tt tt-row arg-issues"><IconWarn /><span>visual tools unavailable — no vision model (set an OCR/vision model in Settings → Models)</span><span class="tt-pop wrap left" role="tooltip">ml.agent couldn't resolve a vision reader, so look/locate weren't wired.</span></div> : null}
                    <pre class="opts">{lines.join("\n")}</pre>
                    {/* Sections that OPEN, not buttons that inject a box: same disclosure the rest of the
                        panel uses, so a chevron means the same thing everywhere. */}
                    <div class="sys-block">
                        <Disclosure label={<>system prompt{c.customSystem ? " (custom)" : ""}</>}>
                            <Code text={c.system} lang="markdown" />
                        </Disclosure>
                    </div>
                    {hasToolDefs
                        ? <div class="sys-block">
                            <Disclosure label="tool definitions" note={`${c.tools.length}`}>
                                <ToolDefsView tools={c.tools} />
                            </Disclosure>
                        </div>
                        : null}
                </div>
                : null}
        </div>
    );
}

// A mid-run steer's delivery indicator: a small badge on the bubble telling you whether the LETTERBOXED
// message has actually reached the agent yet. `undefined` = not a steer (initial task / follow-up), render
// nothing. Queued pulses; seen is a solid check. Same markup in both surfaces (DevTools + HUD).
export function SteerSeen({ seen }: { seen: boolean }) {
    return (
        <span class={`steer-seen tt ${seen ? "on" : "wait"}`} aria-label={seen ? "Seen by the agent" : "Queued — not picked up yet"}>
            {seen
                ? <svg viewBox="0 0 24 24" width="11" height="11" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" d="M20 6 9 17l-5-5" /></svg>
                : <span class="steer-dot" aria-hidden="true" />}
            <span class="tt-pop left" role="tooltip">{seen ? "Seen — the agent picked this up" : "Queued — the agent hasn't picked this up yet (delivered at its next step)"}</span>
        </span>
    );
}

/** A user message in the conversation — the initial task, a follow-up run()'s task, or a mid-run say().
 *  They render as "you"; a mid-run steer additionally carries a `steer` delivery indicator (queued/seen).
 *  With a `display` (context was folded into `text`), it shows what was typed and the attachment, and a
 *  rendered/raw switch to the exact `text` the model got. Without one, `text` IS what was typed: no switch.
 *  `pin` is the key the prompt pin finds it by (`promptsOf`, prompt-pin.tsx). A `site` sent it (the site's name is its
 *  speaker); a `task` is a detached call's result the run inbox carried to the model (docs/spec/ASYNC_CALLS.md): no one
 *  typed it, so the task's id is its speaker.
 *  @group sidebar/transcript
 *  @gallery you {"text": "Build it and run the tests.", "ts": 0}
 *  @gallery site {"text": "Summarise this page.", "ts": 0, "site": "https://news.example"}
 *  @gallery task {"text": "[task t1a2b3c done after 47 s: ml.sh exit 0, ok; stdout @tool:3f9a2c1 (2418 B): \"Compiling…\"; stderr empty]", "ts": 0, "task": "t1a2b3c"} */
export function UserBubble({ text, ts, images, steer, display, site, task, pin }: { text: string; ts: number; images?: string[]; steer?: { seen?: boolean }; display?: PromptDisplay; site?: string; task?: string; pin?: string }) {
    const [raw, setRaw] = useState(false);
    const shown = display && !raw ? display.typed : text;
    return (
        <ArrivingMsg ts={ts}>
            <div class={`msg user${shown || display ? "" : " no-text"}${site ? " from-site" : ""}${task ? " from-task" : ""}`} data-prompt={pin}>
                {/* A message a SITE sent carries its name, never "you" (docs/spec/SITE_ACCESS_SLICE3.md, Q2a). */}
                <div class="mrow"><span class="who">{task ? `task ${task}` : site ? hostOf(site) : "you"}</span>{steer ? <SteerSeen seen={!!steer.seen} /> : null}{display ? <RawToggle raw={raw} onRaw={setRaw} tips={PROMPT_RAW_TIPS} /> : null}<span class="sp" />{shown ? <UserActions text={shown} editable={!task} /> : null}<Stamp ts={ts} /></div>
                {shown ? <UserText text={shown} marks={!raw} cuts={display && !raw ? display.cuts : undefined} /> : null}
            </div>
            <SentImages images={images} />
            {display && !raw ? <SentContext context={display.context} /> : null}
            <SentAsIs names={display?.asIs} />
        </ArrivingMsg>
    );
}

// The absolute destination of a `navigate` step (the resolved URL the action render carries, else the raw arg).
export const navTargetOf = (st: AgentStep): string => {
    const ri = st.renderIn;
    if (ri && ri.type === "action" && typeof ri.target === "string" && ri.target) return ri.target;
    const u = st.arguments?.url;
    return typeof u === "string" ? u : "";
};
// host + path for a compact label; the full URL rides the title tooltip.
export const prettyUrl = (url: string): string => {
    try { const u = new URL(url); return u.host + (u.pathname !== "/" ? u.pathname : "") + u.search; } catch { return url; }
};
// A page-transition marker in the run log — the moment the agent left this document and the run RE-ADOPTED the
// new one (a cross-page/-domain nav). Like Claude Code's context-compaction rule: a horizontal divider that
// makes the seam legible when reading a run that spans pages, distinct from the `navigate` tool call above it.
export function NavDivider({ url }: { url: string }) {
    return (
        <div class="nav-divider" title={url}>
            <span class="nav-rule" aria-hidden="true" />
            <span class="nav-label">
                <svg class="nav-ico" viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M4 12h13M13 6l6 6-6 6" /></svg>
                navigated to <b class="nav-url">{prettyUrl(url)}</b> · session resumed
            </span>
            <span class="nav-rule" aria-hidden="true" />
        </div>
    );
}

/**
 * WHERE A RUN WAS CONTINUED PAST ITS STEP CAP — a seam, not an ending.
 *
 * A capped run that someone pressed Continue on keeps its "stopped at its step cap" answer, and the steps of the
 * next stretch are appended under it. Read top to bottom that is a run announcing it has stopped and then going
 * on, and the question it provokes is "did I ask for that?". Which is a question about a budget, so the seam
 * answers it with the budget: what it stopped at, and what it was given.
 *
 * It REPLACES the answer rather than sitting beside it, because that answer is boilerplate the runtime wrote
 * ("Stopped at the 10-step cap without finishing") and the divider says strictly more. Its text is kept in the
 * tip, and both exports still carry the answer whole — the standing rule is that a view may be quiet, never that
 * something becomes unavailable.
 *
 * Only a hitCap stop, and only once the run has gone PAST it. Not "is this the latest answer", which stays true
 * for the whole continued stretch and would collapse the seam only when the run finally ended — long after the
 * reader met the confusing version.
 */
export function CapDivider({ stoppedAt, granted, text }: {
    /** the step count it stopped at, which is the cap it hit */
    stoppedAt: number;
    /** the budget the next stretch was given, when a cap raise was recorded for this seam */
    granted?: number;
    /** the answer this replaces, kept readable */
    text?: string;
}) {
    return (
        <div class="nav-divider cap-divider">
            <span class="nav-rule" aria-hidden="true" />
            <span class="nav-label" {...cursorTipPlain(text ? `It said: ${text}` : "The run stopped at its step cap here, and was continued.")}>
                <svg class="nav-ico" viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M5 5v14M10 12h9m-4-4 4 4-4 4" /></svg>
                stopped at <b class="nav-url">{stoppedAt} steps</b>
                {granted != null ? <> · continued with <b class="nav-url">{granted}</b></> : <> · continued</>}
            </span>
            <span class="nav-rule" aria-hidden="true" />
        </div>
    );
}

/**
 * A RESUME divider in the run log: the session was picked up again on a different page, after a gap.
 *
 * Distinct from {@link NavDivider}, which marks the agent walking to a new page inside one run. This is the run
 * having STOPPED and been continued somewhere else, possibly days later, and the difference matters to a reader:
 * everything above it describes a page that is no longer there, and the model was told so too. What did not
 * survive is in the tip rather than the line, because it is a list and the line is a seam.
 * @group sidebar/transcript
 * @gallery kept {"r":{"id":"a-r1","ts":1800000000000,"afterMs":5400000,"dropped":["the page's state object"],"python":{"kept":{"count":12}}}}
 * @gallery reset {"r":{"id":"a-r2","ts":1800000000000,"fromUrl":"https://shop.example.com/pricing","afterMs":93600000,"dropped":["the page's state object"],"python":{"reset":{"at":1799990000000,"reason":"tab-closed","names":["df","prices","model","totals"],"total":12}}}}
 * @gallery gone {"r":{"id":"a-r3","ts":1800000000000,"url":"https://docs.example.net/changelog","afterMs":600000,"dropped":["the page's state object"],"python":{"gone":true}}}
 */
export function ResumeDivider({ r }: { r: NonNullable<Session["resumes"]>[number] }) {
    // What the run's Python kept, under the seam (TABLESS_RUN.md, "As built, part 6"): text nodes only, a name is the cell's own text.
    const py = r.python ? pythonResumeParts(r.python) : null;
    return (
        <>
        <div class="nav-divider resume-divider">
            <span class="nav-rule" aria-hidden="true" />
            <span
                class="nav-label"
                {...cursorTipOn(
                    <span>
                        <b>What did not survive</b>
                        <ul class="resume-lost">{r.dropped.map((d) => <li key={d}>{d}</li>)}</ul>
                        {r.kept?.length ? <><b>Kept</b><ul class="resume-kept">{r.kept.map((k) => <li key={k}>{k}</li>)}</ul></> : null}
                        {r.fromUrl ? <span class="resume-from">was {r.fromUrl}</span> : null}
                    </span>,
                )}
            >
                <svg class="nav-ico" viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M3 12a9 9 0 1 0 3-6.7M3 4v4h4" /></svg>
                {r.url ? <>resumed on <b class="nav-url">{prettyUrl(r.url)}</b></> : "resumed with no tab"} · after {fmtDur(r.afterMs)}
            </span>
            <span class="nav-rule" aria-hidden="true" />
        </div>
        {py ? <div class="resume-python">{py.lead}{py.at !== undefined ? <Stamp ts={py.at} /> : null}{py.tail}</div> : null}
        </>
    );
}

// Every per-call usage sample a session recorded — see `usageSamples`, which is shared with the context
// gauge sitting next to this bar. It was a near-copy here that read both collections while the gauge read
// one, which is how a session could show its spend and no gauge at all.

// The DevTools bottom-bar run-stats readout: cumulative in/out token SPEND and the generation rate, with a
// hover tooltip recording HOW the rate was measured (Ollama generation time vs wall-clock incl. network). Each
// figure is independently toggled in Settings → Appearance (chrome.storage.local prefs); with both off, or no
// usage reported yet, it renders nothing. Panel chrome — the HUD card has no such bar.
export function RunStatsBar({ s }: { s: Session }) {
    // SUBSCRIBED TO `rev`, and the read is kept in the output (a bare read is dropped by the minifier). This component reads
    // the stats signals, which makes @preact/signals memoize it on its props, and `s` is the same mutated object for the
    // whole run: without its own subscription the bar skipped every re-render the transcript got and froze mid-run.
    const r = rev.value;
    const rs = runStats(usageSamples(s));
    // The call streaming now counts as it goes, from the engine's running total. `in` and the rate stay per finished call:
    // the prompt count and the generation time only arrive with the call's usage.
    const live = liveOutTokens(s);
    const tps = fmtTokPerSec(rs);
    const showTok = showStatsTokens.value && (rs.calls > 0 || live > 0);
    const showTps = showStatsTps.value && tps != null;
    if (!showTok && !showTps) return <span data-rev={r} hidden />;
    return (
        <div class="run-stats tt" role="status" aria-label="run token stats" data-rev={r}>
            {/* Two figures, each with its own direction. One ↕ for the pair meant the arrow said "tokens"
                and the WORDS carried the direction — which is backwards for something read in passing. */}
            {showTok ? <>
                <span class="rstat"><span class="rstat-ic" aria-hidden="true"><IconIn /></span>{rs.inTokens.toLocaleString()} in</span>
                <span class="rstat"><span class="rstat-ic" aria-hidden="true"><IconOut /></span>{(rs.outTokens + live).toLocaleString()} out</span>
            </> : null}
            {showTps ? <span class="rstat rstat-tps">{tps}</span> : null}
            <span class="tt-pop left" role="tooltip">{runStatsProvenance(rs)}</span>
        </div>
    );
}

/** A whole agent run, as a transcript: the task, each turn's thinking and tool steps, and the answer.
 *  A multi-turn session reads as a chat log, with the follow-ups interleaved where they arrived.
 *  @gallery grouped, thinking before the answer {"s":{"hash":"abc12345","model":"model","tag":"session","createdTs":1,"lastTs":2,"status":"done","kind":"agent","task":"Write an exec so I see how it renders","config":{"system":"s","model":"model","think":true,"schema":false,"toolIds":[],"maxTokens":1,"save":false},"turns":[],"steps":[{"step":1,"seq":1,"reasoning":"The timeline needs its comments read, so survey the page first and look at what the markup gives.","usage":{"reasoningTokens":136}},{"step":1,"seq":1,"tool":"exec","args":{"code":"document.title"},"result":"ok","ts":1,"status":"ok"},{"step":2,"seq":2,"reasoning":"That selector matched nothing, so anchor on the id prefix instead.","usage":{"reasoningTokens":51}},{"step":2,"seq":2,"tool":"exec","args":{"code":"document.title"},"result":"ok","ts":1,"status":"ok"},{"step":3,"seq":3,"reasoning":"Both calls agree now; say what the second revised and why, then show the code.","usage":{"reasoningTokens":66}}],"answers":[{"text":"Here is a read-only survey of the page.","ts":2,"atStep":3,"status":"done"}]}}
 *  @gallery cut call and calls that never started {"s":{"hash":"abc12345","model":"model","tag":"session","createdTs":1,"lastTs":2,"status":"done","kind":"agent","task":"Open the pricing page","config":{"system":"s","model":"model","think":false,"schema":false,"toolIds":[],"maxTokens":1,"save":false},"turns":[],"steps":[{"step":1,"seq":1,"tool":"exec","arguments":{"code":"document.title"},"result":"The run was stopped while this call ran, so there is no result. It may or may not have taken effect.","resumeResult":true,"neverStarted":["fetch_url"],"ts":1},{"step":2,"neverStarted":["exec","read_page"],"ts":2}],"answers":[{"text":"Stopped.","ts":3,"atStep":2,"status":"done"}]}}
 *  @gallery grouped, no final answer {"s":{"hash":"abc12345","model":"model","tag":"session","createdTs":1,"lastTs":2,"status":"done","kind":"agent","task":"Write an exec so I see how it renders","config":{"system":"s","model":"model","think":true,"schema":false,"toolIds":[],"maxTokens":1,"save":false},"turns":[],"steps":[{"step":1,"seq":1,"reasoning":"The timeline needs its comments read, so survey the page first and look at what the markup gives.","usage":{"reasoningTokens":136}},{"step":1,"seq":1,"tool":"exec","args":{"code":"document.title"},"result":"ok","ts":1,"status":"ok"},{"step":2,"seq":2,"reasoning":"That selector matched nothing, so anchor on the id prefix instead.","usage":{"reasoningTokens":51}},{"step":2,"seq":2,"tool":"exec","args":{"code":"document.title"},"result":"ok","ts":1,"status":"ok"},{"step":3,"seq":3,"reasoning":"Both calls agree now; say what the second revised and why, then show the code.","usage":{"reasoningTokens":66}}],"answers":[{"text":"Stopped at the step cap.","ts":2,"atStep":3,"status":"done","hitCap":true}]}}
 */
export function AgentRunView({ s }: { s: Session }) {
    // Skip an empty step group — one carrying only a usage sample (final-answer token counts), no
    // thought/reasoning/tool. KEEP a reasoning-only turn (the final-answer turn shows its thinking here).
    const groups = groupTurns(s.steps || []).filter(t => t.thought || t.reasoning || t.tools.length || t.neverStarted?.length);
    // The whole session is a CHAT LOG: user messages (task + follow-ups + says) and answers interleaved
    // with the turn step-groups, ordered by step position. `atStep + fraction` slots an answer just after
    // its turn's steps, and a following user message just after that.
    const lastAnswerTs = (s.answers && s.answers.length) ? s.answers[s.answers.length - 1].ts : -1;
    const answers = s.answers || [];
    // A tool-name ALIAS (`@tool:python_exec`) in a PRIOR answer must resolve within THAT turn's steps, not the
    // whole run — else it drifts to a later turn's call. The turn's steps are the groups between the previous
    // answer's boundary and this one's (mirrors buildRunBlocks' segmentation). The LATEST answer is NOT scoped
    // (undefined → whole run): a tool-name alias means "that tool's latest call", and a follow-up answer
    // legitimately cites a tool it ran in an EARLIER turn (e.g. "show me how you computed this" → the prior
    // python_exec). Per-turn-scoping the latest answer was the bug that made such a cross-turn citation show
    // "unresolved" in the DevTools panel while the HUD (which passes no scope for the final answer) resolved it.
    const scopeFor = (i: number): AgentStep[] => {
        const lo = i > 0 ? answers[i - 1].atStep : -Infinity;
        const hi = answers[i].atStep;
        return groups.filter(g => g.step > lo && g.step <= hi).flatMap(g => g.tools);
    };
    // A CAP STOP THE RUN WENT PAST is a seam, not an ending (see CapDivider). "Has the run gone past it" and not
    // "is this the latest answer": the latter stays true for the whole continued stretch, so the collapse would
    // happen only when the run finally ended — long after the reader met the version that reads as a contradiction.
    const continuedPast = (a: NonNullable<Session["answers"]>[number]): boolean =>
        !!a.hitCap && !a.cancelled && !a.error && groups.some(g => g.step > a.atStep);
    // The budget granted AT THIS SEAM: the first raise that falls between this answer and the NEXT one. Not
    // `s.maxSteps`, which is only the latest and would label the first of two seams with the second grant — and
    // bounded on both sides rather than merely "the first raise after this", which puts every later grant on the
    // earliest seam the moment a run is continued twice.
    const grantedAt = (a: NonNullable<Session["answers"]>[number], i: number): number | undefined => {
        const until = answers[i + 1]?.ts;
        return (s.capRaises || []).find(c => c.ts >= a.ts && (until == null || c.ts < until))?.maxSteps;
    };
    const answer = (a: NonNullable<Session["answers"]>[number], key: string, i: number) =>
        continuedPast(a)
        ? <CapDivider key={key} stoppedAt={a.atStep} granted={grantedAt(a, i)} text={a.text || undefined} />
        : a.error
            // RETRY on the latest failure only, and not while something is already running — the same guard
            // Continue uses, for the same reason: resuming an old buried failure would re-run a turn the reader
            // has since moved past, and a live run has nothing to resume.
            ? <ReplyBubble key={key} content="" status="err" model={s.model} profile={sessionProfile(s)} ts={a.ts} error={a.error} label="run failed"
                retry={a.ts === lastAnswerTs && s.status !== "pending" ? { hash: s.hash } : undefined} />
            : <ReplyBubble key={key} content={a.text} status={a.status} model={s.model} profile={sessionProfile(s)} ts={a.ts} tokenRun={s} tokenScope={a.ts === lastAnswerTs ? undefined : scopeFor(i)} latest={a.ts === lastAnswerTs}
                label={a.cancelled ? "cancelled" : a.hitCap ? "stopped at its step cap" : undefined} capped={a.hitCap || a.cancelled}
                // Only the LATEST answer, and only a step-cap stop (not a cancel/error), offers Continue — resuming
                // an old buried answer would be confusing, and a live run has nothing to resume.
                resumeCap={a.hitCap && !a.cancelled && a.ts === lastAnswerTs && s.status !== "pending" && services().canContinue(s.hash) ? { hash: s.hash, steps: s.maxSteps || 20 } : undefined} />;
    // Answers AND says share the same positional base (atStep + 0.5 = "after this turn's steps"); the TS
    // breaks the tie. A fixed answer-before-say fraction was wrong: when a turn runs no tool steps (a plain
    // chat-style reply, or a cancel), every answer/say lands at the SAME atStep, so the fraction forced ALL
    // answers ahead of ALL says regardless of when they actually happened. ts is the authoritative order.
    // Does the RUNTIME still think this run is going? `s.status` is this client's reduction of the event stream and
    // stays `pending` for ever when a run dies without a terminal event.
    //
    // SUBSCRIBED TO `rev` BECAUSE OF THIS, and the read is kept in the output (a bare one is dropped by the
    // minifier) — the same shape `RunStatsBar` already needs. The seam answers out of the runtime's index, which is
    // a signal, and reading one here makes @preact/signals memoize this component on its props; `s` is the same
    // mutated object for the whole run, so without its own subscription it stops re-rendering from the parent's
    // cascade. That cascade is how a GROWN WINDOW reaches the screen, and the symptom is silent and specific: a
    // citation to a step outside the window pages it back in, the window grows, nothing repaints, and the click
    // appears to do nothing. Which is the exact failure `reveal` exists to prevent.
    const r = rev.value;
    const runLive = services().stillLive(s.hash);
    // A step still moving (just decided, or just started) is not grouped yet; when the first of them is let go, this draws again.
    if (s.liveStream?.calls?.length) noteStreamed(s.hash, s.liveStream.step);
    const foldWait = foldPauseOwed();
    const settleIn = noteSteps(s.hash, s.steps || []);
    useEffect(() => { const ms = Math.min(settleIn || Infinity, foldWait || Infinity); if (ms === Infinity) return; const t = setTimeout(() => { rev.value++; }, ms + 20); return () => clearTimeout(t); });
    const items: { pos: number; ts: number; el: preact.JSX.Element; weight?: number }[] = [
        { pos: -1, ts: s.createdTs, el: <UserBubble key="task" pin="task" text={s.task || ""} ts={s.createdTs} images={s.taskImages} display={s.taskDisplay} site={s.site} /> },
        // A RUN OF THE SAME TOOL folds into one row in the reading view — eight `exec` rows with empty previews say
        // "exec" eight times, and the busy view is the developer's whole trace and keeps all of them. The fold only
        // happens once the streak has ENDED, so a live run is never collapsing out from under you.
        // Design and every clause behind it: tmp/design-tool-streaks.md.
        // `breaks` is every position something ELSE is interleaved at — an answer (including a cap seam) and the
        // reader's own messages. A fold that spans one leaves that item rendering below the whole block, which is
        // how a "stopped at its step cap" seam ended up under the seven steps it sat in the middle of.
        ...((runGoing => focusMode.value
            ? foldStreaks(groups, { live: runGoing, all: groupAllTools.value, finals: answers.filter(a => !a.hitCap && !a.cancelled && !a.error && a.text).map(a => a.atStep), settling: (st) => isSettling(s.hash, st), breaks: [...answers.map(a => a.atStep), ...(s.says || []).map(m => m.atStep)] })
            : groups)(s.status === "pending" && runLive)).map(g =>
            "kind" in g
                // `live` is the same answer `foldStreaks` is given, and it is what lets the streak tell a fold
                // happening IN VIEW (collapse the rows you were reading) from one drawn into a transcript you just
                // opened (already folded, no animation).
                ? { pos: g.step, ts: 0, weight: g.turns.length, el: <StepStreak key={`k${g.step}`} s={g} render={t => <AgentTurn key={`t${t.step}${t.half ?? ""}`} turn={t} max={s.maxSteps} hash={s.hash} />} /> }
                : { pos: g.step, ts: 0, el: <AgentTurn key={`t${g.step}${g.half ?? ""}`} turn={g} max={s.maxSteps} hash={s.hash} /> }),
        // A page-transition divider right after each SUCCESSFUL navigate turn (skip a denied/errored one — the
        // page didn't actually change). Sits at step+0.3: after the navigate group, before its next turn/answer.
        ...(s.steps || []).filter(st => st.tool === "navigate" && st.approval !== "denied" && !!st.result && !st.result.startsWith("Error") && !!navTargetOf(st))
            .map((st, i) => ({ pos: (st.step || 0) + 0.3, ts: 0, el: <NavDivider key={`nav${i}-${st.seq ?? st.step}`} url={navTargetOf(st)} /> })),
        // A RESUME lands after the last turn that had already happened when it did — a step has no timestamp of
        // its own here, so the position is the newest step at or before the resume, and +0.6 puts it past that
        // turn's answer (0.5) rather than between the turn and its own reply.
        ...(s.resumes || []).map((r, i) => ({
            pos: ((s.steps || []).filter(st => (st.ts || 0) <= r.ts).reduce((m, st) => Math.max(m, st.step || 0), -1)) + 0.6,
            ts: r.ts,
            el: <ResumeDivider key={`r${i}-${r.id}`} r={r} />,
        })),
        // The newest answer waits out the pause after a collapse, like the stream it came from (live-hold.tsx): a model that finishes inside the fold would draw it over the motion.
        ...(s.answers || []).map((a, i) => ({ pos: a.atStep + 0.5, ts: a.ts, el: answer(a, `a${i}`, i), held: i === (s.answers?.length ?? 0) - 1 && foldWait > 0 })).filter((it) => !it.held),
        // A task's result is drawn twice and CSS shows one: the calm line, or the dev view's labelled bubble (task-line.tsx).
        ...(s.says || []).map((sy, i) => ({ pos: sy.atStep + 0.5, ts: sy.ts, el: sy.task
            ? <div key={`s${i}`} class="task-say"><TaskResultLine task={sy.task} text={sy.text} end={sy.taskEnd} /><div class="task-dev"><UserBubble pin={`s${i}`} text={sy.text} ts={sy.ts} task={sy.task} /></div></div>
            : <UserBubble key={`s${i}`} pin={`s${i}`} text={sy.text} ts={sy.ts} images={sy.images} steer={sy.id ? { seen: sy.seen } : undefined} display={sy.display} site={sy.site} /> })),
        // The worker's quiet lines (a start a page this run opened asked for, Q17).
        ...(s.notes || []).map((n, i) => ({ pos: n.atStep + 0.5, ts: n.ts, el: <div key={`n${i}`} class="arun-note">{n.text}</div> })),
    ].sort((a, b) => a.pos - b.pos || a.ts - b.ts);
    // Only the newest items are drawn: a long run costs as much DOM as it has steps, and a step with a screenshot or
    // a table costs several times a chat turn (transcript-window.tsx).
    // A folded streak weighs its MEMBERS, not one: the fold is a reading affordance and must not quietly hand the
    // window a hundred turns it was built to hold back.
    const { drawn, hidden } = tail(items, s.hash, (it) => it.weight ?? 1);
    return (
        <>
            <span data-rev={r} hidden />
            <AgentOptionsBlock s={s} />
            <EarlierInThread sessionKey={s.hash} hidden={hidden} />
            {drawn.map(it => it.el)}
            {runLive ? <HeldLive ls={s.liveStream} landed={(step) => callsLanded(s, step)} render={(ls, rest, leaving) => <LiveStream ls={ls} s={s} rest={rest} leaving={leaving} />} /> : null}
            <StartAskCard s={s} />
            <SiteWaitPrompt s={s} />
            {/* THE RUN SAYS HOW IT ENDED, or the transcript simply stops. A run that died without a terminal event
                leaves nothing after its last step, so the page went on claiming it was running — and when the
                runtime settled it, the only place that said so was the row in the list. One of them was a history
                and the other a state, both true and neither reconcilable from the other. */}
            {s.status === "pending" && !runLive
                ? <div class="arun-cut">This run was interrupted. It never reported how it ended, so what is above is everything it got through.</div>
                : null}
            <PendingSlot on={s.status === "pending" && runLive} s={s} />
        </>
    );
}

// The model's LIVE output while the current step streams (opt-in stream:true) — fed into the SAME container
// SHAPES the finished run uses, so when the step resolves there's no jarring jump: the reasoning into an
// `.aturn` group (StepPill + a live `ThoughtBlock`, ticking count, expand to watch), the reply into the real
// `ReplyBubble` in streaming mode (model chip + content + a live pulse). Cleared the instant the step's real
// events land (the reducer nulls liveStream on agent-step/agent-result).
export function LiveStream({ ls, s, rest, leaving }: { ls: NonNullable<Session["liveStream"]>; s: Session; /** only the calls that have no step yet: the turn's thinking is drawn by the turn that has landed */ rest?: boolean; /** call indexes folding away */ leaving?: ReadonlySet<number> }) {
    if (!ls.reasoning && !ls.content && !ls.calls?.length) return null;
    if (ls.content) noteLiveAnswer(s.hash);
    // AN ANSWER WRITTEN AS A CALL is the reply all the same. The reading view draws it as one (the words fading in, and
    // the settled answer taking over in place); the detailed view keeps the call. Both are drawn and CSS hides one
    // (`.live-answer`, sidebar.css), as every calm/focus difference is a hide.
    const answer = (ls.calls || []).map(liveCallView).find((v, i) => ls.calls![i].name === "answer" && v.kind === "text" && v.as === "markdown" && v.text);
    const answerText = answer?.kind === "text" ? answer.text : "";
    if (answerText) noteLiveAnswer(s.hash);
    return (
        <>
            {/* The turn as it will land: the pill, the thinking, then the calls being written (`LiveCall`), each in the
                place its step takes once the call is parsed. */}
            {ls.reasoning || ls.calls?.length
                ? <div class="aturn">
                    {rest ? null : <div class="aturn-head"><StepPill step={ls.localStep ?? ls.step} max={s.maxSteps} /></div>}
                    {ls.reasoning && !rest ? <ThoughtBlock thought={ls.reasoning} tokens={ls.reasoningTokens} live /> : null}
                    {(ls.calls || []).map((c) => <LiveCall key={c.index} call={c} leaving={leaving?.has(c.index)} queued={rest} />)}
                  </div>
                : null}
            {ls.content ? <ReplyBubble content={ls.content} status="ok" model={s.model} profile={sessionProfile(s)} ts={ls.step /* unused while streaming */} streaming /> : null}
            {answerText && !ls.content ? <div class="live-answer"><ReplyBubble content={answerText} status="ok" model={s.model} profile={sessionProfile(s)} ts={ls.step} streaming /></div> : null}
        </>
    );
}

/**
 * How many of the calls the model wrote in turn `step` have a step now (one per call, in order), and Infinity once nothing more
 * will come of them: the run has ended, or a later turn has begun. What the held live cells wait on.
 */
export function callsLanded(s: Session, step: number): number {
    const steps = s.steps || [];
    if (s.ended || steps.some((st) => st.step > step)) return Infinity;
    return steps.filter((st) => st.step === step && st.tool && !isYoung(s.hash, st)).length;
}

/**
 * The live footer while the run is live, and for the length of its fade after: a surface that fades it out declares
 * how long on the node (`--pending-out-ms`, the reading view's), and the footer is held that long saying what it last
 * said (`leaving`). A surface that declares nothing drops it in the same render, as it always did.
 */
function PendingSlot({ on, s }: { on: boolean; s: Session }) {
    const node = useRef<HTMLDivElement>(null);
    const [held, setHeld] = useState(false);
    const was = useRef(on);
    // Decided DURING render, from the node still on screen: a frame without the footer before the hold began would be
    // the pop this exists to remove.
    if (was.current && !on && !held && cssDurationMs(node.current, "--pending-out-ms") > 0) setHeld(true);
    was.current = on;
    useEffect(() => {
        if (!held) return;
        if (on) { setHeld(false); return; }
        const t = setTimeout(() => setHeld(false), cssDurationMs(node.current, "--pending-out-ms"));
        return () => clearTimeout(t);
    }, [held, on]);
    return on || held ? <PendingNote s={s} leaving={!on} rootRef={node} /> : null;
}

/** The live footer of a running agent: what it is doing now, and how long. Its bar is a browser-native motif — the thin
 *  indeterminate "page is loading" sweep an SPA shows on navigation — so an active run reads as the browser working.
 *  When the run is BLOCKED on your approval it swaps to a breathing amber bar (no forward motion) + "waiting…", so
 *  paused-needs-you vs actively-running is legible at a glance from colour + motion. */
export function PendingNote({ s, leaving = false, rootRef }: { s: Session;
    /** the run has stopped being live: draw what was last said, faded out by the surface */
    leaving?: boolean; rootRef?: preact.RefObject<HTMLDivElement> }) {
    // Blocked = a step is still awaiting the gate AND you haven't decided it yet (decidedSteps flips
    // the instant you click, before the tool's DONE event clears awaitingApproval).
    const blocked = (s.steps || []).some(st => st.pending && st.awaitingApproval && !(st.seq != null && decidedSteps.has(stepKey(s.hash, st.seq))));
    // THIS turn's steps, not the session's. A follow-up starts a new loop, and the footer went on reporting
    // the previous one — "running · 4 steps" under a prompt sent a moment ago, describing work that had
    // finished before it was typed. Same boundary the orb's own activity uses.
    const n = turnsRun(currentTurnSteps(s));
    // WHAT IS HAPPENING RIGHT NOW, in the HUD's words — because it is the same event in another rendering.
    // `orbStatus` is already the one pure projection of a run's live state into a phrase ("Waiting for the
    // model…", "Running Python…", a stall's elapsed seconds, a climbing token count), and the orb is where it
    // was worked out. Reading it here is what gives the surfaces parity; deriving a second phrase from the same
    // signals is how the HUD came to say "Waiting for the model… · 56s" while this said "running · 0 steps".
    //
    // Its stall heartbeat and elapsed tick are functions of NOW, so this re-renders on a 1 s beat while the run
    // is live — gated on `blocked` (an approval has nothing ticking) and cleared on unmount, because a timer
    // left behind here keeps the jsdom test runner alive for ever.
    // READ `rev` HERE, deliberately. Giving this component hooks gave it its own update scope, and the
    // session object it is handed is MUTATED in place and bumped through `rev` — so with props shallow-equal
    // the parent's cascade stopped reaching it and the footer froze on whatever it said first (it went on
    // reading "Waiting for the model…" through an approval it was supposed to be announcing). Reading the
    // signal re-renders it on every event, which is what the cascade was doing before the hooks arrived.
    rev.value;
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (blocked || leaving) return;
        const t = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(t);
    }, [blocked, leaving]);
    // `residentNow` is what lets it say "Awakening…" rather than "Waiting for the model…" while tens of GiB
    // go into VRAM — the longest wait there is, and the one that most looks like a hang. It answers
    // `undefined` where no /api/ps reading exists (a remote runtime, or the panel never opened), which
    // orbStatus reads as "we don't know" rather than "not loaded".
    const live = blocked ? null : orbStatus(s, now, services().modelResident(s.hash, s.model), { narration: false });
    // IS THIS THE SAME EVENT, DRAWN TWICE? While the model streams, `LiveStream` is rendering that very text
    // just above — so the orb's phrase is a second copy of it, and the reading view ends up showing the reply
    // and a clone of the reply's first line under it. The HUD needs the phrase (it has no transcript to show
    // the text in); a surface that already draws the stream does not. Marked rather than removed, because the
    // panel is an instrumentation surface where a steady running bar is wanted and the reading view is not:
    // chat.css hides it there. The rule is "a status indicator only where nothing else shows liveness", which also
    // covers a tool in flight: its step pulses just above (`liveShownByTranscript` holds the whole list). And the label
    // is never the model's narrated thought, which this surface prints already; the HUD, with no transcript, keeps it.
    const dup = !blocked && liveShownByTranscript(s);
    // LEAVING, it says what it said last: the run has ended and its state no longer describes a live run, so a
    // phrase read from it now would change under the fade.
    const said = useRef<{ blocked: boolean; dup: boolean; live: boolean; text: ComponentChildren }>({ blocked, dup, live: false, text: null });
    if (!leaving) said.current = { blocked, dup, live: !!(s.liveStream?.reasoning || s.liveStream?.content), text: blocked
        ? "waiting for your approval…"
        : <>{live?.label}<InlineFold text={live?.suffix ?? ""} /><InlineFold class="psteps" text={n > 0 ? ` · ${n} ${n === 1 ? "step" : "steps"}` : ""} /></> };
    const v = said.current;
    return (
        <div ref={rootRef} class={`pending-note${v.blocked ? " blocked" : ""}${v.dup ? " dup" : ""}${v.dup && v.live ? " dup-live" : ""}${leaving ? " leaving" : ""}`}>
            {/* BOTH are drawn and the view picks one in CSS: the bar in the panel, where it matches the
                instrumentation around it, and the glyph in the reading view, where a full-width rule is furniture.
                A hidden element's animations do not run, so the one that is not shown costs nothing. */}
            <div class="pbar" aria-hidden="true"><span /></div>
            {v.blocked ? null : <FieldBusy />}
            {/* The step count stays, as the one thing the orb has no room for and a trace reader wants; it is
                dropped before the first step rather than reading "0 steps", which said nothing and crowded out
                the phrase that did. */}
            <span class="ptext">{v.text}</span>
        </div>
    );
}
