// Chat + session-list rendering primitives — the assistant reply bubble (shared by a chat turn and an
// agent run's final answer), the user/assistant turn pair, and the session-list row. Extracted from
// app.tsx; a leaf view layer over ui-kit + answer-render (no agent-detail / HUD deps, so agent-detail
// can import ReplyBubble without a cycle).
import { ArrivingMsg, PROMPT_RAW_TIPS, RawToggle, SentAsIs, SentContext, SentImages, UserActions, UserText } from "./user-text";
import { cssDurationMs } from "../use-close";
import { services, bareHash } from "../services";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { useJustArrived } from "./history-paint";
import { StreamingMd, continuesLiveAnswer } from "./streaming-md";
import type { ExtendProfile } from "../../contract/contract-chat";
import { view } from "../store";
import type { Session, Turn, Status, AgentStep } from "../store";
import { pretty, truncate, collapsedPreview, markdown } from "../format";
import { linkTipFor, onAddressClick } from "../links";
import { annotatedConfig, turnProfile } from "../model";
import { IconAgent, IconChevron, IconPlay } from "../icons";
import { cursorTipOn, openCtxMenu, Dot, Stamp, TagBadge, CopyBtn, CopyModel, Code } from "../ui-kit";
import { Hash } from "../copy-hash";
import { STEP_BUDGETS } from "../../agent/step-budget";
import { aliasOf, AnswerBody, ResultBlock } from "./answer-render";
import { hasTokens } from "../../pointers/answer-tokens";
import { promptLine } from "../../contract/contract-run";
import { useRawView } from "../raw-view";

// The session's createChat config (not the per-turn request/messages — full
// message history is a separate export feature).
export function OptionsBlock({ s }: { s: Session }) {
    // A session may carry NO config — `ml.embed()` reports through the chat events and has none to speak of.
    // Dereferencing it blanked the entire detail view, which is a worse failure than the missing block: one
    // absent field should never take the transcript with it.
    const c = s.config;
    if (!c) return null;
    const lines: string[] = [`model: ${c.model || "default"}`];
    if (c.system) lines.push(`system: ${truncate(c.system, 200)}`);
    if (c.think) lines.push("think: true");
    if (c.schema) lines.push("schema: yes (structured output)");
    if (c.toolIds?.length) lines.push(`toolIds: ${c.toolIds.join(", ")}`);
    if (c.maxTokens != null) lines.push(`maxTokens: ${c.maxTokens}`);
    if (c.save) lines.push("save: true");
    // Collapsed by default (disclosure triangle); the raw/copy controls live
    // inside the header and only show once expanded.
    const [openB, setOpenB] = useState(false);
    const [showRaw, setShowRaw] = useState(false);
    return (
        <div class="block">
            <div class="block-head" role="button" onClick={() => setOpenB(v => !v)}>
                <span class={`tri${openB ? " open" : ""}`} aria-hidden="true"><IconChevron /></span>
                <span class="block-label">options</span>
                <span class="sp" />
                {openB
                    ? <>
                        <button class="raw-btn" onClick={(e) => { e.stopPropagation(); setShowRaw(v => !v); }}>{showRaw ? "nice" : "raw"}</button>
                        <CopyBtn text={pretty(c)} tip="copy JSON" />
                    </>
                    : null}
            </div>
            {openB
                ? <div class="tbody">{showRaw ? <Code text={annotatedConfig(c)} lang="javascript" /> : <pre class="opts">{lines.join("\n")}</pre>}</div>
                : null}
        </div>
    );
}



// A reply bubble — shared by a chat turn's assistant reply and an agent run's
// final answer, so the two render identically: no boxed background (#5), a header
// (status dot · collapse chevron · model chip · (profile) · copy · raw ⇄ nice ·
// timestamp) over the body (markdown ⇄ raw, collapsible), with optional thinking
// and sources. No "assistant"/"answer" word — the header controls carry the
// meaning; `label` appears only for an exceptional state (e.g. an agent step-cap).
/** A REPLY ARRIVING WHILE YOU WATCH grows into place instead of appearing at full height, which pushed the transcript
 *  up by its whole height in one frame. Two arrivals, each played once:
 *   - the bubble MOUNTS in front of you (the "…thinking" placeholder beside your message, or an answer landing whole):
 *     its height and bottom margin grow from nothing as it fades in;
 *   - a placeholder is REPLACED by the whole reply at once (a reply that did not stream): the body grows from the
 *     placeholder's height to the reply's as the text fades in.
 *  A reply that STREAMED gets neither: it has already been arriving in front of you. That includes an agent's
 *  finished answer, which mounts as a new element where its live bubble was (`continuesLiveAnswer`). Growing to `height: auto` is what
 *  lets a stream that starts mid-animation be followed rather than clipped; it needs the surface's
 *  `interpolate-size`. The surface opts in with `--asst-arrive-ms` on `.asst-body`; one that sets none (the panel)
 *  draws it in one frame, as it always has. */
