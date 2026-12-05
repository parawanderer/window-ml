// Shared state for the debug sidebar app: the session model (a Map + a version
// signal), the view/config/model signals, and the storage-key constants. Every
// view module imports from here — extracted from app.tsx so the components can
// live in their own files while still reading one source of truth.
import { readVisionChoices, type VisionChoices } from "../vision-choice";
import { signal } from "@preact/signals";
import type { MlConfig } from "../contract/contract-config";
import type { ExtendProfile, TokenUsage, GenPhase } from "../contract/contract-chat";
import type { PersistGrant, ReusedGrant, RemoteTiming } from "../contract/contract-agent";
import type { RenderDescriptor, ToolFeedback, AnswerMedia } from "../contract/contract-render";
import type { LoadedModel } from "../contract/contract-server";
import type { DebugSessionConfig, DebugAgentConfig, SubcallUsage } from "../contract/contract-debug";
import { DEFAULT_CONFIG } from "../contract/contract-config";
import { backendStateFrom } from "../contract/contract-server";
import { services } from "./services";
import { PREDICT_KEY } from "../resource/load-records";
import { DEFAULT_CODE_THEME } from "../code-themes";
import { VRAM_PALETTE_KEY, VRAM_PALETTES, vramPalette } from "./palette";

/** What the person said per model about it seeing images, for the Commander's eye (`vision-choice.ts`); the chat page keeps its own. */
export const visionChoices = signal<VisionChoices>({});   // state: ui
export const VISION_KEY = "ml_vision_choices";   // storage.local: what the person said per model about it seeing images (vision-choice.ts)
export const FONT_KEY = "ml_debug_fontscale";   // storage.local: the panel's font scale
export const BASE_FS = 12, MIN_FS = 0.8, MAX_FS = 1.6;   // font-scale bounds (× BASE_FS px)
// Sidebar-only code-block display prefs (storage.local, like fontScale — not part
// of the ml config the popup/background share).
export const WRAP_KEY = "ml_debug_codewrap";     // true = break-line (default); false = horizontal scroll
export const LINES_KEY = "ml_debug_codelines";   // line-number gutter on code blocks
export const CODE_THEME_KEY = "ml_code_theme";   // storage.local: the code colour theme (a preset id, or "vscode")
export const CODE_THEME_VSCODE_KEY = "ml_code_theme_vscode";   // storage.local: the uploaded VS Code theme, {name, text}
export const CODE_THEME_UI_KEY = "ml_code_theme_ui";   // storage.local: whether an uploaded VS Code theme colours the whole panel
// FOCUS MODE: read the transcript as a conversation. It hides the machinery a debugger wants and a reader
// does not — step counters, approval badges, the "you" label, the model pill, the copy/raw controls, the
// collapsed tool row's output preview. It is a DISPLAY pref, not a filter: nothing is dropped from the
// session, every disclosure still opens, and turning it off brings it all back. Sidebar-only (storage.local,
// like the font scale), because it is how you are reading right now rather than how the agent should run.
export const FOCUS_KEY = "ml_debug_focus";
export const STATS_TOKENS_KEY = "ml_debug_stats_tokens";   // DevTools run-stats bar: cumulative in/out tokens (default on)
export const STATS_TPS_KEY = "ml_debug_stats_tps";         // DevTools run-stats bar: generation tok/s (default off)
export const OUTTS_KEY = "ml_debug_outts";                 // show per-line timestamps on streamed tool output
export const OUTMAX_KEY = "ml_debug_outmax";               // max height (px) of a tool OUTPUT cell before it scrolls
// How much history the resource chart DRAWS, in seconds. Kept separate from how much is retained: 30 minutes
// squeezed into ~300px is a smear, so the window is short by default and the samples behind it stay in memory.
// How tall the VRAM/resource panel is. It sits above the session list and competes with it for height, so
// which one you want more of depends on what you are doing — hence draggable, and remembered.
export const VRAMH_KEY = "ml_vram_h";
export const RESWIN_KEY = "ml_res_window";   // storage.local: seconds of history the resource chart DRAWS (retention is separate)
export const RESWIN_DEFAULT = 300;                         // 5 minutes — readable at this width
/** storage.local: the window the chart OPENS at — a preference, where `RESWIN_KEY` is the live window.
 *
 *  They were one quantity, and that made the control lie about what it was: scrubbing writes the live window,
 *  so the picker sat there reading "56 seconds (dragged)" — a reading of the moment, rendered as a setting.
 *  It even needed an extra option to do it, because a value no preset names would otherwise render the select
 *  BLANK. Splitting them costs one key and makes each honest: the picker always shows a preset, the scrub
 *  strip and the zoom chip always show where you actually are, and a dragged window still survives a reload
 *  because the live key is still written. */
export const RESWIN_PREF_KEY = "ml_res_window_pref";
export const resWindowPref = signal(RESWIN_DEFAULT);   // the window the chart OPENS at (see RESWIN_PREF_KEY) — a preference, not the live window

export type Status = "pending" | "ok" | "err";
export interface Turn {
    id: string; ts: number; user: string; images: string[] | null;
    /** how `user` is shown when attached files were folded into it: the words, and the files as chips (contract-run.ts) */
    display?: import("../contract/contract-run").PromptDisplay;
    assistant?: string; sources?: unknown[] | null; structured?: boolean; error?: string; status: Status;
    reqModel?: string | null;   // the model the caller explicitly requested (null = fell back to default/utility)
    model?: string | null;      // the model that actually produced this reply (resolved server-side)
    extend?: ExtendProfile | null;  // which profile resolved it — marks (default) vs (utility)
    reasoning?: string | null;  // separate thinking/reasoning text, if the model produced any
    usage?: TokenUsage | null;  // token counts for this turn, when the server reports them
    /** The reply SO FAR while the turn streams (`chat-stream`): replaced by each preview, cleared by the result. */
    live?: { content?: string; reasoning?: string; elided?: number };
}
/** One row of an agent run's transcript as the sidebar keeps it: a thought, or a tool call from its pending start to its
 *  result, with its approval and any nested asks raised while it ran (built from step events by debug-reducer.ts). */
