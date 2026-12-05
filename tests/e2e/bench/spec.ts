// spec.ts — the TYPED configuration surface of the bench.
//
// A bench spec is a TypeScript module, not JSON, so filling one in is autocompleted and checked: the
// dimension keys you declared are the keys `apply()` receives, a dimension's literal values are the union
// its parameter accepts, and a task's `succeeded` predicate is typed against what it is actually handed.
// A typo in a dimension name is a compile error rather than a cell that silently never varies.
//
// Everything here is DATA plus two hooks (`apply`, `succeeded`). The runner does the walking; a spec never
// drives a browser itself, so a spec is readable as a description of an experiment.

/** A dimension is a named axis of the matrix: its values are the levels the sweep varies over. */
export type DimensionValue = string | number | boolean;
export type Dimensions = Record<string, readonly DimensionValue[]>;

/** One point in the matrix: each dimension bound to one of its values. */
export type Combo<D extends Dimensions> = { [K in keyof D]: D[K][number] };

/** How a run is scored. Handed to a task's `succeeded` predicate. */
export interface TaskOutcome {
    /** the model's final answer for the measured turn */
    answer: string;
    /** the tool steps it took (deduplicated, in order) */
    steps: { tool?: string; arguments?: Record<string, unknown>; result?: unknown }[];
    /** the raw debug events, if a predicate needs something the summary doesn't carry */
    events: Record<string, unknown>[];
    result: { summary?: string; steps?: number; cancelled?: boolean } | null;
    /** every gate the run's approver ruled, in order: an ml.sh ask is `tool: "sh"`, `nested`, its `arguments` the call's facts */
    approvals: { tool?: string; arguments?: Record<string, unknown>; decision?: string; step?: number; nested?: boolean }[];
}

/**
 * A history to install BEFORE the measured turn.
 *
 * Turn 1 runs against the scripted fake-LLM, so the experiment decides exactly what the model will find in
 * its context — a corrupted pointer, a tool call that failed, a large captured output. The backend then
 * swaps to the real model and the task runs as a follow-up in the SAME session. Nothing is fabricated: the
 * loop really produced that history, so the fault the model is recovering from is a real fault.
 *
 * This is what makes error-recovery measurable rather than incidental. Waiting for a real model to corrupt
 * an identifier by chance needs hundreds of runs; seeding the corruption measures the recovery directly.
 */
export interface BenchSeed {
    /** the task the scripted turn is given (it is the setup, and is never scored) */
    task: string;
    /** fake-LLM script steps: `{ content }`, `{ tool, args }`, or `(reqBody) => step` */
    script: unknown[];
}

/**
 * Whether a task belongs to the REGRESSION SUITE (`run.mjs --regression`, regress.mjs), and why or why not. Required on
 * every task, so a spec that forgets to decide fails the type check. Include a task only when all of these hold:
 * it is scored from the run itself (its answer and steps, never what the model says it did); it uses local fixtures
 * only (no live web); its right answer does not change; it does not depend on its spec's other dimensions (the suite
 * runs the default build, over a model list given at run time); and its pass rate sits away from 0 and 1 for at least
 * one model in the list, since a task every model always passes can only show a total break.
 */
export interface RegressionChoice {
    included: boolean;
    /** why, in a sentence: shown in the suite's report beside the task */
    reason: string;
}