function useReplyArrival(msg: { current: HTMLDivElement | null }, body: { current: HTMLDivElement | null }, status: Status, streaming: boolean, ts: number, runHash?: string): void {
    // An agent's finished answer replacing the live one the reader just watched is not an arrival.
    const [continues] = useState(() => continuesLiveAnswer(runHash));
    const fresh = useJustArrived(ts) && !continues;
    const was = useRef<{ pending: boolean; streamed: boolean; h: number } | null>(null);
    useLayoutEffect(() => {
        const m = msg.current, b = body.current;
        if (!m || !b) return;
        const prev = was.current;
        const ms = cssDurationMs(b, "--asst-arrive-ms");
        if (ms && typeof m.animate === "function") {
            const timing = { duration: ms, easing: "cubic-bezier(.2, .8, .2, 1)" };
            if (!prev && fresh) {
                const mb = getComputedStyle(m).marginBottom;
                m.animate([{ height: "0px", marginBottom: "0px", opacity: 0, overflow: "clip" }, { height: "auto", marginBottom: mb, opacity: 1, overflow: "clip" }], timing);
            } else if (prev?.pending && status !== "pending" && !prev.streamed && !streaming) {
                b.animate([{ height: `${prev.h}px`, opacity: 0, overflow: "clip" }, { height: "auto", opacity: 1, overflow: "clip" }], timing);
            }
        }
        // The placeholder's height is all a later swap needs, so layout is read only while there is one.
        was.current = { pending: status === "pending", streamed: (prev?.streamed ?? false) || streaming, h: status === "pending" ? b.offsetHeight : 0 };
    });
}

/** A MODEL'S REPLY: the answer as rendered Markdown, or as its raw source (`initialRaw`), highlighted, where an address or
 *  `@tool:` pointer is clickable and a link target that is neither loses the underline the theme gives it.
 *  @group transcript
 */