export interface AgentStep { step: number; localStep?: number; seq?: number; turn?: string; toolMs?: number; approveMs?: number; remoteMs?: RemoteTiming; shCalls?: import("../contract").ShCallSpan[]; redactions?: import("../secret-registry").RedactionCut[]; strippedInside?: Record<string, number>; cell?: import("../agent/cell-facts").CellFacts; ts?: number; pending?: boolean; awaitingApproval?: boolean; thought?: string; reasoning?: string | null; tool?: string; arguments?: Record<string, unknown>; result?: string; modelResult?: string; streamOutput?: string; streamMarks?: [number, number][]; token?: string; elements?: number; renderIn?: RenderDescriptor; renderOut?: RenderDescriptor; feedback?: ToolFeedback; argIssues?: string[]; approval?: "readonly" | "sandbox" | "same-origin" | "consented" | "self-source" | "user" | "denied" | "skipped" | "cancelled"; usage?: TokenUsage | null; subUsage?: SubcallUsage; grants?: PersistGrant[]; askWhy?: import("../contract").AskWhy; reused?: ReusedGrant[]; asks?: import("../contract").StepAsk[]; resumeResult?: true; neverStarted?: string[]; }

// The agent's TURN count — the number of distinct `.step` values, NOT `steps.length`.
// One turn (one LLM call) emits several `AgentStep` events (its thought + one per tool
// call, all sharing the same `.step`), so `.length` over-counts and can exceed maxSteps.
// The loop caps `step` at maxSteps, so this is always ≤ maxSteps.
export const turnsRun = (steps?: AgentStep[]): number => new Set((steps || []).map(s => s.step)).size;
export interface Session {
    /** The session's KEY in this client: the bare 8-hex hash for the sidebar's own sessions, `runtime:hash` when a
     *  client reduces several runtimes' events (the chat page; see `onDebug`). Every map keyed by a session uses
     *  it, which is what keeps two runtimes' sessions apart. Take the bare hash with `bareHash` (services.ts)
     *  where only the hash will do: a request hint, a label. */
    hash: string;
    /** The runtime the session belongs to, when the client reduces more than one. Absent in the sidebar. */
    runtime?: string;
    model: string | null; tag: "session" | "saved";
    createdTs: number; lastTs: number; status: Status;
    config: DebugSessionConfig; turns: Turn[];
    title?: string;   // AI-summarised title (lazy; see title generation below)
    // What this session IS. `agent` is an ml.agent run — a task, a list of steps, a final summary. `embed`
    // is `ml.embed()`, which reports through the chat events (a model call is a model call) but is not a
    // chat. ABSENT means an ordinary `ml.chat()`.
    kind?: "agent" | "embed";
    task?: string;
    taskImages?: string[];   // composer attachments the user pasted with the initial task (data URLs)
    /** How `task` is SHOWN when it is not what the person typed (a right-clicked element folded in): their words and
     *  the element. `task` stays what the model got, the "raw" view. Absent on a plain task and on older sessions. */
    taskDisplay?: import("../contract/contract-run").PromptDisplay;
    /** Every time this session was picked up again on a different page (`session-resumed`), oldest first. A divider
     *  in the log rather than something anybody said, and a fact the transcript needs: everything before a resume
     *  describes a page that is no longer there. */
    resumes?: { id: string; ts: number; url?: string; fromUrl?: string; afterMs: number; dropped: string[]; kept?: string[]; python?: import("../contract").SessionResumedPython }[];
    pageUrl?: string;        // the page the run STARTED on (a run that navigates ends elsewhere)
    pageTitle?: string;
    steps?: AgentStep[];
    summary?: string;
    answerMedia?: AnswerMedia[];   // serialized visuals of `answer`-designated elements → the HUD completion card (NOT the debug sidebar)
    answer?: string;   // the curated answer SET resolved to markdown — the card renders it when it cites a @tool output
    error?: string;   // a FATAL run error (model call failed / unexpected throw) — distinct from a tool's Error result
    hitCap?: boolean;
    cancelled?: boolean;   // the run was aborted (HUD "Cancel agent run" / opts.signal) — partial transcript kept