export interface BenchTask {
    /** stable id — it names the cell's artifact directory, so changing it discards that cell's cache */
    id: string;
    /** whether the regression suite runs it, and why (see RegressionChoice) */
    regression: RegressionChoice;
    /** the task given to the model */
    task: string;
    /** start route on the test site (e.g. "/spreadsheet"); see `GET /examples` for the list */
    start?: string;
    /** limit to this subset of domTools — a smaller system prompt and far fewer tokens per turn */
    tools?: string[] | null;
    /** wire python_exec as an extra tool */
    python?: boolean;
    /** enable tool tokens (pointers) */
    toolTokens?: boolean;
    /**
     * Turn on the extension's "Allow in Incognito" before the run. Off by default, as in a fresh install, and then a
     * private rendered fetch (`fetch_url({ rendered: true })` without credentials) returns guidance instead of the page,
     * so a task about RENDERING sets it, or it measures recovery from that error. Part of the task's hash.
     */
    incognito?: boolean;
    /**
     * Run with ml.sh ON against a real `wmlhost`, over a fresh temp workspace holding `files`, with each of `manifests`
     * stored for it as Settings stores one (run-once.mjs `shell`). Every gate of such a run is ruled by `shLeaseDecide`
     * (bench/sh-lease-approver.mjs), whatever the sweep's `approve` says: only the run's own exec step is approved, and
     * every ml.sh ask is denied. Needs a UI `surface`. Part of the task's hash.
     */
    shell?: { files?: Record<string, string>; manifests?: Record<string, unknown>[] };
    /**
     * Files attached to the run's first message, as a person attaches them from the HUD: the run's session holds them and
     * a worker-hosted run's Python reads them under /files/attached/ (a text file the message can hold whole is also
     * framed into it, FILE_INLINE_MAX). Needs a UI `surface`. Their bytes are part of the task's hash.
     */
    files?: { name: string; type: string; text: string }[];
    /**
     * Entries put in the SECRET REGISTRY before the run, as Settings, Secrets stores them (`ml_secret_registry` in
     * `chrome.storage.local`): every crossing into a script or the model then scrubs each value to `[REDACTED:<NAME>]`.
     * A fixture's value is a fixed fake string, never a real credential. Part of the task's hash (names and the values' sha).
     */
    secrets?: { name: string; value: string }[];
    /**
     * Files at rest in the run's `/files/agent/` before its first model call, keyed `agent/<path>` (the TEST-ONLY
     * `agentFiles` of `__mlStartUserRunForTest`): a state no attachment produces, such as a hidden `.env` or a file whose
     * registered value reads masked. Needs a UI `surface`. Part of the task's hash (paths and the texts' sha).
     */
    agentFiles?: Record<string, string>;
    /**
     * The page's viewport and device pixel ratio (Playwright's 1280 x 720 at 1 otherwise). Also an `apply` effect. Part of
     * the task's hash when set.
     */
    display?: { width: number; height: number; dpr?: number };
    /** a SECOND measured turn in the same session */
    followup?: string;
    /**
     * An INTERVIEW: each of these is sent as the next turn once the one before it ends, and each turn's answer is kept
     * (`outbox/turn-<n>.md`, and the cell's `turns`), so the page can set the answers side by side. A panel
     * (tests/e2e/panel/*.json) is a spec of one such task over a `model` dimension, usually with no predicate: a model
     * there is a reader asked what it makes of the tools, not a subject scored. Not combined with `followup`.
     */
    asks?: (string | AskDef)[];
    /** turn 1's own check, as an ask's `expect` (see AskDef) */
    expect?: Expect;
    /** what turn 1's `expect` looks for, in words: shown beside its result */
    why?: string;
    /** turns asked only when an answer calls for one (see FollowUp), apart from the fixed `asks` */
    followUps?: FollowUp[];
    /** start the run as a person does from that UI ("hud", "overlay", "chat"); null/absent is a console `ml.agent` run */
    surface?: string | null;
    /** watch expressions shared with the model through `ml.current` (and the person's note on each, by expression) */
    sharedWatches?: string[];
    watchNotes?: Record<string, string>;
    /** install a history before the measured turn (see BenchSeed) */
    seed?: BenchSeed;
    /**
     * fake-LLM script for the measured turn, used only when no real backend is configured. It is what
     * makes a cell DETERMINISTIC: the same task can be scripted to re-emit, to cite, or to mistype an
     * identifier, so the metric extractors can be checked against a run whose answer is known before it
     * starts. Ignored against a real model, which writes its own.
     */
    script?: unknown[];
    /** extra ml.agent options for this task */
    agentOptions?: Record<string, unknown>;
    /**
     * Stream the model's turns (`stream: true`), as the HUD does: each turn is read from the stream and its tool calls
     * assembled from chunks, rather than one plain call per turn. Unset: off for a console run, on for a run started
     * from a UI `surface` (what that surface sends). A cell's `stream` overrides it. The run records which it was and
     * how many stream deltas it saw (`measurement.stream`).
     */
    stream?: boolean;
    /** `false` keeps this task's run directories (screenshots, page text) off the bench store (sync.mjs); its rows still go */
    sync?: boolean;
    /**
     * Keep the run open after its last turn, in a process of its own, to go on talking to it (bench/hold.mjs; attach with
     * `converse.mjs --attach`): `true` always, `"failures"` only when it errored or was wrong. A sweep's `--hold` wins.
     */
    hold?: boolean | "failures";
    /** minutes a held run waits for a message before it lets go (default 30; a sweep's `--hold-idle` wins) */
    holdIdleMinutes?: number;
    /** how long one run of this task may take before it is recorded as a timeout */
    timeoutMs?: number;
    /**
     * Did the run get the right answer? The bench cannot know what right looks like, so a task carries its
     * own predicate. A task WITHOUT one reports "not scored" rather than counting as a failure — which is
     * honest, and keeps a task usable for measuring behaviour (token cost, re-emission) when correctness
     * is not the question being asked.
     */
    succeeded?: (outcome: TaskOutcome) => boolean;
}

