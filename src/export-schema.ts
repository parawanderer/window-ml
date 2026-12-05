/**
 * @file The JSON export schema — the normative shape of a `.json` run export.
 *
 * This is a PUBLISHED contract, unlike the rest of the sidebar's types. It exists so a
 * program can consume an export without knowing anything about how we render markdown,
 * and consumers are expected to read (or copy) this file. Changing a field here is a
 * change to somebody else's parser: additive changes are free, anything else bumps
 * {@link EXPORT_SCHEMA_VERSION}.
 *
 * Lives at the root beside `contract.ts`, not under `sidebar/`: it is a contract, not a
 * detail of the debug UI, and it depends on nothing in there. The serializer that
 * produces it does (it reads the sidebar's `Session`), so that stays in `sidebar/`.
 *
 * Design notes live in `docs/spec/PROGRAMMATIC_EXPORT.md`. The short version:
 *  - It serializes the `Session` directly rather than walking it through a `Sink`. The
 *    sink vocabulary is presentational, so a sink-shaped JSON would encode our layout
 *    decisions — the exact coupling this format removes.
 *  - Nested and lossless. A flat step table is trivial to derive from this; the reverse
 *    is not.
 *  - Optional fields are OMITTED rather than null, so `"error" in step` is meaningful.
 *    The exception is {@link ExportOutcome}, whose flags are always present so consumers
 *    need no defaulting.
 *
 * WHAT THE VERSION PROMISE COVERS. This file's own field names and shapes, and the borrowed types that
 * are not marked unstable. Some fields reach types that live in `contract.ts` and are INTERNAL — most
 * visibly {@link ExportStep.renderIn}/{@link ExportStep.renderOut} and {@link ExportSession.config}.
 * Those carry `@unstable` at their declaration: a new render-descriptor variant or a new agent option can
 * appear in any release, and doing so is NOT a breaking change to this format. They are still fully
 * described in `docs/spec/export.schema.json` — you get real generated types for them — but the schema
 * marks them `x-unstable` and lets an unrecognised variant validate. Switch on what you know; tolerate
 * the rest.
 *
 * The generated JSON Schema at `docs/spec/export.schema.json` is this file, lifted, for consumers who are
 * not writing TypeScript. Regenerate it with `npm run gen-export-schema` (the build does it too).
 *
 * Types erased at build; import with `import type`.
 */

import type { TokenUsage } from "./contract/contract-chat";
import type { PersistGrant, ReusedGrant, ShCallSpan } from "./contract/contract-agent";
import type { RenderDescriptor, ToolFeedback } from "./contract/contract-render";
import type { SubcallUsage, DebugAgentConfig, DebugSessionConfig, StepAsk, AskWhy } from "./contract/contract-debug";
import type { CellFacts } from "./agent/cell-facts";
import type { PromptDisplay } from "./contract/contract-run";

/** Bumped only on a BREAKING change. Adding an optional field is not breaking. */
export const EXPORT_SCHEMA_VERSION = 1;

/** ISO 8601 with milliseconds, UTC — e.g. "2026-09-03T09:41:02.113Z". Chosen over epoch
 *  ms so an export is readable without tooling; the volatile-field list says which of
 *  these a differ should ignore. */
export type IsoTimestamp = string;

/** Path of the generated schema within the repo. */
export const SCHEMA_PATH = "docs/spec/export.schema.json";

/**
 * The `$schema` URL for a document produced by a given build: the generated schema as it stood at that
 * commit, on raw.githubusercontent so it is fetchable JSON rather than a GitHub HTML page.
 *
 * Returns undefined rather than guessing when there is nothing to pin to — no commit, no remote, or a
 * remote that is not GitHub. A wrong URL would be validated against and quietly mislead.
 *
 * @param build the extension's build stamp (`repoUrl` + `commit`)
 */