    maxSteps?: number;
    /** Every time the step cap was RAISED, in order, with the total it became. `maxSteps` is only the latest, which
     *  cannot label a seam in a run that was continued more than once. Rebuilt from the event stream like
     *  everything else here, so nothing has to be migrated. */
    capRaises?: { ts: number; maxSteps: number }[];
    agentConfig?: DebugAgentConfig;
    resumed?: boolean;   // this run was RESURRECTED from storage after an SW eviction/respawn (visible + stoppable)
    // Live model output for the CURRENT step while it streams (opt-in stream:true) — the accumulated
    // reasoning/content so far, shown as a live "thinking" block until the step's real events land (which
    // clear it). Transient; not persisted in the transcript. See the agent-stream reducer + LiveStream UI.
    liveStream?: { step: number; localStep?: number; reasoning?: string; content?: string; /** the engine's own running count, when sent */ tokens?: number; /** that count while the call was thinking */ reasoningTokens?: number; /** characters a hub left off the FRONT of this preview, so a surface can mark it a tail */ elided?: number; /** tool calls the model is still writing (`LiveCall` draws them) */ calls?: import("../contract").LiveToolCall[] };
    /** A model call is in flight RIGHT NOW: when it started, and (streamed runs) what it has been emitting.
     *  Transient like {@link liveStream} — cleared the moment the step lands — and the only thing that lets a
     *  timeline draw a generation while it happens instead of back-dating the finished block. */
    liveTurn?: { step: number; localStep?: number; startedTs: number; phases?: GenPhase[] };
    // A turn's terminal agent-result SEALS the session so a STRAGGLER step — the in-flight tool's late DONE
    // that a background-hosted (design A) run keeps fanning after a cancel, arriving AFTER the page-emitted
    // cancelled result — can't resurrect it to "running". A genuine new turn (agent-say, or a step past
    // `endedStep`) unseals it. Without this the DevTools footer + composer stay stuck "running" post-cancel.
    ended?: boolean;
    endedStep?: number;
    // A multi-turn agent session renders as a CHAT LOG. Every user message — the initial task, a follow-up
    // run()'s task, and a mid-run say() — is a `say` (all rendered identically as "you"); every turn's final
    // answer is an `answer`. `atStep` is the cumulative step count when it arrived, so the render interleaves
    // them with the turn step-groups in order. (`summary` still holds the LATEST answer for the title/status.)
    /** A message in the conversation after the task. `site`: a turn the SITE sent, shown with its name (Q2a). */
    says?: { text: string; ts: number; atStep: number; images?: string[]; id?: string; seen?: boolean; display?: import("../contract/contract-run").PromptDisplay; site?: string; /** a detached call's result (its task id), not the person's words */ task?: string; /** how that task ended, for the calm line */ taskEnd?: { status: string; ms: number; code: number | null } }[];
    /** The site that started this run, when a site did (docs/spec/SITE_ACCESS_SLICE3.md): its first task is shown with
     *  the site's name, and its tool gates take no focus and no Enter of their own (Q15). Written only by the worker. */
    site?: string;
    /** This run was started by the person (the worker's `agent-person` notice): only such a run's gates take the card's
     *  focus and Enter, so a run whose marker is missing fails closed (Q15). */
    person?: boolean;
    /** A start card the worker raised for this run, and how it ended. `askOnly`: the session exists only for the card. */
    startAsk?: { ask: import("../contract/contract-agent").StartAsk; outcome?: "allowed" | "denied" | "expired"; ts: number; askOnly?: boolean };
    /** The site ended its turn waiting for the person (Q2b): its prompt, shown labelled over the reply box. */
    siteWait?: { prompt: string; site: string; ts: number };
    /** The run's background tasks, as the worker last said (`agent-tasks`); absent when it has none. The card marks it. */
    background?: import("../contract").TaskBackground;
    /** Quiet lines in the step list the worker wrote (Q17). */
    notes?: { text: string; ts: number; atStep: number }[];
    answers?: { text: string; ts: number; atStep: number; status: Status; hitCap?: boolean; cancelled?: boolean; error?: string }[];
}

// --- state: a Map (O(1) lookup) + a version signal to notify Preact of changes ---
export const sessionMap = new Map<string, Session>();
// THE REPAINT SIGNAL. `sessionMap` is a plain Map for O(1) lookup, so nothing about mutating it is
// observable — bumping this is what tells Preact something changed. Anything that writes session state
// bumps it; anything that reads must SUBSCRIBE (and retain the read, per the minifier gotcha).
export const rev = signal(0);
// WHICH VIEW is on screen. `settings` and `bench` REPLACE the others, which is why leaving them needs
// `viewReturn` — see it below.
export const view = signal<{ name: "list" } | { name: "detail"; hash: string } | { name: "settings" } | { name: "bench" } | { name: "housekeeping" }>({ name: "list" });
export const fontScale = signal(1);   // × BASE_FS px — the panel's text size (Settings → Appearance)
export const codeWrap = signal(true);          // wrap long code lines vs. horizontal scroll
export const codeLineNumbers = signal(false);  // show a line-number gutter on code blocks
/** The code colour theme: a preset id from code-themes.ts, or "vscode" for the uploaded one. A display pref like the
 *  font scale (storage.local), not an MlConfig flag. */
export const codeTheme = signal<string>("atom-one");
/** The uploaded VS Code theme, kept as its source text so a better converter re-reads it rather than serving an
 *  old conversion. Null until one is uploaded. */
export const codeThemeCustom = signal<{ name: string; text: string } | null>(null);
/** Whether an uploaded VS Code theme colours the whole PANEL too (its workbench colours), not only the code. On by
 *  default: that is what a VS Code theme is. Presets never do — they carry no UI colours, and keep the default UI. */
export const codeThemeUi = signal<boolean>(true);
// FOCUS MODE: read the run as a conversation. A DISPLAY pref, not a filter — it quiets chrome (counters,
// badges, provenance) via CSS on a root attribute, so nothing is dropped and turning it off restores it.
export const focusMode = signal(false);
/** How many times the calm chat has been switched ON this session; a block's raw choice resets on it (raw-view.ts). */
// state: ui — a counter, not a preference
export const calmEntered = signal(0);
/**
 * GROUP EVERY TOOL CALL, not just a run of the same one. Off here, in which case the reading view folds by the
 * ordinary rule (adjacent, same tool, at least three, ended); the chat page turns it ON for a device that has not
 * turned it off (`installViewPrefs`, src/chat/view-mode.tsx).
 *
 * The ordinary rule is deliberately conservative — it is guessing, so it only folds where the rows provably say
 * nothing a reader could tell apart. This is the same reader saying "I know, fold it anyway": the answer and what
 * the model SAID are what they came for, and the machinery between them is one line however many tools it took.
 *
 * Lives here rather than in the chat page because the shared session views render on three surfaces and may not
 * import from `src/chat/`; the page's own toggle drives this signal, exactly as calm drives {@link focusMode}.
 */