/** One turn of an interview as a check sees it: what was asked, the answer, and the tool steps taken during it. */
export interface TurnView {
    /** the turn's number in the session (1 is the task) */
    n: number;
    ask: string;
    answer: string;
    /** whether the turn finished with an answer (a timed-out turn did not) */
    answered: boolean;
    /** the tools called during the turn, in order */
    tools: string[];
    /** it stopped at the step cap */
    capped: boolean;
    steps: { tool: string; arguments?: unknown; result?: unknown }[];
}

/** The interview so far, as a check sees it: which model, and every turn up to this one. */
export interface RunView { model: string | null; turns: TurnView[] }

/** A check on one turn's answer: true when it is what the interview expected. Its result lands in rows.json,
 *  summary.md and the page, so a before/after is a diff of two sweeps. A check that throws counts as false. */
export type Expect = (turn: TurnView, run: RunView) => boolean;

/** An ask with a check: the text sent, and what a right answer does (`why`, in words, shown beside the result). */
export interface AskDef { ask: string; expect?: Expect; why?: string }

/**
 * A turn asked only when an answer calls for it: after fixed turn `after` (1 is the task; absent: after any fixed turn),
 * when `when` holds for that turn. Each is asked at most once, and never counts as one of the interview's turns: models
 * answer different follow-ups, so they are shown under the answer they followed, not side by side.
 */
export interface FollowUp {
    after?: number;
    when: (turn: TurnView, run: RunView) => boolean;
    ask: string | ((turn: TurnView, run: RunView) => string);
}

/** An interview written as code (`<name>.interview.ts`, default export): what a `tests/e2e/panel/*.json` file says,
 *  plus checks on the answers and conditional follow-ups. */
export interface InterviewDef {
    kind: "interview";
    /** what the interview is for: the page's and summary.md's description */
    about?: string;
    task: string | AskDef;
    asks?: (string | AskDef)[];
    followUps?: FollowUp[];
    /** "hud", "overlay", "chat", or "console" (the default: a console ml.agent run); `--surface` overrides it */
    surface?: string | null;
    start?: string;
    sharedWatches?: string[];
    watchNotes?: Record<string, string>;
    hold?: boolean | "failures";
    holdIdleMinutes?: number;
}

/** An interview file's default export, checked: a task, and asks that are text or `{ ask }`. */
export function defineInterview(def: Omit<InterviewDef, "kind">): InterviewDef {
    const text = (a: string | AskDef) => (typeof a === "string" ? a : a?.ask);
    if (!text(def.task)?.trim()) throw new Error("defineInterview: no task");
    for (const a of def.asks ?? []) if (!text(a)?.trim()) throw new Error("defineInterview: an ask with no text");
    for (const f of def.followUps ?? []) if (typeof f.when !== "function" || !f.ask) throw new Error("defineInterview: a follow-up needs `when` and `ask`");
    return { kind: "interview", ...def };
}

/** What a combination of dimension values DOES to a run. Returned by the spec's `apply`. */
export interface CellEffects {
    /** query parameters added to the task's `start` route for this cell (a page drawn per cell, e.g. a font size) */
    startParams?: Record<string, string | number>;
    /** the page's viewport and device pixel ratio for this cell (see BenchTask.display) */
    display?: { width: number; height: number; dpr?: number };
    /**
     * esbuild `--define` values for a VARIANT BUILD of the extension. An experimental dimension belongs
     * here rather than in the product's config: the build takes ~25ms, and a hypothesis that may well
     * conclude "the current design was fine" should add zero product surface. Ship a real setting only if
     * the variant wins.
     */
    defines?: Record<string, string>;
    /** options merged into the ml.agent call */
    agentOptions?: Record<string, unknown>;
    /** stream the model's turns, overriding the task's `stream` (a `stream: [false, true]` dimension maps here) */
    stream?: boolean;
    /** override the backend for this cell (typically just the model) */
    backend?: { model?: string; chatUrl?: string; key?: string };
    /** override the task's tool subset */
    tools?: string[] | null;
    toolTokens?: boolean;
    python?: boolean;
    /** override the task's `incognito` (an `incognito: [false, true]` dimension maps here) */
    incognito?: boolean;
    /**
     * Start the run from a UI surface ("hud", …) instead of a console `ml.agent`, overriding the task's own `surface`;
     * `null` forces a console run. A UI run gets the kit a person's run gets, so `tools`, `python`, `toolTokens`,
     * `agentOptions` and a task's `seed` do not apply to it; `stream` does.
     */
    surface?: string | null;
}