export function ReplyBubble({ content, status, model, profile, ts, reasoning = null, sources = null, error, label, capped, initialRaw, resumeCap, retry, streaming, tokenRun, tokenScope, anchorHash, latest }: {
    content: string; status: Status; model: string | null; profile: "utility" | "default" | null; ts: number;
    reasoning?: string | null; sources?: unknown[] | null; error?: string; label?: string; capped?: boolean; initialRaw?: boolean;
    resumeCap?: { hash: string; steps: number };   // a step-capped run → a "Continue (+N steps)" button (resume, fresh budget)
    retry?: { hash: string };   // a FAILED run → a "Retry" button: the same resume, from the same checkpoint
    streaming?: boolean;   // the answer is STREAMING live — same bubble as the finished reply (model chip + content) with a live pulse, no copy/raw/stamp yet
    tokenRun?: Session;   // an agent ANSWER: resolve its @tool citations against this run (chat replies pass none). The existing [raw] shows the literal markdown.
    tokenScope?: readonly AgentStep[];
    /** The session this reply belongs to, for the event lane's scroll-to-answer. An agent answer takes it
     *  from `tokenRun`; a chat reply has no run to take it from and must be told. */
    anchorHash?: string;   // narrow a tool-name ALIAS to THIS turn's steps, so a prior answer's `@tool:python_exec` doesn't drift to a later turn's call
    latest?: boolean;   // this is the run's LATEST answer → render the bottom-of-answer ResultBlock here (s.answer holds only the latest, so earlier turns must not show it)
}) {
    const [showRaw, setShowRaw] = useState(!!initialRaw);
    const [collapsed, setCollapsed] = useState(false);
    // COLLAPSING, on a surface that animates it. The two halves of the swap never exist at once, so the wrapper
    // below is what shrinks, swaps and grows: `closing` runs it down, the state flips, `opening` runs it back up.
    // How long each half lasts is the SURFACE's business and it says so in CSS (`--asst-close-ms`); a surface that
    // sets nothing gets the instant swap it always had, with no timer and no extra frame.
    const bodyRef = useRef<HTMLDivElement>(null);
    const msgRef = useRef<HTMLDivElement>(null);
    useReplyArrival(msgRef, bodyRef, status, !!streaming, ts, tokenRun?.hash);
    // A reply that STREAMED keeps its streaming renderer once it settles, so the words still fading finish rather than
    // snapping in; it then draws exactly what the plain renderer would.
    const streamed = useRef(false);
    if (streaming) streamed.current = true;
    // The "…thinking" line is not cut when the reply takes its place: a ghost of it fades out over the arriving body, for as long
    // as the body takes to arrive (a surface that animates no arrival draws none). Decided in render, from the node on screen.
    const wasPending = useRef(status === "pending");
    const [ghost, setGhost] = useState(false);
    if (status === "pending") wasPending.current = true;
    else if (wasPending.current) { wasPending.current = false; if (cssDurationMs(bodyRef.current, "--asst-arrive-ms") > 0 && !streaming) setGhost(true); }
    useEffect(() => {
        if (!ghost) return;
        const t = setTimeout(() => setGhost(false), cssDurationMs(bodyRef.current, "--asst-arrive-ms") + 20);
        return () => clearTimeout(t);
    }, [ghost]);
    const [closing, setClosing] = useState(false);
    const [opening, setOpening] = useState(false);
    const swapMs = (): number => cssDurationMs(bodyRef.current, "--asst-close-ms");
    const toggleCollapsed = (): void => {
        const ms = swapMs();
        if (!ms) { setCollapsed((v) => !v); return; }
        setClosing(true);
        setTimeout(() => {
            setClosing(false);
            setCollapsed((v) => !v);
            setOpening(true);
            setTimeout(() => setOpening(false), ms);
        }, ms);
    };
    // "There's a reply to show" — true for an OK turn AND a step-capped agent answer
    // (status "err" but it still produced a summary). A real error has `error` set. A streaming reply
    // also has content to show (it's filling in), so it renders the body too.
    const hasReply = (status !== "pending" && !error) || !!streaming;
    const preview = hasReply ? collapsedPreview(content) : null;
    // `data-answer-hash` is an ANCHOR for the run this answer belongs to. The event lane's final generation IS
    // this message, but it carries no step seq — nothing else in the transcript identifies it, so clicking
    // that bar navigated to the run and then had nothing to scroll to or highlight.
    return (
        <div class={`msg asst ${status}${capped ? " capped" : ""}${streaming ? " streaming" : ""}`} ref={msgRef}
            {...((tokenRun?.hash || anchorHash) ? { "data-answer-hash": tokenRun?.hash || anchorHash } : {})}>
            <div class="mrow">
                {/* Chevron (collapse affordance) · status dot · an optional label for an exceptional state
                    (e.g. an agent step-cap stop). Same structure while STREAMING — the chevron stays and a live
                    pulse swaps in FOR the status dot (same slot, so the model chip / text don't shift on settle);
                    copy/raw/stamp are the only things that appear when it settles (on the right, no left shift). */}
                {hasReply
                    ? <button class="who-toggle" title={collapsed ? "expand" : "collapse"} onClick={toggleCollapsed}>
                        <span class={`tri${collapsed ? "" : " open"}`} aria-hidden="true"><IconChevron /></span>
                      </button>
                    : null}
                {streaming ? <span class="live-dot" aria-hidden="true" />
                    : <Dot status={status} warn={capped ? (label === "cancelled" ? "Cancelled before it finished." : "Stopped at its step cap before it finished. Continue gives it more steps.") : undefined} />}
                {label ? <span class="who">{label}</span> : null}
                {/* The model that produced this reply + its (default)/(utility) profile. */}
                {hasReply && model ? <CopyModel model={model} /> : null}
                {hasReply && model && profile ? <span class="profile-inline">({profile})</span> : null}
                <span class="sp" />
                {/* Copy + raw⇄nice are for a real reply. A terminal notice (a step-cap
                    stop) is a short line — collapsible is enough; copy/raw are noise. Not while streaming. */}
                {hasReply && !capped && !streaming
                    ? <>
                        <CopyBtn text={content} tip="copy markdown" />
                        {collapsed ? null : <button class="raw-btn" onClick={() => setShowRaw(v => !v)}>{showRaw ? "nice" : "raw"}</button>}
                    </>
                    : null}
                {streaming ? null : <Stamp ts={ts} />}
            </div>
            {/* Reasoning/thinking text (separate from the reply), collapsed by default. While a reply streams and has
                only its thinking so far, it is OPEN, so the live text is what is on screen; it closes when the
                answer starts. */}
            {hasReply && !collapsed && reasoning
                ? <details class="thinking" open={!!streaming && !content}><summary>thinking</summary><div class="md" dangerouslySetInnerHTML={{ __html: markdown(reasoning, { math: true }) }} /></details>
                : null}
            {/* The body lives in a wrapper of its own so a surface can ANIMATE the swap between the prose and its
                collapsed one-liner. Without one there is nothing that survives the change to animate: each side
                is unmounted as the other arrives, and the reply snaps from a screenful to a line. The wrapper is
                stable, so it can shrink, swap, and grow. Surfaces that set no `--asst-close-ms` swap in one frame,
                exactly as they always have. `folded` says which side is in it, so each half can run in its own
                direction. */}
            {ghost ? <div class="pending-note ghost" aria-hidden="true">…thinking</div> : null}
            <div class={`asst-body${collapsed ? " folded" : ""}${closing ? " closing" : ""}${opening ? " opening" : ""}`} ref={bodyRef}>
            {status === "pending"
                ? <div class="pending-note">…thinking</div>
                : error
                    ? <>
                        <div class="errtext">{error}</div>
                        {/* A FAILED RUN OFFERED NO WAY FORWARD but to type something, and a failure is usually not
                            about what was asked: the backend restarting underneath a run answers "Model not found"
                            for a model that was serving a minute earlier and is listed again a minute later. This
                            is the SAME resume a step-capped run's Continue sends — by hash, from the stored state,
                            with no follow-up text. Nothing was appended for the call that failed, so the checkpoint
                            ends with the message that was being answered, and resuming asks it again: a retry, with
                            no new turn in the transcript and nothing for the user to retype. Always safe to offer,
                            because a call that errored produced nothing — the worst case is failing again. */}
                        {retry
                            ? <button class="continue-run" onClick={() => services().continueSession(retry.hash)}
                                {...cursorTipOn("Try this turn again, from where the run stopped. Nothing is re-typed and no new message is added — the same request goes out again.")}>
                                Retry
                              </button>
                            : null}
                      </>
                    : collapsed
                        ? <div class="asst-collapsed" onClick={toggleCollapsed}>{preview!.text}{preview!.more ? <span class="more"> …</span> : null}</div>
                        : showRaw
                            ? <Code text={content} lang="markdown" hash={tokenRun?.hash || anchorHash} />
                            : tokenRun && hasTokens(content, aliasOf(tokenRun))
                                ? <AnswerBody text={content} run={tokenRun} cls="asst-answer" scope={tokenScope} />
                                : streamed.current
                                    ? <StreamingMd content={content} live={!!streaming} />
                                    : <div class="md" onClick={onAddressClick} dangerouslySetInnerHTML={{ __html: markdown(content, { math: true, addr: linkTipFor }) }} />}
            </div>
            {/* Bottom-of-answer tool outputs — SAME ResultBlock the HUD card renders (parity). Only on the
                run's latest answer (s.answer is single-valued) and only in the normal, expanded view. */}
            {hasReply && !collapsed && !showRaw && latest && tokenRun ? <ResultBlock run={tokenRun} shownIn={content} /> : null}
            {/* A step-capped run stopped mid-task — one click resumes it with a fresh N-step budget (no need to
                type a follow-up). Resuming re-enters the SAME run by hash from its stored state. */}
            {resumeCap && !collapsed
                ? <ContinueRun steps={resumeCap.steps} go={(n) => services().continueSession(resumeCap.hash, n)} />
                : null}
            {sources?.length
                ? <details class="sources"><summary>{`sources (${sources.length})`}</summary><Code text={pretty(sources)} lang="json" /></details>
                : null}
        </div>
    );
}