export const groupAllTools = signal(false);
export const showStatsTokens = signal(true);   // DevTools run-stats bar: cumulative in/out tokens (default on)
export const showStatsTps = signal(false);     // DevTools run-stats bar: generation tok/s (default off)
export const OUTMAX_DEFAULT = 260;             // px — roughly 14 lines; enough to read, small enough not to bury the page
export const showOutTimes = signal(true);      // render the timestamp gutter on streamed output (default on)
export const vramH = signal(0);   // px; 0 = size to content (the default)
// A drag-selected time range on the resource chart (Grafana-style), or null for "the whole window". Held in
// the store rather than the component because EVERY track and the event lane must draw the same selection —
// while it is being drawn, and after.
export const zoomRange = signal<{ from: number; to: number } | null>(null);
/** The drag in progress, as fractions of the plot's width, so every track can mirror it live. */
export const brush = signal<{ from: number; to: number } | null>(null);
/** Where the pointer is on the time axis, for the crosshair every track draws. `frac` positions it, `t` is
 *  the moment it names — one signal, so the line appears on all the graphs at once and they cannot disagree
 *  about which instant is being pointed at. */
// What the event lane draws. Kinds are an EXCLUSION list (see LaneFilter) and are remembered; the session
// SCOPE is not — it follows what you are looking at, and a stored scope would silently hide another run's
// events on a later visit for a reason nothing on screen explains.
export const LANE_HIDDEN_KEY = "ml_lane_hidden";
export const laneHidden = signal<string[]>([]);   // event-lane kinds to HIDE (an exclusion list, so a new kind is visible by default)
/** Restrict the lane to the session being read. ON by default and remembered: the lane sits above a
 *  transcript, and events from runs you are not reading are noise against it. With nothing open there is
 *  nothing to scope to, so the overview shows no run events at all — turn this off to see every session's. */
export const LANE_SCOPE_KEY = "ml_lane_scope";
export const laneScoped = signal(true);   // the panel is about THIS session (vs the whole box) — window, model list and lane all read it
// The panel's two SECTIONS, remembered. Both compete with the chart for whatever height the panel has been
// dragged to, and which of the three you want depends on what you are doing: reading a run's shape wants the
// lane, watching memory move wants the plot, deciding what to evict wants the model list. Hidden, not
// removed — the data behind each keeps being collected either way.
/** The step seqs lit by whatever is hovered in the event lane, or null when nothing is. The lane already
 *  dims its own bars by lineage; this carries the same focus into the transcript, so hovering a block says
 *  which part of the log it is about. Seqs rather than event ids, because the log is keyed by step. */
export const laneLitSeqs = signal<Set<number> | null>(null);
export const SECTIONS_KEY = "ml_res_sections";   // storage.local: which resource-panel sections the panel draws / has open
/** Whether the panel draws the event section AT ALL — the track editor's "event lane" checkbox. Separate from
 *  `showLane`, which is only whether that section is expanded: one signal did both, so unchecking the setting
 *  merely collapsed the row it was meant to remove and the `events …` header stayed sitting there. */
export const laneEnabled = signal(true);
// COLLAPSED by default. The lane is CONTENT — what happened — and it competes with the chart for whatever
// height the panel was dragged to; the scrub strip above it is NAVIGATION and stays, so the panel does not
// jump in height the first time anything runs. Its chip row is always drawn and is the control.
export const showLane = signal(false);
export const SNAPDOT_KEY = "ml_res_snapdot";   // storage.local: snap the crosshair to the nearest datapoint
/** Snap the chart's crosshair to the nearest SAMPLE and mark it with a dot, rather than letting the line
 *  float wherever the pointer is. Off by default: it is a precision affordance for reading one datapoint,
 *  and a dot that follows every movement is noise when you are scanning the shape of the trace instead. */
export const snapDot = signal(false);

/** A session the resource panel scopes to INSTEAD of the open detail view's: set while a panel is mounted for one session
 *  that is not the view (the summary page's resources tab). Null is "follow the view". Take it with `holdScope`. */
export const scopeOverride = signal<string | null>(null);   // state: ui — the session a mounted resource panel is about, over the open view's

const scopeHolders: { hash: string }[] = [];   // state: ui — the live holds behind `scopeOverride`, newest last

/** Make `scopedHash()` answer `hash` until the returned function is called. Holders stack: the newest live one wins,
 *  and a release in any order leaves exactly the holds still live (a released holder never comes back). */
export function holdScope(hash: string): () => void {
    const h = { hash };
    scopeHolders.push(h);
    scopeOverride.value = hash;
    return () => {
        const i = scopeHolders.indexOf(h);
        if (i < 0) return;
        scopeHolders.splice(i, 1);
        scopeOverride.value = scopeHolders.at(-1)?.hash ?? null;
    };
}

/** The session the lane scopes to when scoping is on: `scopeOverride` if a panel holds one, else whichever one is open. Null in the list view, where
 *  "this session" names nothing. */
export function scopedHash(): string | null {
    if (scopeOverride.value) return scopeOverride.value;
    const v = view.value;
    return v.name === "detail" ? v.hash : null;
}

export { PREDICT_KEY } from "../resource/load-records";   // storage.local: show the VRAM predictor's figures on loads
/** Show, on each model load, what the server's VRAM PREDICTOR expected against what the load took — its peak,
 *  where it settled, weights and KV term by term — and a dashed line where it predicted the card would land.
 *  OFF by default: it is for tuning the predictor, and a user loading a model has no decision it informs. */
export const predictView = signal(false);
export const TIMEGRID_KEY = "ml_res_timegrid";   // storage.local: draw the time grid on the chart
/** Faint vertical lines at round clock intervals through every plot — so the axis being LINEAR in time is
 *  visible, and where a gap collapses, the spacing visibly restarts. Off by default: a reading aid. */
export const timeGrid = signal(false);
export const LANEH_KEY = "ml_res_laneh";   // storage.local: the event lane's own height, in px
/** How tall the event LANE is, independent of the panel. Its default is a cap rather than "as tall as it
 *  needs to be", which is the whole point: the lane re-packs as the window moves — a step entering the view
 *  can add a row — and inside a fixed-height panel every row it gained came straight off the CHARTS above it,
 *  which shrank while you were dragging. Bounded, it scrolls instead, and nothing above it moves. */