export type ApprovePolicy = "auto" | "deny" | "readonly" | "hold";

export interface BenchSpec<D extends Dimensions = Dimensions> {
    /** names the sweep, and its artifact directory */
    name: string;
    /** the suite its runs are logged under in scores.sqlite (`suite`): "regression" for the regression suite's sweep */
    suite?: string;
    description?: string;
    /**
     * Runs per cell. Models are stochastic: one run per cell measures sampling, not the thing under test.
     * Five is the floor at which a difference is worth believing; the report shows spread, not a point.
     */
    repeats?: number;
    /** default per-run timeout, overridable per task */
    timeoutMs?: number;
    /** `false` keeps every run directory of this sweep off the bench store (sync.mjs): for sweeps against private pages */
    sync?: boolean;
    /** approval policy for every run in the sweep */
    approve?: ApprovePolicy;
    /**
     * When to snapshot the BROWSER — every open page, a screenshot plus the DOM.
     *
     * `"failure"` (default) fires only when a run errored, timed out or threw. That is the case where the
     * transcript simply stops and the page holds the explanation: a modal nobody dismissed, a login wall,
     * a spinner that never resolved. `"always"` also captures a clean run, for comparing what two models
     * were LOOKING at rather than what they did. `"never"` for a long sweep where disk beats diagnosis.
     */
    capture?: "failure" | "always" | "never";
    /**
     * Rerun a failed cell IN THE SAME INVOCATION, by the class of its failure (metrics.mjs `failureClass`): `transport`
     * (the server or the network) at most this many times, unlimited when absent, after a growing wait; any other
     * failure (a harness timeout, an error) at most `other` times, after which the cell is final and failed. Counted over
     * the cell's attempts under one cache key, so the limit holds across resumes. Absent: a failed cell runs once per
     * invocation and again on the next, as it always has.
     */
    reruns?: { transport?: number; other?: number };
    /** a dimension whose values run SIDE BY SIDE (cells.mjs `interleave`): repeat by repeat, task by task, the first
     *  value rotating, so a drift over a sitting falls on every value alike. The arm of a confirmatory sweep. */
    interleave?: keyof D & string;
    /**
     * Run in SITTINGS with a pre-flight (sitting.mjs): before a sitting starts, the tree must be clean and at the first
     * sitting's commit, and each selected model's digest and served sampling defaults, the sha256 of each named file and
     * of each named text must match the earlier sittings'; else the sweep refuses to start. Each sitting's record goes to
     * the sweep's sittings.jsonl.
     */
    preflight?: { files?: string[]; texts?: Record<string, string> };
    /** the axes of the matrix */
    dimensions: D;
    /** the tasks each combination is run against */
    tasks: BenchTask[];
    /**
     * Turn one point of the matrix into concrete effects. Receives the whole combination, so an effect may
     * depend on several dimensions at once. Omit it for a sweep whose dimensions are only labels (e.g.
     * comparing tasks across models, where `model` is handled by the default mapping below).
     */
    apply?: (combo: Combo<D>) => CellEffects;
}

/**
 * Identity helper that pins the dimension types so `apply(combo)` and the report get literal types.
 * The `const` type parameter is what makes `["hex", "words"]` infer as that union rather than `string[]`.
 */
export function defineBench<const D extends Dimensions>(spec: BenchSpec<D>): BenchSpec<D> {
    checkRegression(spec.tasks, spec.name);
    return spec;
}

/** Throw unless every task decided whether it is in the regression suite, with a reason that says something. The type
 *  makes the field required; this catches a `reason: ""` and a spec written in plain JS. */
export function checkRegression(tasks: readonly Partial<BenchTask>[], where: string): void {
    for (const t of tasks) {
        const r = t.regression;
        if (!r || typeof r.included !== "boolean" || typeof r.reason !== "string" || !r.reason.trim()) {
            throw new Error(`${where}: task ${t.id ?? "(no id)"} needs \`regression: { included, reason }\` with a reason (see RegressionChoice in bench/spec.ts)`);
        }
    }
}