/**
 * An `ml.embed()` session, rendered as what it IS: a list of CALLS, not a conversation.
 *
 * Embeds report through the chat events, so the stored shape is turns with a "user" and an "assistant" side.
 * Drawn that way it reads as somebody asking a question and a model answering, which is not what happened —
 * a request for vectors is a call with inputs and a result. The same data, said accurately: what went in,
 * what came back, and how long it took.
 */
export function EmbedRunView({ s }: { s: Session }) {
    const done = s.turns.filter((t) => t.assistant || t.error);
    return (
        <div class="embed-run">
            <div class="set-note">
                <b>{s.model || "embedding model"}</b> — {s.turns.length} call{s.turns.length === 1 ? "" : "s"} to
                {" "}<code>ml.embed()</code>. Embedding turns text into vectors for search and retrieval; there is no
                conversation here, and the timings are wall clock (the endpoint reports no token counts).
            </div>
            {s.turns.map((t) => (
                <div class={`embed-call${t.error ? " err" : ""}`} key={t.id}>
                    <span class="embed-in">{t.user || "embed"}</span>
                    <span class="embed-arrow" aria-hidden="true">→</span>
                    <span class="embed-out">{t.error ? t.error : (t.assistant || <span class="dim">running…</span>)}</span>
                    <span class="sp" />
                    {t.usage?.genMs != null ? <span class="embed-ms">{Math.round(t.usage.genMs)}ms</span> : null}
                    <Stamp ts={t.ts} />
                </div>
            ))}
            {!done.length ? <div class="hint">No completed calls yet.</div> : null}
        </div>
    );
}