export const LANE_H_DEFAULT = 96;
/** The event lane's height in px — dragged from its own bottom edge, remembered, double-click to reset. */
export const laneH = signal(LANE_H_DEFAULT);
export const showModels = signal(true);   // draw the resource panel's model list (it competes with the chart for height)
// The resource chart's CROSSHAIR — where the pointer is, shared so every track mirrors the same instant.
/** Where the pointer is on the time axis, as a fraction — the RAW position, never a snapped one. Which
 *  sample sits under it is derived at render (`snapUnder`), because the answer changes as the timeline
 *  advances while the pointer stays put. */
export const crosshair = signal<{ frac: number; t: number | null; msPerPx?: number } | null>(null);
export const resWindowS = signal(RESWIN_DEFAULT);  // seconds of history the resource chart shows (Settings → Appearance)
export const outMaxH = signal(OUTMAX_DEFAULT); // max height of a tool output cell (Settings → Appearance); 0 = uncapped
export const config = signal<MlConfig>(DEFAULT_CONFIG);   // live mirror of chrome.storage.sync
export const models = signal<string[]>([]);               // server model ids (for the datalists)
// Each model's capabilities, when the picker asked for them (LIST_MODELS `kinds: true`). Empty until then,
// and a model missing from it is UNKNOWN — which `generatesText` treats as "show it", so a slow or failed
// capability lookup can never silently empty a picker.
export const modelKinds = signal<Record<string, string[] | null>>({});
// Output dimensions per model, from the same /api/show lookup. Shown beside a CHOSEN embedding model; never
// used to classify one, since chat models report an embedding_length too (it is their hidden size).
export const embedDims = signal<Record<string, number | null>>({});
export const ollamaIds = signal<string[] | null>(null);   // subset that's Ollama-backed (null = can't tell → skip cloud detection)
export const vramOpen = signal(false);                    // VRAM monitor panel toggled on?
export const sidebarOpen = signal(false);                 // is the shell slid open? (gates polling)
// The last BACKEND-UNREACHABLE error message (empty = the backend is reachable / unknown). Set when a run or
// chat fails to reach the server, cleared on any successful call. Drives the devtools-panel offline banner +
// the HUD card's distinct "backend unreachable" treatment, so a dead box reads at a glance in both surfaces.
export const backendError = signal("");
export const loadedModels = signal<LoadedModel[] | null>(null);   // OLLAMA_PS resident set (null until first poll)
export const psError = signal<string | null>(null);               // OLLAMA_PS failure (no Ollama backend)
/** WHEN THE BOX LAST PROVED IT WAS ANSWERING — the instant of the most recent reading that came back, from
 *  either transport. It is the evidence that vetoes a claim of unreachability, and it has to be a TIMESTAMP
 *  rather than a flag because the evidence going stale is exactly what a box dying looks like.
 *
 *  Measured during a 64-second load of a 142 GB model: `/api/ps` answered every poll in 0.4–0.8 ms with zero
 *  failures, while the request that TRIGGERED the load produced no bytes at all — not even headers — for the
 *  whole minute. So this is not a marginal witness: through the one failure mode that made the panel cry
 *  wolf, it is a millisecond away from perfect. Null until something has answered, which is a different
 *  thing from "answered long ago" and is why it is nullable rather than 0. */
export const backendAliveAt = signal<number | null>(null);
/** Models the server says are loading RIGHT NOW. Written by the resource panel (the one place a reading
 *  becomes state) and read here so the health verdict does not have to import it — a load is the reason a
 *  request hangs, so it is what the panel should say instead of claiming the box is gone. */
export const backendLoading = signal<string[]>([]);

/** A failure message, kept ONLY if nothing else proves the box is answering — otherwise the empty string.
 *
 *  The single gate every claim of unreachability goes through: the health probe's own timeout, a run that
 *  failed, a chat that failed. Three writers deciding this separately is how one of them came to say the box
 *  was unreachable while the panel beside it was drawing a reading taken half a second earlier. The decision
 *  itself is pure and lives in contract.ts (`backendStateFrom`); this is the part that reads the signals. */
export function unreachableIfNothingSaysOtherwise(msg: string): string {
    const aliveAt = backendAliveAt.value;
    return backendStateFrom({
        error: msg,
        aliveMs: aliveAt == null ? null : Date.now() - aliveAt,
        loading: backendLoading.value,
    }) === "unreachable" ? msg : "";
}

// --- cross-surface HUD signals (read by the answer-render provenance jump AND the HUD card) ---
// "Show work" open-state, keyed by the run's HASH (not a global boolean). A new run's hash won't match, so
// its trace is COLLAPSED by default with NO post-render reset — the reset-as-effect was why a fast/quiet run
// first painted with the PREVIOUS run's trace expanded (tall) then collapsed (the "opens huge then shrinks"
// glitch). "" = nothing open. Also naturally scopes to the active run once the card has tabs.
export const cardShowWorkHash = signal<string>("");
// A provenance click (a @tool citation → its source step) sets this to the target step's `seq`, so the per-task
// BLOCK that holds it force-opens even if collapsed (scrollToStepSeq). Cleared shortly after the scroll.
export const revealSeq = signal<number | null>(null);
// Whether the detail log is scrolled to the bottom (stick-to-bottom intent). Module-level so the per-step
// approval reveal (agent-detail's ToolStep) and App's scroll logic share ONE truth — a single App instance.
export const atBottom = { v: true };
// Which surface this app instance is rendering as: the full "panel" (overlay / DevTools) or the off-mode
// "card" (a transparent, curated HUD). The shell sets it via __mlSidebarSurface; components read it to drop
// debug chrome in the card. Cross-cutting (read by the agent-detail views + the HUD), so it lives here.
export const surface = signal<"panel" | "card">("panel");

/** localStorage, tolerantly: an opaque origin (a sandboxed frame) throws on access rather than returning
 *  null, and a display preference is never worth failing a render over. */