export function schemaUrl(build?: { repoUrl?: string; commit?: string }): string | undefined {
    const { repoUrl, commit } = build || {};
    if (!repoUrl || !commit) return undefined;
    const m = repoUrl.replace(/\.git$/, "").match(/^https:\/\/(?:www\.)?github\.com\/([^/]+)\/([^/]+)\/?$/);
    if (!m) return undefined;
    return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${commit}/${SCHEMA_PATH}`;
}

/** A run's terminal state, mirroring the sidebar's own. */
export type ExportStatus = "pending" | "ok" | "err";

/* ------------------------------- envelope ------------------------------- */

export interface ExportDocument {
    /**
     * URL of the JSON Schema this document was written against, pinned to the COMMIT that produced it —
     * the conventional `$schema` key, which editors (VS Code and friends) pick up to validate and
     * autocomplete a file with no configuration.
     *
     * Pinned to the commit rather than to `main` because `main` drifts away from what this file actually
     * is; a URL that describes a later format is worse than none. BEST EFFORT: it is absent when the
     * build had no git remote or the remote is not GitHub, and when the build was DIRTY the commit's
     * schema is the nearest published thing rather than an exact match — `generator.build.dirty` sitting
     * beside it is how a consumer knows.
     */
    $schema?: string;
    /** {@link EXPORT_SCHEMA_VERSION} at the time of writing. Check this before parsing. */
    schema: number;
    /** When the export was produced — not when the run happened. Volatile. */
    exportedAt: IsoTimestamp;
    generator: ExportGenerator;
    session: ExportSession;
}

export interface ExportGenerator {
    /** Always "window.ml". Present so an aggregator can tell exports apart by origin. */
    name: string;
    /** The extension version that wrote the file, from the manifest. Coarse — it moves on releases,
     *  not on commits. {@link ExportGenerator.build} is what identifies the actual code. */
    version?: string;
    /** Which BUILD produced this run. Absent when the exporter had no build stamp to hand. */
    build?: ExportBuild;
}

/**
 * The commit the extension was built from — the answer to "are these two exports even comparable?".
 *
 * A manifest version cannot answer that: two runs a week apart share it while the code moved underneath.
 * Anything comparing runs (a benchmark sweep, a regression differ) needs the commit, and needs to know
 * whether the tree was dirty, because a dirty build is not reproducible from any commit.
 *
 * Mirrors the extension's own `BUILD_INFO`, minus its `dirtyDiff` unless the exporter opts in — see
 * {@link ExportBuild.dirtyDiff}.
 */
export interface ExportBuild {
    /** Full commit SHA the extension was built from. */
    commit?: string;
    shortCommit?: string;
    /** The working tree had uncommitted changes at build time, so `commit` does NOT fully describe what
     *  ran. A sweep should treat runs from a dirty build as provisional. */
    dirty?: boolean;
    /** Paths that were modified, when dirty. Names only — cheap, and usually enough to know what moved. */
    dirtyFiles?: string[];
    /**
     * The full uncommitted diff, when the exporter asked for it. OPT-IN, and off by default for two
     * reasons: it is frequently larger than the run it describes, and it puts unpublished source into a
     * file that gets shared. Turn it on where the export is a local artifact and reproducing the exact
     * build matters — a benchmark cell, a bug report you are keeping.
     */
    dirtyDiff?: string;
    /** Committer date of {@link ExportBuild.commit}, ISO 8601. */
    commitDate?: string;
    repoUrl?: string;
    commitUrl?: string;
    /** When the bundle was built. Volatile: rebuilding the same commit changes it. */
    buildTime?: string;
}

/* ------------------------------- session ------------------------------- */

export interface ExportSession {
    /** The session hash the sidebar shows. Stable within a session, random across them,
     *  so a differ comparing two runs of the same task should ignore it. */
    hash: string;
    /** An agent run (a task and its steps) or a chat session (turns). */
    kind: "agent" | "chat";
    /** The AI-summarised title. Absent when it was never generated. */
    title?: string;
    createdAt: IsoTimestamp;
    lastAt: IsoTimestamp;
    /** The model pinned for the session, when there is one. A per-turn/per-step
     *  `model` is the one that actually answered, which can differ (utility profile,
     *  server-side resolution). */
    model?: string;
    /** The options the session was created with, verbatim: `createChat`'s for a chat,
     *  `ml.agent`'s for a run. */
    config?: DebugSessionConfig | DebugAgentConfig;
    /** The initial task, exactly as the model got it. Agent runs only. */
    task?: string;
    /** How {@link ExportSession.task} was SHOWN, when that is not what the person typed: their words and what they
     *  attached (a right-clicked element, whose content `task` has folded in). Absent on a plain task. */
    taskDisplay?: PromptDisplay;
    /** The page the run STARTED on. Agent runs only, and absent on a run exported from a build that
     *  predates the field. Close to a primary key when comparing runs — the same task against a
     *  different page is a different experiment — and previously recoverable only by regexing the URL
     *  back out of `config.system`, which is prose and only present when `env` was on. A run that
     *  navigates ends somewhere else; this is where it began. */
    page?: ExportPage;
    /** Images attached to the initial task, as data URLs. Agent runs only. */
    taskImages?: string[];
    outcome: ExportOutcome;
    totals: ExportTotals;
    /** The conversation in order: the user's messages and the model's answers. For a
     *  chat these are its turns; for an agent run, its `say`s and answers interleaved
     *  with the steps by {@link ExportMessage.atStep}. */
    messages: ExportMessage[];
    /** The agent loop's steps, ordered by {@link ExportStep.seq}. Agent runs only. */
    steps?: ExportStep[];
    /** The session's TIMELINE — what ran, when, and for how long. Derived; see {@link ExportEvent}. */
    events?: ExportEvent[];
    /** Every time the session was picked up again on a DIFFERENT page, oldest first. Absent when it never
     *  was, which is the ordinary case. A differ should read these before concluding two runs diverged:
     *  everything before a resume describes a page that was no longer there, and the model was told so. */
    resumes?: ExportResume[];
}

/** One resume: where the session went, where it had been, how long it sat, and what did not come with it. */
export interface ExportResume {
    /** The page it resumed ON. Absent for a resume with NO tab (TABLESS_RUN.md, "Resuming with no page"). */
    url?: string;
    /** The page it last ran on, when that was known. */
    fromUrl?: string;
    at: IsoTimestamp;
    /** How long it had been idle, in milliseconds. `at` minus the previous activity. */
    afterMs: number;
    /** What did not survive, in the runtime's own words: live element references, the page's state object,
     *  cached fetches, tools a page script defined, approval grants. Never empty. */
    dropped: string[];
    /** The run's policies the session carried across the resume, by label. Absent when it carried none. */
    kept?: string[];
    /** What the run's Python namespace kept, as the divider says it ("Python: kept 12 names", "Python: started fresh at
     *  <ISO>, because …"). Absent when the run has no Python, or the resume was recorded before this was. */
    python?: string;
}

export interface ExportPage {
    url?: string;
    /** Origin of {@link ExportPage.url}, split out so grouping by site needs no URL parsing. */
    origin?: string;
    title?: string;
}

/* ------------------------------- derived ------------------------------- */

/**
 * Run-level flags, gathered rather than scattered as optional booleans.
 *
 * DERIVED, and deliberately so: several consumers want these and would otherwise each
 * reconstruct them from different fields and disagree. Every input remains present
 * elsewhere in the document, so a consumer that distrusts our arithmetic can redo it.
 */
export interface ExportOutcome {
    status: ExportStatus;
    /** The loop stopped because it reached `maxSteps`, not because it finished. */
    hitCap: boolean;
    /** Aborted via the HUD or an AbortSignal. The transcript is partial but real. */
    cancelled: boolean;
    /** Resurrected from storage after the service worker was evicted mid-run. */
    resumed: boolean;
    /** A FATAL error (the model call failed, or the loop threw). Distinct from a tool
     *  returning an error string, which is a normal step result. Null when none. */
    error: string | null;
    /** Distinct `step` values, NOT `steps.length` — one loop turn emits several steps
     *  (a thought plus one per tool call) sharing a `step`. */
    turnsRun?: number;
    maxSteps?: number;
}

/** Summed counters. Derived for the same reason as {@link ExportOutcome}. */
export interface ExportTotals {
    /** Step records, i.e. `steps.length`. See {@link ExportOutcome.turnsRun} for the
     *  number the loop's cap is measured against. */
    steps: number;
    /** Prompt tokens across the run's own model calls. Excludes delegated sub-calls. */
    tokensIn: number;
    tokensOut: number;
    /** Tokens spent by DELEGATED sub-calls (`look`, `locate`, verify) — billed to the
     *  run but not part of the driver's own context. */
    subcallTokens: number;
    /**
     * ELAPSED wall-clock, first event to last — not time spent working. A multi-turn session includes
     * whatever the human spent between turns, so a chat left open for an hour reports an hour. Dividing
     * tokens by this gives throughput of the session, not of the model. Volatile.
     */
    wallMs: number;
    /** Per-model breakdown, so a sweep can attribute cost when a run used several
     *  (a driver plus a utility reader, say). */
    byModel: ExportModelUsage[];
}

export interface ExportModelUsage {
    model: string;
    calls: number;
    tokensIn: number;
    tokensOut: number;
}

/* ------------------------------- messages ------------------------------- */

/**
 * One conversational message. A chat turn carries both halves (`user` then `assistant`)
 * as two entries so the array reads uniformly for both session kinds.
 */
export interface ExportMessage {
    role: "user" | "assistant";
    text: string;
    at: IsoTimestamp;
    /** The cumulative step count when this arrived, so a consumer can interleave
     *  messages with {@link ExportSession.steps} in the order they happened. Agent
     *  runs only. */
    atStep?: number;
    /** Attached images, as data URLs. */
    images?: string[];
    /** User only: how `text` was SHOWN, when that is not what the person typed: their words and what they attached
     *  (a right-clicked element, whose content `text` has folded in). `text` stays what the model got. */
    display?: PromptDisplay;
    /** User role only: this message is a detached call's result (its task id, docs/spec/ASYNC_CALLS.md), which the run
     *  inbox carried to the model. No person typed it. */
    task?: string;
    /** Assistant only: the model that actually produced this, after server-side
     *  resolution. May differ from {@link ExportSession.model}. */
    model?: string;
    /** Assistant only: which profile resolved the model — marks a utility-model reply
     *  apart from the default one. */
    extend?: string;
    /** Assistant only: separate thinking text, when the model emitted any. */
    reasoning?: string;
    /** Assistant only, chat sessions: provenance the server attached (RAG/tool sources). */
    sources?: unknown[];
    /** Assistant only: token counts for this turn, when the server reported them. */
    usage?: TokenUsage;
    /** Present when this message failed. */
    error?: string;
    status?: ExportStatus;
}

/* ------------------------------- steps ------------------------------- */

/**
 * One agent step: either a thought, or a tool call with its arguments and result.
 *
 * Transient view state is NOT exported — `pending`, `awaitingApproval`, `liveStream`,
 * `ended`/`endedStep` describe a live UI, not the run. A pending step never appears in
 * an export; only its completed form does.
 */
export interface ExportStep {
    /** The loop turn this belongs to. Several steps share one. */
    step: number;
    /** Index within the current turn of a multi-turn session (`run()` then `continue()`),
     *  where `step` keeps counting across turns. */
    localStep?: number;
    /**
     * Groups the records a single model turn emitted: a thought and the tool call it
     * decided on share one `seq`. It is therefore NOT unique — 9 records over 5 turns
     * carry 5 distinct values — so it identifies a turn's event group, not a record.
     *
     * ORDER: the `steps` array is already in the order things happened. Sort by `seq`
     * only with a stable sort, or ties reorder; array order is authoritative.
     */
    seq: number;
    /** In a chat session: the chat turn this tool call belongs to (the turn's id), with `step` and `seq` both the
     *  session's count of tool calls. Absent in an agent run. */
    turn?: string;
    /** When the step completed. Volatile. */
    at?: IsoTimestamp;
    /** How long the tool took, from `toolMs`. Frequently ABSENT — the loop records it
     *  per tool call, and a thought-only record has none. Volatile. */
    durationMs?: number;
    /** The model's narration for this step, when it produced any. */
    thought?: string;
    /** Separate reasoning/thinking text, distinct from `thought`. */
    reasoning?: string;

    /** The tool called. Absent on a thought-only step. */
    tool?: string;
    /** The arguments the model emitted, verbatim — not normalised, not re-ordered. */
    arguments?: Record<string, unknown>;
    /** Schema complaints about those arguments (required/type/enum/unknown-prop),
     *  as the sidebar's red strip shows them. Absent when the args were clean. */
    argIssues?: string[];

    /**
     * The fuller captured output — what the UI shows, which can exceed what the model
     * received (see {@link ExportStep.modelResult}).
     */
    result?: string;
    /**
     * What the model ACTUALLY received, when it differs from {@link ExportStep.result}
     * — the result is clipped to a context budget while the UI keeps more. Omitted when
     * the two are identical.
     *
     * Required by the project's raw-view rule: an export must always carry the
     * model-facing text, never only the prettier one.
     */
    modelResult?: string;
    /** Where the worker's scrub cut a registered secret out of {@link ExportStep.result}, as `[start, name]`: `start` in
     *  UTF-16 code units of `result` (and of `modelResult`, which only appends), the name the placeholder
     *  `[REDACTED:<name>]` at that offset carries. Never a value or a length. Absent when nothing was cut, and in exports
     *  of steps stored before it was recorded (2026-11-29). */
    redactions?: [number, string][];
    /** How many registered values the worker's scrub took out of what crossed into the step's script (an `ml.sh` stream's
     *  head, an `ml.sh.read`), per name. Names and counts only: no position, since the script decided what of it reached
     *  `result`, so it can name a secret `result` does not show. Absent when none was, and in exports of steps stored
     *  before it was recorded (2026-11-29). */
    strippedInside?: Record<string, number>;
    /** Output the tool streamed as it worked, when it streamed. */
    streamOutput?: string;
    /** `[offsetInStreamOutput, epochMs]` per line, stamped by whatever produced the
     *  output. Lets a consumer reconstruct per-line timing. Volatile. */
    streamMarks?: [number, number][];
    /** The `@tool:<id>` token minted for this output, when one was, so a citation in an
     *  answer can be resolved back to the step that produced it. Volatile. */
    token?: string;

    /** How a privileged call was approved: auto-approved by the read-only interpreter or
     *  sandbox, consented by origin, approved by the user, denied, and so on. Absent
     *  when the tool needed no approval. */
    approval?: string;
    /** Grants this step created / reused, for privileged fetches. */
    grants?: PersistGrant[];
    /** Why the call asked when a policy that used to allow it was gone; `detail` is the sentence the model read. */
    askWhy?: AskWhy;
    reused?: ReusedGrant[];
    /** True when this step's `result` was written by the RESUME, not the tool: the run was stopped (a worker eviction, a restart) while the call ran, and `result` is the line the model was given instead. The call may or may not have taken effect. Absent on every other step. */
    resumeResult?: true;
    /** Tool names of calls from the same model reply that never started and were left out of what the model was sent after the resume. On the `resumeResult` step, or on a step of its own with no `seq` and no `tool`. Absent when none. */
    neverStarted?: string[];
    /** Nested asks: calls made from inside this step while it ran that needed the person, each with the facts it was
     *  judged on, how it was answered and when (docs/spec/ML_WIRE.md, "Per-call asking"). */
    asks?: StepAsk[];
    /** The `ml.sh` calls this step made, in the order they finished: what the host measured of each, and for a call no
     *  one was asked about, what allowed it, the argv the host got and what it reported (`unasked`). */
    shCalls?: ShCallSpan[];
    /** What the cell (exec / python_exec) did, recorded by the worker: where it ran, why it was not inside the dialect,
     *  the step meter, the functions it called. Never model-facing. Absent means unknown, never inside nor outside
     *  (docs/spec/CELL_FACTS.md). */
    cell?: CellFacts;

    /** A COUNT of matched DOM elements. Never the nodes: they cannot cross the bus. */
    elements?: number;
    /** Visualisation of the CALL, as the sidebar rendered it. Data, never code. */
    renderIn?: RenderDescriptor;
    /** Visualisation of the RESULT. */
    renderOut?: RenderDescriptor;
    /** What was fed back into the model's context off the back of this step (a crop
     *  after a `locate`, say), and why. */
    feedback?: ToolFeedback;

    /**
     * Token counts for the model call that produced this step. In practice this sits on
     * the THOUGHT record of a turn, not on the tool call it led to — the tokens were
     * spent deciding, and the tool call is the consequence. Do not expect it per tool.
     *
     * `session.totals.tokensIn` sums these, so it counts the re-sent conversation once
     * per turn. That is what a run COST; it is not the count of distinct tokens.
     */
    usage?: TokenUsage;
    /** Tokens spent by delegated sub-calls made DURING this step. */
    subUsage?: SubcallUsage;
}

/* ------------------------------- timeline ------------------------------- */

/**
 * One thing that HAPPENED, on the wall clock: a run, a model call, a tool step, a delegated sub-call, a
 * model being loaded.
 *
 * This is the session's timeline, and it is DERIVED — like {@link ExportOutcome} and {@link ExportTotals},
 * and for the same reason. Every input is already elsewhere in the document, but the arithmetic that turns
 * step records into spans is easy to get subtly wrong and easy to disagree about, so it is published rather
 * than left to each consumer:
 *
 *  - A step's timestamp is when it FINISHED, so every span runs BACKWARDS from it. Reconstructed naively,
 *    each bar sits one generation to the right of the work it describes.
 *  - A tool step is ONE event with {@link ExportEvent.phases}, because the model deciding, the human at the
 *    approval gate and the tool running are three different kinds of time inside one step. The wait is the
 *    step's wall clock but not the machine's work, and it is frequently the largest part.
 *  - A model LOAD is its own event rather than slow generation — the difference between "the model was
 *    slow" and "the model wasn't there yet". Only real loads appear: a resident model reports a few ms of
 *    bookkeeping on every call, which is floored out.
 *  - Delegated sub-calls (a vision reader) are separate events carrying {@link ExportEvent.parent}, so a
 *    different model's work is attributable instead of hidden inside the step that spawned it.
 *  - A STREAMED call's generation is subdivided further — thinking, tool-call fragments, answering, in the
 *    order they actually happened. See {@link ExportEventPhase}.
 *
 * Finished work by default. A snapshot of a session still running can also carry the work IN FLIGHT — see
 * `ExportProvenance.includeInFlight` and {@link ExportEvent.open} — which is what a live dashboard wants; a
 * document of a completed run has none, because a span whose right edge is "when the file was written" is not
 * a measurement of anything.
 *
 * The panel's own lane draws EVICTIONS too, read off consecutive `/api/ps` polls. Those are facts about the
 * BOX rather than about a session — nothing in a session records them — so they are not exported here.
 */
/**
 * What a timeline event IS.
 *
 * `run` the whole session · `gen` one model call · `tool` a tool step (with {@link ExportEvent.phases}) ·
 * `embed` a delegated sub-call · `load` a model arriving in memory. `evict`, `error` and `note` are drawn by
 * the resource panel but are not derivable from a session, so they do not appear in a session export.
 *
 * @unstable This set GROWS — the timeline is a general format, not a session-specific one, and other
 * producers (a benchmark sweep, say) time spans a session has no concept of. Switch on the kinds you know
 * and fall through on the rest; do NOT write an exhaustive switch that treats an unknown kind as an error.
 * The generated schema keeps these values as an enum for codegen while still accepting others, so an added
 * kind cannot fail a validator built against an older version.
 */
export type ExportEventKind =
    | "run" | "session" | "gen" | "tool" | "embed" | "load" | "evict" | "error" | "note" | "serve" | "aside";

export interface ExportEvent {
    /** What kind of thing happened — see {@link ExportEventKind}, which GROWS. */
    kind: ExportEventKind;
    /** Human-readable, as the panel labels it — the model id for a generation, the tool name for a step. */
    label: string;
    /** When it BEGAN. Volatile. */
    at: IsoTimestamp;
    /** When it ended. Absent on an instant (a point on the timeline, not a span) and on an event that had
     *  not finished — {@link ExportEvent.open} tells those two apart. Volatile. */
    endedAt?: IsoTimestamp;
    /** `endedAt - at`, which is the number a timeline is usually read for. Absent on an instant, and on an
     *  open event, which has {@link ExportEvent.elapsedMs} instead. Volatile. */
    durationMs?: number;
    /**
     * This had NOT FINISHED when the document was written — a model still generating, a tool still running, a
     * person still at an approval gate. Present only in a snapshot of a live session (see
     * `ExportProvenance.includeInFlight`); a document of finished work never contains one.
     *
     * It is a separate flag rather than a missing `endedAt` because that spelling already means an INSTANT,
     * and the two are opposites: one is a moment with no duration, the other a duration with no end yet.
     */
    open?: true;
    /** How long an {@link ExportEvent.open} event had been going, measured to the document's `exportedAt`.
     *  Deliberately NOT `durationMs`: that field means a measured length, and a consumer summing the two
     *  together would be adding a fact to a reading that is still moving. Volatile. */
    elapsedMs?: number;
    /** The model that did the work, where one did. A sub-call names the READER, not the driver. */
    model?: string;
    /**
     * This event's own id, and the event that SPAWNED it — a sub-call's parent is its step, a step's parent
     * is the run. Following `parent` gives the lineage the panel lights up on hover.
     *
     * Opaque, and unique within this document only. They EMBED the session hash, which is volatile — pass
     * strings through {@link canonicalizeText} before diffing, which handles it.
     */
    id?: string;
    parent?: string;
    /** The step this came from, matching {@link ExportStep.seq} — how a timeline event gets back to the
     *  record that produced it. Absent on events that belong to the session as a whole. */
    seq?: number;
    /** The tool that ran, on a `tool` event. Same value as {@link ExportEvent.label}, named so a consumer
     *  switching on `kind` need not know that. */
    tool?: string;
    /** A `tool` event's parts, in the order they happened and contiguous from {@link ExportEvent.at}.
     *  Durations rather than absolute ends, since that is what they are read as. Volatile. */
    phases?: ExportEventPhase[];
    /** What it cost, on the kinds that spend tokens. */
    cost?: ExportEventCost;
}

/**
 * A stretch WITHIN one event, by what was happening during it.
 *
 * `model` the model working · `wait` a human at the approval gate · `tool` the call running.
 *
 * `think` / `answer` / `call` SUBDIVIDE the model's own time, by which channel it was emitting on. They
 * appear only for a STREAMED call, where that is observable line by line; a non-streamed response is one
 * object with one duration, and splitting it by text length would be inventing a boundary. `model` is
 * therefore both the unsplit fallback and, on a streamed call, the stretch before the first token — prompt
 * eval, queue and network, which is the model's time but none of its channels.
 *
 * @unstable This set GROWS, for the same reason {@link ExportEventKind} does: a phase is a distinction
 * someone found worth drawing, and there are more of them than are drawn today.
 *
 * The one already in sight is how a tool was DISPATCHED — in process, or by calling an HTTP endpoint that
 * evaluates it. Note what that is and is not: it is a fact about our own dispatch, not about where the work
 * ended up. An in-process tool can itself attach to something outside the web engine (a VM or container over
 * IPC), and we cannot see that; what we can always answer is whether WE made an HTTP request to evaluate it.
 * Claiming "local" would be claiming the part we cannot observe.
 *
 * It is worth a phase of its own because equal spans mean different things: an HTTP-dispatched one also
 * contains the network and somebody else's queue. Which is the requirement that falls out of it — a remote
 * executor MUST report its own measured evaluation time, exactly as Ollama reports `eval_duration` beside
 * our wall clock. Without that the span is uninterpretable in precisely the way {@link
 * ExportEventCost.promptEvalMs} exists to fix: one number that is the tool plus the network, and a
 * difference between two runs attributable to neither.
 *
 * `prefill` / `decode` split a generation by the ENGINE's own durations (patched Ollama's `gen.end`), anchored
 * at its end; `other` is what lies between the request taking the runner and the prefill — neither phase, and
 * named as neither rather than folded into one. `swap` is a host-RAM prompt-cache swap the engine timed before
 * the prefill — a conversation's KV cache moved out of the slot and, if it was there, this one's moved back.
 * `load` is the first stretch of a call whose wall clock contained a model load: the wait for the model to
 * arrive, before it read a token. The load's own span (kind `load`) sits beneath it.
 *
 * Switch on the kinds you know and fall through on the rest.
 */
export type ExportPhaseKind = "model" | "wait" | "tool" | "think" | "answer" | "call" | "queue" | "net" | "boot" | "dispatch" | "weights" | "context"
    | "prefill" | "decode" | "other" | "swap" | "load";

export interface ExportEventPhase {
    kind: ExportPhaseKind;
    ms: number;
}

export interface ExportEventCost {
    inTokens: number;
    outTokens: number;
    /** Output tokens per second. Absent when nothing timed the call. Volatile. */
    tokPerSec?: number;
    /** Which clock {@link ExportEventCost.tokPerSec} came from: Ollama's own generation timing, our wall
     *  clock, or a mix across several calls. A rate that silently mixed the two would imply a precision it
     *  does not have. Absent alongside the rate. */
    genBasis?: "eval" | "wall" | "mixed";
    /** Ollama's generation-only time and our wall clock for the SAME call, when both are known. Volatile. */
    evalMs?: number;
    wallMs?: number;
    /** Reading the prompt, before a token came back. Real model work, and it scales with the conversation —
     *  a system prompt re-sent every turn is paid for every turn.
     *
     *  It is here because the remainder is otherwise uninterpretable: `wallMs - evalMs` is prompt eval PLUS
     *  queue PLUS network, and those are not the same kind of thing. Prompt eval belongs to the model and
     *  should count against it; queue and network are facts about the box and the moment. As one number a
     *  difference between two models cannot be attributed to either. Volatile. */
    promptEvalMs?: number;
}

/* ------------------------------- diffing ------------------------------- */

/**
 * Field paths whose values change between two runs of the same task without the run
 * behaving differently. A consumer comparing exports should strip these first, or it
 * will diff wall-clock noise instead of behaviour.
 *
 * Published as data so a differ does not have to hardcode our field names.
 *
 * NOT SUFFICIENT ON ITS OWN — see {@link VOLATILE_PATTERNS}, which covers the same volatile values
 * where they appear inside free text, and which no amount of field removal can reach.
 */
export const VOLATILE_FIELDS: readonly string[] = [
    "exportedAt",
    "generator.build.buildTime",
    "session.hash",
    "session.createdAt",
    "session.lastAt",
    "session.totals.wallMs",
    "session.messages[].at",
    // A message carries the same TokenUsage a step does, and a CHAT export is all messages and no
    // steps — so omitting these left that whole session kind with nothing stripped but the envelope.
    "session.messages[].usage.genMs",
    "session.messages[].usage.evalMs",
    "session.messages[].usage.loadMs",
    "session.messages[].usage.promptEvalMs",
    "session.steps[].at",
    "session.steps[].durationMs",
    "session.steps[].streamMarks",
    "session.steps[].token",
    "session.steps[].usage.genMs",
    "session.steps[].usage.evalMs",
    "session.steps[].usage.loadMs",
    "session.steps[].usage.promptEvalMs",
    // The timeline is mostly clock: what survives stripping is the SHAPE of the run — which events, in
    // what order, spawned by what, costing how many tokens — which is the behaviour worth diffing.
    "session.events[].at",
    "session.events[].endedAt",
    "session.events[].durationMs",
    "session.events[].elapsedMs",
    "session.events[].phases",
    "session.events[].cost.tokPerSec",
    "session.events[].cost.evalMs",
    "session.events[].cost.wallMs",
    "session.events[].cost.promptEvalMs",
];

/**
 * Volatile values that appear INSIDE text, which stripping fields cannot remove.
 *
 * A tool-output pointer is the case that forces this. `steps[].token` is correctly listed as volatile
 * above, but that same id is deliberately surfaced to the model as text: as an `@tool:a39f599` citation
 * in an answer, as the `ref` argument of a `dereference` call, and in the token line appended to a tool
 * result. Delete the field and every one of those copies remains, so a differ that follows
 * {@link VOLATILE_FIELDS} faithfully still diffs pure noise — and worse, it diffs noise that LOOKS like
 * behaviour, since the surrounding sentence is identical and only the id moved.
 *
 * Apply these to every string value that survives field-stripping, then compare.
 *
 * Use {@link canonicalizeText}, which also handles the session hash.
 */
export const VOLATILE_PATTERNS: readonly { pattern: RegExp; replace: string }[] = [
    /** A minted tool-output pointer: 7 hex characters (6 of payload plus a check character). The
     *  `@tool:` prefix is what makes this safe to apply blindly — the hex alone would not be. */
    { pattern: /@tool:[0-9a-f]{7}\b/g, replace: "@tool:<id>" },
];

/**
 * The session hash is volatile in text too, but deliberately NOT in {@link VOLATILE_PATTERNS}: it is
 * eight bare hex characters, and a pattern that loose would also strike a colour, a short commit or any
 * hex the page happened to contain — masking real differences while claiming to remove noise. It does
 * not need a pattern, because its value is known: take `session.hash` and replace that literal string.
 */
export function canonicalizeText(text: string, sessionHash?: string): string {
    let out = VOLATILE_PATTERNS.reduce((t, { pattern, replace }) => t.replace(pattern, replace), text);
    if (sessionHash) out = out.split(sessionHash).join("<hash>");
    return out;
}