/** ONE CHAT TURN — your message, the reply, its thinking disclosure, sources and token usage. The chat
 *  counterpart to `ToolStep`: an `ml.chat()` session is a list of these.
 *  @group sidebar/transcript
 *  @gallery {"t": {"id": "t1", "ts": 1760000000000, "user": "What does the stamp look like at rest?", "assistant": "The time shows; the buttons wait for the pointer.", "status": "ok"}}
 *  @gallery-flow user-stamp tests/gallery-flows/MessageTurn.mjs
 */
/** One chat turn: the person's message, what ran between it and the answer (`between`: its tool calls), the answer. */
export function MessageTurn({ t, hash, between }: { t: Turn; hash?: string; between?: ComponentChildren }) {
    // With files attached, `t.user` is exactly what the model got (the `<file>` blocks included, the raw view) and
    // `t.display` the words and the files apart (the rendered view, files as chips under the message).
    const [raw, setRaw] = useRawView();
    const shown = t.display && !raw ? t.display.typed : t.user;
    return (
        <>
            <ArrivingMsg ts={t.ts}>
                <div class={`msg user${shown ? "" : " no-text"}`} data-prompt={`t${t.id}`}>
                    <div class="mrow"><span class="who">user</span>{t.display ? <RawToggle raw={raw} onRaw={setRaw} tips={PROMPT_RAW_TIPS} /> : null}<span class="sp" />{shown ? <UserActions text={shown} /> : null}<Stamp ts={t.ts} /></div>
                    {shown ? <UserText text={shown} marks={!raw} cuts={t.display && !raw ? t.display.cuts : undefined} /> : null}
                </div>
                <SentImages images={t.images} />
                {t.display && !raw ? <SentContext context={t.display.context} /> : null}
                <SentAsIs names={t.display?.asIs} />
            </ArrivingMsg>
            {between}
            {/* `anchorHash` is what the event lane scrolls to. A chat session gets a container bar and
                generation spans like any other, and clicking one used to navigate here and then find nothing
                to reach — the anchor was only set for agent answers, which is where `tokenRun` comes from. */}
            {/* A turn still STREAMING draws its reply so far in the same bubble, in its streaming mode; the result
                replaces it in place. */}
            {t.status === "pending" && t.live
                ? <ReplyBubble content={t.live.content || ""} status="ok" model={t.model ?? t.reqModel ?? null}
                    profile={turnProfile(t)} ts={t.ts} reasoning={t.live.reasoning ?? null} anchorHash={hash} streaming />
                : <ReplyBubble content={t.assistant || ""} status={t.status} model={t.model ?? null}
                    profile={turnProfile(t)} ts={t.ts} reasoning={t.reasoning} sources={t.sources} anchorHash={hash}
                    error={t.status === "err" ? (t.error || "(error)") : undefined} initialRaw={!!t.structured} />}
        </>
    );
}

/** WHICH MODEL PROFILE answered — `default` or `utility`. A session run on `extend: "utility"` has a
 *  null client-side model, so without this the panel would show "default" for a reply the utility model
 *  actually produced. */
export const ProfileBadge = ({ profile }: { profile?: ExtendProfile | null }) =>
    profile !== null ? <span class="profile">{profile}</span> : null;