export const lsGet = (k: string): string | null => { try { return localStorage.getItem(k); } catch { return null; } };
/** Write to localStorage, tolerantly — see lsGet. */
export const lsSet = (k: string, v: string): void => { try { localStorage.setItem(k, v); } catch { /* opaque origin — skip */ } };
/** The Python bench's script. The bench reads it when it MOUNTS, which is what lets a code block hand it
 *  a script and then navigate: the bench is only rendered while it is the open view, so arriving there
 *  always picks the new source up. */
export const BENCH_CODE_KEY = "ml_bench_code";

/** A model call YOU triggered while READING a run — the code annotator, an on-demand summary. Recorded so
 *  the event lane can draw it, and kept apart from the run's own steps for the reason that matters: it
 *  spent tokens on this box (so hiding it would be dishonest) but it is not the agent's work (so charging
 *  it to the run would make two runs incomparable on the strength of how much someone poked at one).
 *  Session-scoped and in memory only: it describes this reading session, not the run's record. */
export interface Aside { t: number; ms: number; label: string; model?: string; seq?: number;
    /** Our id for the call (its `usage.requestId`), so the server's record of it joins this aside. */
    requestId?: string; }
export const asides = new Map<string, Aside[]>();   // per session hash — see Aside above
/** Record one, and bump `rev` so the panel picks it up. Bounded per session — a long debugging session
 *  should not grow a list nobody reads. */
export const noteAside = (hash: string, a: Aside): void => {
    const list = asides.get(hash) ?? [];
    list.push(a);
    if (list.length > 100) list.shift();
    asides.set(hash, list);
    rev.value++;
};

/* --- the Python bench's own presentation ------------------------------------------------------------
   The bench used to REPLACE the session view, so "try this snippet" cost you your place in the run you
   opened it from — which is exactly the trip you would be making. It is a bottom DRAWER by default, with a
   full-page mode for a long script, and returning from full lands back on the view you left rather than on
   the sessions list. */
export const BENCH_OPEN_KEY = "ml_bench_open";
export const BENCH_DOCK_KEY = "ml_bench_dock";     // "drawer" | "full"
export const BENCH_H_KEY = "ml_bench_h";   // storage.local: the bench drawer's height
export const BENCH_SPLIT_KEY = "ml_bench_split";   // storage.local: the editor's share of the bench, 0..1
export const benchOpen = signal(false);   // is the bench showing (as a drawer, or as the full-page view)?
export const benchDock = signal<"drawer" | "full">("drawer");   // its SHAPE — a remembered preference, not re-chosen each time
export const benchH = signal(280);   // px — the drawer's dragged height
/** THE EDITOR'S SHARE of the bench, as a fraction — the divider between the script and its output. A ratio
 *  rather than a pixel height, because the bench is a drawer you also resize: pinning the editor to pixels
 *  would eat the whole output pane the moment the drawer got shorter. */
export const benchSplit = signal(0.55);

/** What the bench's sandbox IS — Python/Pyodide versions and the packages that actually installed.
 *  A SIGNAL rather than component state because two surfaces name it (the drawer's header chip and the
 *  environment panel) and reading it is not free: it STARTS Pyodide, which is the cold start the panel is
 *  deliberately lazy about. So it is learned once — when you open the panel, or opportunistically after a
 *  run, when the sandbox is already warm — and CACHED across sessions, since it is a property of the
 *  wheels this build bundles rather than of this session. */
export interface BenchEnvInfo { python: string; pyodide: string; packages: { name: string; version?: string }[] }
export const BENCH_ENV_KEY = "ml_bench_env";   // storage.local: the sandbox's versions + packages, once learned
/** What the bench's Pyodide sandbox IS, once anything has asked it — null until then, never guessed. */
export const benchEnv = signal<BenchEnvInfo | null>(null);
/** Record what the sandbox reported, and remember it for next time. */
export function noteBenchEnv(env: BenchEnvInfo) {
    benchEnv.value = env;
    services().savePref(BENCH_ENV_KEY, env);
}
/** WHERE TO GO BACK TO. Settings, the server-tool list and the full-page bench all REPLACE the view, and
 *  `‹` sent you to the sessions list from every one of them — so glancing at a setting mid-run cost you the
 *  run you were reading and you had to find your way back in. One signal for all of them rather than one
 *  per destination: two would drift, and they are the same question ("what was I looking at"). */
export const viewReturn = signal<{ name: "list" } | { name: "detail"; hash: string } | null>(null);
/** Record the current view as the place to return to — a no-op unless it is somewhere you can return TO. */
export const markReturn = (): void => {
    const v = view.value;
    if (v.name === "list" || v.name === "detail") viewReturn.value = v;
};

/** What a bench run came back with — the offscreen sandbox's result, plus the timings the worker measured. */
export interface BenchRun {
    ok: boolean; value?: unknown; stdout: string; error?: string; bootMs?: number; runMs?: number; table?: { columns: string[]; rows: (string | number | null)[][] };
    /** The sandbox's render hint from the return TYPE: `latex` for a sympy expression, `img` for a PIL image or a matplotlib
     *  Figure, `figure` for the matplotlib figures a script left open (drawn as the value). */
    render?: "latex" | "img" | "figure";
    /** The script as it was when it RAN. A traceback's line numbers are about this text, and the editor may
     *  have moved on since; the bench maps between the two rather than trusting them to agree. */
    code?: string;
    /** How a Stop ended this run: `interrupted` (the script answered with a KeyboardInterrupt, its variables kept) or
     *  `restarted` (it did not answer, the sandbox was restarted and its variables are gone). */
    stopped?: "interrupted" | "restarted";
}

// THE BENCH'S WORKING STATE, HOISTED OUT OF THE COMPONENT. The drawer and the full page are two different
// mount sites, so `⤢` unmounts one bench and mounts another — and as component state every one of these was
// destroyed by the switch: your script, your last result, the output you were reading, even a run still in
// flight. Signals survive it, so changing the SHAPE of the bench now changes only its shape. `code` and
// `mode` are additionally mirrored to localStorage, which is what carries them across a reload.
/** The script in the Python bench's editor — the workbench's own draft, not any step's code. */
export const benchCode = signal<string>(lsGet(BENCH_CODE_KEY) ?? "import numpy as np\nreturn int(np.arange(10).sum())");
/** Does the workbench enforce the 15s run watchdog? ON by default — a runaway script otherwise holds the one
 *  Pyodide instance until the panel is closed. Turned off from the bench header for a script you KNOW is
 *  long; the model's own `python_exec` keeps the cap regardless, and the background only honours the flag
 *  from one of our own surfaces. */
export const benchTimeout = signal<boolean>(lsGet("ml_bench_timeout") !== "off");
/** Does the workbench's output show the produced-at gutter? ON by default, like everywhere else, and turned off
 *  from the bench's OWN output pane for the times it is noise. A narrowing only: Settings → Appearance
 *  (`showOutTimes`) still turns the gutter off everywhere, the bench included, so this never shows times that
 *  setting hid. */
export const benchTimes = signal<boolean>(lsGet("ml_bench_times") !== "off");
/** A kept-state bench namespace as the worker last reported it: its `id` (new whenever it is created afresh)
 *  and the variables the user has in it. */
export interface BenchKept { id: string; vars: { name: string; type: string }[] }
/** The bench's KEPT STATE. Session-only: the namespace lives in the sandbox's worker, so this is a report of it,
 *  never a copy that could outlive it. */
export const benchKept = signal<BenchKept | null>(null);
/** Set when a run comes back in a namespace the bench did not reset — the worker restarted underneath it (a
 *  runaway run was stopped, the extension reloaded), so the variables from earlier runs are gone. Said once,
 *  where the result lands, rather than discovered as a NameError. Cleared when the next run starts. */
export const benchLost = signal<boolean>(false);
/** Record what a kept-state run reported, noticing when its namespace is not the one we last saw. */
export function noteBenchKept(kept: BenchKept): void {
    const prev = benchKept.value;
    if (prev && prev.id !== kept.id) benchLost.value = true;
    benchKept.value = kept;
}

/** Is a bench script in flight right now — what the header's ▶ spinner and the disabled Run button read. */
export const benchRunning = signal(false);
/** What the bench's last run returned, and what its output pane is drawing. */
export const benchResult = signal<BenchRun | null>(null);
/** Streamed stdout and its produced-at marks — see the note at PythonBench's `run`. */
export const benchLive = signal<{ text: string; marks: [number, number][] } | null>(null);

/** OPEN THE BENCH, from anywhere — the toolbar button, a code block's ▶. One function because there were
 *  two and they disagreed: the code block's sent you straight to the full page, which is precisely the trip
 *  the drawer exists to stop (you press it FROM a step, to compare against that step). The dock is a
 *  remembered preference, so this honours it rather than choosing for you.
 *
 *  `code`, when given, becomes the bench's script — the bench reads that key on MOUNT, so writing it before
 *  opening is the handover. */
export const openBench = (code?: string): void => {
    // The bench reads the SIGNAL now, not the key on mount — it is no longer remounted on every open — so a
    // handed-over script has to be written to both: the signal for this session, the key for the next.
    if (code != null) { lsSet(BENCH_CODE_KEY, code); benchCode.value = code; }
    if (benchDock.value === "full") {
        markReturn();
        benchOpen.value = true;
        view.value = { name: "bench" };
        return;
    }
    benchOpen.value = true;
    services().savePref(BENCH_OPEN_KEY, true);
    // Two draggable strips on the same bottom edge is not a layout — opening one puts the other away.
    vramOpen.value = false;
};

// --- the init restore: the remembered prefs coming back from storage --------------------------------
// The stored prefs land on a `chrome.storage.local.get` CALLBACK, which a first wave of panel opens can
// stretch past a click the person made in between. A restore that blindly rewrote the signals yanked that
// click back in the same frame — the bench button opened the drawer and the unrelated callback closed it
// again, and `.bench` never painted. So the restore takes a SNAPSHOT when the read goes out and writes a key
// only while its signal still holds that snapshot: a change made during the read wins over the remembered
// value, and a key nobody touched still restores.

/** What the restore's signals held when the stored-prefs read was issued — one field per signal
 *  {@link restorePrefs} writes. A pure read: the restore compares against this rather than tracking writes,
 *  so a change arriving through ANY path (a button, a Settings toggle, a direct chrome write) counts. */
export function prefsSnapshot() {
    return {
        visionChoices: visionChoices.value,
        fontScale: fontScale.value, codeWrap: codeWrap.value, codeLineNumbers: codeLineNumbers.value,
        codeTheme: codeTheme.value, codeThemeCustom: codeThemeCustom.value, codeThemeUi: codeThemeUi.value,
        showStatsTokens: showStatsTokens.value, showStatsTps: showStatsTps.value,
        showOutTimes: showOutTimes.value, outMaxH: outMaxH.value,
        resWindowPref: resWindowPref.value, resWindowS: resWindowS.value,
        laneHidden: laneHidden.value, laneScoped: laneScoped.value,
        vramPalette: vramPalette.value, laneH: laneH.value,
        snapDot: snapDot.value, predictView: predictView.value, timeGrid: timeGrid.value,
        laneEnabled: laneEnabled.value, showLane: showLane.value, showModels: showModels.value,
        vramH: vramH.value, focusMode: focusMode.value,
        benchOpen: benchOpen.value, benchDock: benchDock.value, benchH: benchH.value,
        benchSplit: benchSplit.value, benchEnv: benchEnv.value,
    };
}

/** Write `v` into `sig` only while `sig` still holds `snap`: the person's own change during the read wins
 *  over the remembered value. */