// Presentational — model/profile arrive as plain props (resolved in ListView).
// It must NOT read a signal itself: @preact/signals auto-memoizes a
// signal-reading child, which (with our in-place session mutation → unchanged
// `s` reference) would make it skip the parent re-render and freeze on pending.
/** An AGENT session (the model has tools): the robot and the word. The calm list shows the robot alone, since most
 *  sessions are agents and the word on every row was noise; the tip says what it means, and the word stays for a
 *  screen reader. */
export const AgentBadge = () => <span class="agent-badge" {...cursorTipOn("Agent session: the model can use tools on a page")}>
    <IconAgent /><span class="agent-badge-word">agent</span></span>;
/** An `ml.embed()` session. Without it the row fell back to the generic "session" tag, so the one kind of
 *  session that is NOT a conversation was the one the list refused to name — leaving you to work out from
 *  the title that "embed 24 inputs" was not something somebody typed. */
export const EmbedBadge = () => <span class="agent-badge embed-badge">embed</span>;

// The model name is intentionally NOT shown here — the list gets busy with tags,
// and the resolved model is one tap away in the detail header.
export function SessionRow({ s, profile }: { s: Session; profile: "utility" | "default" | null }) {
    // An EMBED session is named by what was INVOKED, not by a turn. Its turns are calls, and their text is
    // ours ("embed 24 inputs") — using one as the title presents a description we wrote as something the user
    // typed, which is the whole reason it read as a chat.
    const title = s.kind === "embed"
        ? `ml.embed() · ${s.turns.length} call${s.turns.length === 1 ? "" : "s"}`
        : (s.title || (s.task && promptLine(s.task, s.taskDisplay)) || s.turns[0]?.user || "(no prompt)");
    return (
        <button class="row" onClick={() => (view.value = { name: "detail", hash: s.hash })}>
            <Dot status={s.status} />
            <Stamp ts={s.lastTs} snap="right" />
            {/* key flips fb→ai when the AI-summarised title lands, remounting the element so ml-reveal
                plays once (a plain text swap wouldn't animate). Only the AI title animates, not the fallback. */}
            <b class={`row-title${s.title ? " ml-reveal" : ""}`} key={s.title ? "t-ai" : "t-fb"}>{truncate(title, 80)}</b>
            <div class="row-meta">
                {s.kind === "agent" ? <AgentBadge /> : s.kind === "embed" ? <EmbedBadge /> : <TagBadge tag={s.tag} />}
                <ProfileBadge profile={profile} />
                <Hash hash={bareHash(s.hash)} stop />
            </div>
        </button>
    );
}

/**
 * CARRY A STEP-CAPPED RUN ON, and say what budget it gets.
 *
 * A split control: the button continues with the cap the run already had, the chevron beside it offers the others
 * (`STEP_BUDGETS`). It is split because "+N steps" sat on a plain button looking exactly like a value you could
 * set — which is the first thing anyone asks of it — while being the one thing about the control that was fixed.
 *
 * A chosen budget STICKS for the rest of the run: having to grant 50 steps once and then be stopped after 2 again
 * is the same interruption twice. The runtime says so with an `agent-cap`, so the label here follows.
 */
export function ContinueRun({ steps, go }: {
    /** the cap this run is carrying, which is what the plain press uses */
    steps: number;
    /** continue: with `maxSteps` when one was picked, else the run's own */
    go: (maxSteps?: number) => void;
}) {
    const others = STEP_BUDGETS.filter((n) => n !== steps);
    return (
        <span class="continue-wrap">
            <button class="continue-run" title="Resume this run with more steps, continuing from where it stopped"
                onClick={() => go()}>
                <IconPlay />Continue <span class="continue-steps">+{steps} steps</span>
            </button>
            {others.length ? (
                <button class="continue-more" aria-label="Continue with a different step budget" aria-haspopup="menu"
                    onClick={(e) => {
                        // A keyboard activation is a click with no coordinates, which would open the menu in the
                        // page's top-left corner; fall back to the button's own bottom edge.
                        const ev = e as MouseEvent;
                        const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
                        const at = ev.clientX || ev.clientY ? ev : { ...ev, clientX: r.left, clientY: r.bottom, preventDefault: () => {} } as MouseEvent;
                        openCtxMenu(at, others.map((n) => ({ label: `+${n} steps`, run: () => go(n) })));
                    }}>
                    <IconChevron />
                </button>
            ) : null}
        </span>
    );
}