function ifUntouched<T>(sig: { value: T }, snap: T, v: T): void {
    if (sig.value === snap) sig.value = v;
}

/** Restore the remembered prefs from a `chrome.storage.local.get` record `d` into the signals, skipping any
 *  key the person changed since `prefsSnapshot` was taken. The DOM side effects (applyFont and friends) stay
 *  at the call site: they render whatever value won, so nothing a signal holds goes undrawn either way. */
export function restorePrefs(d: any, snap: ReturnType<typeof prefsSnapshot>): void {
    ifUntouched(visionChoices, snap.visionChoices, readVisionChoices(d[VISION_KEY]));
    if (d[FONT_KEY]) ifUntouched(fontScale, snap.fontScale, d[FONT_KEY]);
    ifUntouched(codeWrap, snap.codeWrap, d[WRAP_KEY] !== false);
    ifUntouched(codeLineNumbers, snap.codeLineNumbers, !!d[LINES_KEY]);
    // The code colour theme: re-apply the stylesheet once it is known (initThemeStyle drew the default).
    ifUntouched(codeTheme, snap.codeTheme, typeof d[CODE_THEME_KEY] === "string" ? d[CODE_THEME_KEY] : DEFAULT_CODE_THEME);
    ifUntouched(codeThemeCustom, snap.codeThemeCustom, d[CODE_THEME_VSCODE_KEY]?.text ? d[CODE_THEME_VSCODE_KEY] : null);
    ifUntouched(codeThemeUi, snap.codeThemeUi, d[CODE_THEME_UI_KEY] !== false);
    ifUntouched(showStatsTokens, snap.showStatsTokens, d[STATS_TOKENS_KEY] !== false);
    ifUntouched(showStatsTps, snap.showStatsTps, !!d[STATS_TPS_KEY]);
    if (typeof d[OUTMAX_KEY] === "number") ifUntouched(outMaxH, snap.outMaxH, d[OUTMAX_KEY]);
    // The PREFERENCE first, then the live window if one was left behind. A dragged window survives a
    // reload (it is where you were), and with none stored the chart opens at the preference — which is
    // what "the default when unset" means, and why the picker can always show a preset.
    if (typeof d[RESWIN_PREF_KEY] === "number" && d[RESWIN_PREF_KEY] > 0) ifUntouched(resWindowPref, snap.resWindowPref, d[RESWIN_PREF_KEY]);
    ifUntouched(resWindowS, snap.resWindowS, typeof d[RESWIN_KEY] === "number" && d[RESWIN_KEY] > 0 ? d[RESWIN_KEY] : resWindowPref.value);
    if (Array.isArray(d[LANE_HIDDEN_KEY])) ifUntouched(laneHidden, snap.laneHidden, d[LANE_HIDDEN_KEY]);
    if (typeof d[LANE_SCOPE_KEY] === "boolean") ifUntouched(laneScoped, snap.laneScoped, d[LANE_SCOPE_KEY]);
    // An unknown palette name (a downgrade, a typo in storage) falls back rather than leaving every model
    // colourless, which is what indexing an absent palette would do.
    if (d[VRAM_PALETTE_KEY] && VRAM_PALETTES[d[VRAM_PALETTE_KEY]]) ifUntouched(vramPalette, snap.vramPalette, d[VRAM_PALETTE_KEY]);
    // Absent means never set, which is BOTH shown — not both hidden, which is what reading a missing
    // object as falsy would give and would look like the panel had lost half of itself.
    if (typeof d[LANEH_KEY] === "number" && d[LANEH_KEY] > 0) ifUntouched(laneH, snap.laneH, d[LANEH_KEY]);
    ifUntouched(snapDot, snap.snapDot, !!d[SNAPDOT_KEY]);
    ifUntouched(predictView, snap.predictView, !!d[PREDICT_KEY]);
    ifUntouched(timeGrid, snap.timeGrid, !!d[TIMEGRID_KEY]);
    if (d[SECTIONS_KEY] && typeof d[SECTIONS_KEY] === "object") {
        const sec = d[SECTIONS_KEY];
        ifUntouched(laneEnabled, snap.laneEnabled, sec.laneOn !== false);
        // `lane` is the OLD single key, which meant "expanded". Read as the open state, never as the
        // enable — a record written by collapsing the section must not come back as the lane switched off.
        ifUntouched(showLane, snap.showLane, (sec.laneOpen ?? sec.lane) !== false);
        ifUntouched(showModels, snap.showModels, sec.models !== false);
    }
    if (typeof d[VRAMH_KEY] === "number") ifUntouched(vramH, snap.vramH, d[VRAMH_KEY]);
    ifUntouched(showOutTimes, snap.showOutTimes, d[OUTTS_KEY] !== false);
    ifUntouched(focusMode, snap.focusMode, !!d[FOCUS_KEY]);
    // The bench remembers whether it was open, how it was docked and how tall it was — it is a workspace
    // you leave set up, not a dialog you dismiss.
    ifUntouched(benchOpen, snap.benchOpen, !!d[BENCH_OPEN_KEY]);
    ifUntouched(benchDock, snap.benchDock, d[BENCH_DOCK_KEY] === "full" ? "full" : "drawer");
    if (typeof d[BENCH_H_KEY] === "number" && d[BENCH_H_KEY] > 0) ifUntouched(benchH, snap.benchH, d[BENCH_H_KEY]);
    if (typeof d[BENCH_SPLIT_KEY] === "number" && d[BENCH_SPLIT_KEY] > 0) ifUntouched(benchSplit, snap.benchSplit, d[BENCH_SPLIT_KEY]);
    // The sandbox's version is a property of the wheels this build ships, not of this session — so it is
    // remembered rather than re-read, which would cost a Pyodide start on every panel open.
    if (d[BENCH_ENV_KEY]?.python) ifUntouched(benchEnv, snap.benchEnv, d[BENCH_ENV_KEY]);
}
