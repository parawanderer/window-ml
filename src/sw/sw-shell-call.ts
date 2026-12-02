// sw-shell-call.ts — one `ml.sh` call made from inside a running step: the host's facts, a policy's or the person's
// answer, the start, and each output kept as a pointer the script reads by range.

// docs/spec/SHELL.md, "One call". The script names an argv; the HOST resolves what it means (program, cwd, paths, repo,
// sandbox) and starts nothing until this worker says so (`spawn` then `start`). What decides is never the script's word:
// a policy judges the host's facts (sw-policies.ts `judgeCall`), and a call no policy answers is a nested ask on the
// running step (sw-asks.ts), whose card shows those facts and never the script. A store not yet loaded answers "ask",
// and the call is judged again just before it starts, so a `deny` saved while the card waited still holds.
//
// Called only by the worker for a run it hosts, with the run and the step's seq it already knows (an isolated exec's
// channel, iso-channel.ts): no page-started message reaches here (tests/redteam.test.js).

import type { EffectsData } from "../effects";
import type { ShCallSpan, ShUnasked } from "../contract";
import type { TokenStore } from "../pointers/token-pipe";
import { bytesOf, HostError, hostTakesEnvelope, READ_CHUNK, type HostClient, type HostPutFacts, type HostEnvelope, type HostFacts, type HostStream } from "../shell/host-protocol";
import { credentialFor, envelopeFor, isShipped, factsFlavour, flavourReplan, envelopeMismatch, envelopeText, manifestFor, manifestsFor, parseShRun, planSpawn, protectedChangesText, shFacts, shOut, shOutcome, shResult, wireCodeOf, REVEALS_CAUSE, revealsAllowOf, revealsListed, ShRefused, SH_HEAD_BYTES, SH_HOST_TIMEOUT_MS, SH_LEASE_MS, type ShFacts, type ShOut, type ShResult, type ShRunRequest, utf8CutTail } from "../shell/sh-call";
import { OUTPUT_CAP } from "../contract/contract-pointers";
import { detachedCapMs, detachTask, SIGN_IN_HINT, type TailAnswer, type TaskOutcome } from "./sw-tasks";
import { toolToken } from "../util";
import { defineState } from "../state-registry";
import { binaryKind } from "./body-read";
import { judgeCall, askWhyOf, askedByPolicy, revealsAskWhy, BROKEN_POLICY_CAUSE } from "./sw-policies";
import { getConfig } from "./sw-llm";
import { base64Of, parseShPut, putFacts, putRefusalText, putTooLargeText, type PutFacts } from "../shell/sh-put";
import { readStoredBytes, storeText } from "./sw-values";
import { noteAskOutcome, raiseAsk } from "./sw-asks";
import { recordRunLog } from "./sw-run-log";
import { MAX_DETAIL_STRING } from "../log/housekeeping";
import { ASKED_TAIL_CHARS, PEEK_DEFAULT_BYTES, peekBytesFor, peekDetail } from "../shell/sh-tail";
import { forModel } from "./sw-scrub";
import { registryReady, registrySubsNow } from "./sw-secret-registry";
import { cutsInJson, heldTail, margin, scrubRange, shiftCuts, tokenTail, type RedactionCut, type RegistrySub } from "../secret-registry";
import { scrubMarkerEnds } from "../secret-scrub";
import { holdOutput, shellHost, ShellUnavailable, withShell, type ShellHost } from "./sw-shell";
import { hideRuleWords, spawnBound } from "./sw-spawn";
import { manifestsReady, storedManifests } from "./sw-manifests";
import { flavourOf, revealingName, type ProgramManifest } from "../shell/program-manifest";
import { operandArgs, operandChanges, type RanCall } from "../shell/manifest-proposal";

/** The step a call is made from, as the worker knows it: never anything the script said. */
export interface ShCallContext {
    runId: string;
    /** The OFFSET seq of the running step (what every surface and the ask key use). */
    seq: number;
    /** The loop's own step and seq of that step, as it notes its own pointers (TokenStore). */
    local: { step: number; seq: number };
    /** Aborted when the run is cancelled: a call waiting is denied, a running one is cancelled. */
    signal: AbortSignal;
    /** The run's pointers, where each output's pointer is noted. */
    tokens: TokenStore;
    /** `false`: the call never detaches (the extension's own read, which nothing awaits as a task). Set by worker code only. */
    lease?: false;
    /** Where the run's turn was started, read when a call needs it (`ml.sh.put` refuses a remote one); absent or null
     *  means unknown, which `put` refuses too. */
    origin?: () => { remote?: boolean } | null | undefined;
}

/** What a call answers the script: its value, or the error it throws, with the `ml` wire's code. */
export type ShAnswer = { ok: unknown }
    | { error: string; code: "Refused" | "Denied" | "BadRequest" | "TooLarge" | "SecretHandle" | "Failed" }
    /** The call outran its lease and runs on as task `task`: the script's await throws, and the result arrives later. */
    | { error: string; code: "Detached"; task: string };

/** How many outputs the host keeps for one run before the oldest is released (its pointer then holds its head only). */
export const SH_HELD_PER_RUN = 32;

/** The version probe's limits (the coordinator's ruling): two seconds, and the first 4 KiB of what it prints. */
export const PROBE_TIMEOUT_MS = 2000, PROBE_BYTES = 4096;

/** The calls a step has made and its tool result has not yet carried to the timeline, by run and the step's OFFSET seq. */
const spansByStep = new Map<string, ShCallSpan[]>();   // state: plumbing — filled by shRun, drained when the step's tool returns
/** At most this many steps' spans wait to be drained; past it the oldest go (a call whose step is never drained). */
const SPAN_STEPS_MAX = 256;
/** How many registered values the scrub took out of what crossed into a step's script, per name, by the same key as
 *  {@link spansByStep}: the step's "stripped inside" line (SECRET_HANDLES.md, "Where no position can be carried"). */
const innerCutsByStep = new Map<string, Record<string, number>>();   // state: plumbing — filled as a stream or a read crosses into the script, drained with the spans

/**
 * Count the cuts a scrub made in text crossing into a step's script.
 * @param ctx the step
 * @param counts the scrub's counts, per name
 */
function noteInnerCuts(ctx: Pick<ShCallContext, "runId" | "seq">, counts: Record<string, number>): void {
    const names = Object.keys(counts).filter((n) => counts[n] > 0);
    if (!names.length) return;
    const k = `${ctx.runId}:${ctx.seq}`;
    const now = innerCutsByStep.get(k) ?? {};
    for (const n of names) now[n] = (now[n] ?? 0) + counts[n];
    innerCutsByStep.set(k, now);
    if (innerCutsByStep.size > SPAN_STEPS_MAX) innerCutsByStep.delete(innerCutsByStep.keys().next().value!);
}

/**
 * Take a step's inner cuts, forgetting them.
 * @param runId the run
 * @param seq the step's offset seq
 * @returns names and counts, or undefined when the scrub took nothing out on the way into the step's script
 */
export function takeInnerCuts(runId: string, seq: number): Record<string, number> | undefined {
    const k = `${runId}:${seq}`;
    const c = innerCutsByStep.get(k);
    innerCutsByStep.delete(k);
    return c;
}

/**
 * Two scrubs' counts, summed per name.
 * @param a one scrub's counts
 * @param b another's
 */
const addCounts = (a: Record<string, number>, b: Record<string, number>): Record<string, number> => {
    const out = { ...a };
    for (const [n, c] of Object.entries(b)) out[n] = (out[n] ?? 0) + c;
    return out;
};

/**
 * The span the event lane draws for one finished call: the program's basename, its duration and what the host measured.
 * A field the host did not send is left out, so an older host draws nothing extra.
 * @param program `argv[0]` as the script wrote it
 * @param r the call's result
 * @param unasked what let it run without asking, for a call no one was asked about
 * @param endedAt when it finished (epoch ms); now, unless a caller has the instant
 * @returns the span
 */
export function shSpanOf(program: string, r: Pick<ShResult, "durationMs" | "peakFootprint" | "memoryBound" | "killed" | "cpuMs">, unasked?: ShUnasked, endedAt: number = Date.now()): ShCallSpan {
    return { program: program.split("/").pop() || program, durationMs: r.durationMs, endedAt,
        ...(r.peakFootprint !== undefined ? { peakFootprint: r.peakFootprint } : {}),
        ...(r.memoryBound !== undefined ? { memoryBound: r.memoryBound } : {}),
        ...(r.cpuMs !== undefined ? { cpuMs: r.cpuMs } : {}),
        ...(r.killed ? { killed: r.killed } : {}),
        ...(unasked ? { unasked } : {}) };
}

/**
 * Take the spans of the calls a step made, forgetting them.
 * @param runId the run
 * @param seq the step's offset seq
 * @returns the spans in the order the calls finished, or undefined when it made none
 */
export function takeShSpans(runId: string, seq: number): ShCallSpan[] | undefined {
    const k = `${runId}:${seq}`;
    const s = spansByStep.get(k);
    spansByStep.delete(k);
    return s?.length ? s : undefined;
}

/** One output the host holds for a run, by its pointer id. */
interface HeldOut { runId: string; ptr: string; size: number; client: HostClient }

const held = new Map<string, HeldOut>();   // state: declared below as "shell.outputs"
/** The calls each run made that RAN (a policy, the built-in default or the person let them start), as the host resolved
 *  them: what `propose_manifest`'s card reads a draft over and its evidence run re-runs. A refused call is never here. */
const ranByRun = new Map<string, RanCall[]>();   // state: declared below as "shell.ran"
/** At most this many calls a run, the latest kept, and this many runs, the oldest dropped. */
export const RAN_PER_RUN = 64, RAN_RUNS_MAX = 32;
const versions = new Map<string, string | null>();   // state: declared below as "shell.versions"
/** Where the scrub cut in a stream's text as the script got it (`scrubbedHead`), for a detached call's outcome (`taskOutcomeOf`). */
const streamCuts = new WeakMap<ShOut, RedactionCut[]>();   // state: plumbing — beside the stream object, gone with it
const watched = new WeakSet<HostClient>();   // state: plumbing — the clients whose closing already forgets what they held

defineState({
    id: "shell.outputs", scope: "run", realm: "worker", audience: "model", lostOn: ["worker-eviction", "browser-restart"],
    describe: "The ml.sh outputs the process host still holds for this run, by pointer: the script reads past each one's head with ml.sh.read. An eviction closes the host's port and the host deletes them; the pointers then hold the head only.",
    read: ({ runId }) => {
        const mine = [...held].filter(([, h]) => h.runId === runId).map(([id, h]) => ({ token: `@tool:${id}`, size: h.size }));
        return mine.length ? mine : undefined;
    },
});
defineState({
    id: "shell.ran", scope: "run", realm: "worker", audience: "human", lostOn: ["worker-eviction", "browser-restart"],
    describe: "The ml.sh calls this run made that ran, as the host resolved them (argv, cwd, program and its fingerprint), and what an undescribed one created, modified or removed among its arguments: what a propose_manifest card reads a draft over, and what its evidence run re-runs under the sandbox and checks.",
    read: ({ runId }) => {
        const mine = runId ? ranByRun.get(runId) : undefined;
        return mine?.length ? mine.map((f) => ({ argv: [...f.argv], cwd: f.cwd.path, program: f.program.path, placement: f.placement })) : undefined;
    },
});

/**
 * The calls a run made that ran, oldest first, as copies.
 * @param runId the run
 * @returns the host's facts of each
 */
export function ranCalls(runId: string): RanCall[] {
    return (ranByRun.get(runId) ?? []).map((f) => structuredClone(f));
}

/**
 * An undescribed call's operands as the host reads them now (`operandArgs`), resolved and discarded: nothing starts.
 * Undefined when the host would not resolve them, so the call is no evidence.
 * @param h the host
 * @param facts the call's facts
 */
async function readOperands(h: ShellHost, session: string, facts: HostFacts): Promise<HostFacts["paths"] | undefined> {
    const pathArgs = operandArgs(facts.argv);
    if (!pathArgs.length) return [];
    try {
        const r = await spawnBound(h, session, { argv: facts.argv, cwd: facts.cwd.path, env: {}, mode: "host", pathArgs });
        void h.client.discard(r.id).catch(() => { /* expired or gone */ });
        return r.paths;
    } catch { return undefined; }
}

/** Note what a call that ran did to its operands, on its entry in {@link ranByRun}. */
function noteOperands(runId: string, id: string, before: HostFacts["paths"], after: HostFacts["paths"] | undefined): void {
    const e = ranByRun.get(runId)?.find((c) => c.id === id);
    if (e && after) e.operandsChanged = operandChanges(before, after);
}

/** Note a call that ran, keeping the latest {@link RAN_PER_RUN} of the run and the latest {@link RAN_RUNS_MAX} runs. */
function noteRan(runId: string, facts: HostFacts): void {
    const list = ranByRun.get(runId) ?? [];
    ranByRun.delete(runId);
    ranByRun.set(runId, [...list, structuredClone(facts)].slice(-RAN_PER_RUN));
    while (ranByRun.size > RAN_RUNS_MAX) ranByRun.delete(ranByRun.keys().next().value!);
}

defineState({
    id: "shell.versions", scope: "browser", realm: "worker", audience: "human", lostOn: ["worker-eviction", "browser-restart"],
    describe: "The version each program reported to the version probe, by the program file's fingerprint (device, inode, size, modification time): a program that changes on disk is probed again.",
    read: () => (versions.size ? Object.fromEntries(versions) : undefined),
});

/** An error answer. */
const refuse = (code: Exclude<Exclude<ShAnswer, { ok: unknown }>["code"], "Detached">, error: string): ShAnswer => ({ error, code });

/** The answer for a throw from the host or the session. */
function failure(e: unknown): ShAnswer {
    if (e instanceof ShRefused) return refuse(e.code === "BadRequest" ? "BadRequest" : "Refused", e.message);
    if (e instanceof ShellUnavailable) return refuse("Refused", e.message);
    if (e instanceof HostError) return refuse(wireCodeOf(e.code), `${e.code}: ${e.message}`);
    return refuse("Failed", (e as Error)?.message || String(e));
}

/**
 * `ml.sh.run(argv, opts)`: resolve, decide, start, wait, and answer the result with each output's head and pointer.
 * @param ctx the step the call is made from
 * @param args the script's arguments, as they crossed
 * @returns the result, or why not
 */
export async function shRun(ctx: ShCallContext, args: readonly unknown[]): Promise<ShAnswer> {
    let req: ShRunRequest;
    try { req = parseShRun(args); } catch (e) { return failure(e); }
    // A call that can detach runs no longer than the person's cap on a detached task (`detachedTaskMaxMin`); a call that names
    // no `timeoutMs` keeps the host's own default. SH_LIMITS.timeoutMs stays the ceiling parseShRun applied.
    if (req.timeoutMs !== undefined && ctx.lease !== false) req = { ...req, timeoutMs: Math.min(req.timeoutMs, await detachedCapMs()) };
    const r = req;
    return new Promise<ShAnswer>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        // Set once the call has detached into a task: its answer then settles the task instead of the script's await.
        let settleTask: ((a: ShAnswer) => void) | undefined;
        // The lease starts when the program does, never while the person is asked: a card waiting is not a call running.
        const started = (h: ShellHost, id: string, keepOnStop: () => void): void => {
            if (ctx.lease === false) return;
            const leaseMs = r.expectMs ?? SH_LEASE_MS, startedMs = Date.now();
            timer = setTimeout(() => {
                const settled = new Promise<TaskOutcome>((done) => { settleTask = (a) => done(taskOutcomeOf(a)); });
                const task = detachTask(ctx.runId, { tool: "ml.sh", startedMs, leaseMs, expectMs: r.expectMs ?? null, ref: { kind: "sh" }, exec: {
                    pageBound: false,   // runs in the host's process
                    cancel: () => h.client.cancel(id).then(
                        (c) => c.signalled ? { confirmed: true, text: "cancelled: the host signalled its process group (SIGTERM, then SIGKILL after 2 s)." }
                            : { confirmed: true, text: "it had already ended." },
                        (e) => e instanceof HostError && e.code === "UnknownId" ? { confirmed: true, text: "it had already ended." }
                            : { confirmed: false, text: `the cancel did not reach the host (${(e as Error)?.message || String(e)}).` }),
                    tail: (n, asked) => h.hello.peek === true ? peekTail(h, id, n, asked === true) : null, tailAbsent: SH_TAIL_ABSENT, settled,
                } });
                keepOnStop();   // a Stop of the turn stops the turn, not a detached task: the model cancels it with `task cancel`
                recordRunLog(ctx.runId, { subsystem: "shell", kind: "detached", reason: r.expectMs !== undefined ? "expected" : "default", ms: leaseMs, detail: { seq: ctx.seq, id: task, program: r.argv[0] ?? "" } });
                resolve({ error: detachedText(task, leaseMs, r), code: "Detached", task });
            }, leaseMs);
        };
        void runCall(ctx, r, started).then((a) => {
            clearTimeout(timer);
            if (settleTask) settleTask(a); else resolve(a);
        });
    });
}

/**
 * A running call's latest output, from the host's `peek`: the last lines of each stream, labelled. Asked only when
 * `hello.peek` is true. A call that has just ended answers a sentence saying so (its result arrives on its own); any
 * other failure is one short sentence. The caller scrubs and caps the text like any text the model reads.
 * @param h the connected host
 * @param id the call's id
 * @param lines how many lines per stream
 * @param asked the model asked for this tail (`task tail`): lines first, up to ASKED_TAIL_CHARS per stream, and the whole
 *  peeked text is stored for a pointer when that cut it. Otherwise the host's default read and exec's 500 characters.
 */
async function peekTail(h: ShellHost, id: string, lines: number, asked: boolean): Promise<string | TailAnswer> {
    try {
        const p = await h.client.peek(id, asked ? peekBytesFor(lines) : PEEK_DEFAULT_BYTES);
        if (!asked) return peekDetail(p, lines).text;
        const d = peekDetail(p, lines, ASKED_TAIL_CHARS);
        if (!d.cut) return { text: d.text };
        // Scrubbed before it is stored: a pointer's value is read back as it was kept.
        const whole = (await forModel(d.whole)).text;
        const value = await storeText(whole, `task tail ${id}`).catch(() => undefined);
        return value ? { text: d.text, value, chars: whole.length } : { text: d.text };
    }
    catch (e) {
        if (e instanceof HostError && e.code === "UnknownId") return "It has just ended; its result arrives on its own.";
        // Scrubbed BEFORE it is cut, so the cut cannot leave the front of a key that the scrub then fails to recognise.
        const why = (await forModel(String((e as Error)?.message || e))).text.slice(0, 120);
        return `The host could not read its output (${why}).`;
    }
}

/** What a detached call's `tail` says while the host cannot read a running call's output. */
export const SH_TAIL_ABSENT = "This host reports a call's output only when it ends.";

/**
 * The text a detached call throws in the script: which of rule 2's two cases it was (the script's own estimate missed,
 * or the default applied), the task's id and how its result arrives, that it runs on after the answer, and the time limit
 * the host still holds it to.
 * @param id the task
 * @param leaseMs how long it ran before it detached
 * @param r the request
 */
export function detachedText(id: string, leaseMs: number, r: Pick<ShRunRequest, "expectMs" | "timeoutMs">): string {
    const s = (ms: number) => `${Math.round(ms / 1000)} s`;
    const why = r.expectMs !== undefined
        ? `you expected ~${s(r.expectMs)} and it is still running: investigate the stall, or`
        : `no expectMs was given, so the ${s(leaseMs)} default applied and it is still running: estimate (expectMs), investigate, or`;
    return `Detached: ml.sh detached as task ${id}; ${why} use the task tool (await, tail, cancel). Its result arrives as a [task ${id} …] message. `
        + `It keeps running after your answer, until it finishes or a cancel; a result that comes after your answer is read at the start of the next turn. The host kills it at ${s(r.timeoutMs ?? SH_HOST_TIMEOUT_MS)} (timeoutMs). ${SIGN_IN_HINT}`;
}

/**
 * A finished call's answer as a task's outcome: a non-zero exit is a result like any other (`done`); a cancelled call is
 * `cancelled`; a call that could not run is `failed`. The text is what the model would have read, each stream's text
 * cut to exec's own output cap with its pointer for the rest.
 * @param a the call's answer
 */
export function taskOutcomeOf(a: ShAnswer): TaskOutcome {
    if ("error" in a) return { status: "failed", text: `${a.code}: ${a.error}`, result: null };
    const res = a.ok as ShResult;
    const cap = OUTPUT_CAP.exec.default;
    const cuts: RedactionCut[] = [];
    let text = "";
    // Each stream's cuts (`scrubbedHead`) follow its text through the clip and the JSON escaping into the outcome's text.
    const stream = (name: string, o: ShOut): void => {
        if (o.size === 0 && !o.error) { text += `${name} empty`; return; }
        const keep = o.text.length > cap ? cap : o.text.length;
        text += `${name} ${o.token ?? "(not kept)"} (${o.size} B)${o.error ? ` ${o.error}` : ""}: `;
        cuts.push(...shiftCuts(cutsInJson(o.text, streamCuts.get(o) ?? [], keep), text.length));
        text += JSON.stringify(keep < o.text.length ? `${o.text.slice(0, keep)}…` : o.text);
    };
    const how = [`exit ${res.code ?? res.signal ?? "?"}`, res.ok ? "ok" : "not ok", ...(res.timedOut ? ["timed out"] : []), ...(res.killed ? [`killed (${res.killed})`] : []), ...(res.error ? [res.error] : [])].join(", ");
    text = `ml.sh ${how}; `;
    stream("stdout", res.stdout);
    text += "; ";
    stream("stderr", res.stderr);
    return { status: res.cancelled ? "cancelled" : "done", text, result: res.stdout.token, code: res.code, ...(cuts.length ? { cuts } : {}) };
}

/**
 * One call, from its facts to its result: what `shRun` answers, or, once the call has detached, what settles its task.
 * @param ctx the step
 * @param req the checked request
 * @param started told once the program has started: where the lease begins; it is handed a function that stops the turn's Stop from cancelling the call (called when the call detaches)
 */
async function runCall(ctx: ShCallContext, req: ShRunRequest, started: (h: ShellHost, id: string, keepOnStop: () => void) => void): Promise<ShAnswer> {
    try {
        return await withShell(async (h) => {
            const cwd = h.configured.roots[0]?.path;
            if (!cwd) return refuse("Refused", "No workspace folder is configured for ml.sh.");
            // The roots as the host resolved them (realpaths), which its path facts are compared against.
            const roots = h.configured.roots.map((r) => r.path);
            // The stored manifests, once storage has been read (a failed read leaves none, so a call one would describe asks).
            await manifestsReady;
            const stored = storedManifests();
            // Read at each call, so a program the person lists (or unlists) counts from the next call on.
            const revealsAllow = await revealsAllowList();
            // No session mounts an uploads folder yet (FILE_ATTACHMENTS.md H16), so no call passes `files` and `/files`
            // stays the browser sandbox's; once one does, `hostMapsFiles(h.hello)` gates it.
            const session = { cwd, roots, stored, tilde: h.hello.tilde === true };
            const place = { roots, stored, platform: h.hello.platform, revealsAllow, hideRules: hideRuleWords(ctx.runId) };
            let plan = planSpawn(req, session);
            if (plan.filesRefusal) return refuse("Refused", plan.filesRefusal);
            // A credential the host injects, only when its hello lists the provider (an older host would ignore it).
            const credential = await credentialFor(plan, h);
            const spawn = () => spawnBound(h, ctx.runId, { ...plan.spawn, owner: ownerOf(ctx), ...(credential ? { credential } : {}) });
            let facts = await spawn();
            let f: ShFacts;
            let verdict: { by: string; policy?: string; waitedMs?: number; askId?: string };
            let done;
            let asked: HostEnvelope | undefined;
            for (let attempt = 0; ; attempt++) {
                let id = facts.id;
                const discard = () => h.client.discard(id).catch(() => { /* expired or gone: nothing to start either way */ });
                try {
                    const version = await versionOf(ctx, h, facts, manifestsFor(stored, roots).list, revealsAllow);
                    // The flavour the facts show may add hardening or a path to resolve that the first plan, made before
                    // any facts, could not know: discard, spawn the flavour's plan, and describe ITS facts, from the same
                    // program file only (PROGRAM_MANIFEST.md, "Flavours": where hardening is inserted).
                    const again = attempt === 0 ? flavourReplan(req, session, plan, factsFlavour(facts, version, place)) : null;
                    if (again) {
                        await discard();
                        const was = facts.program.fingerprint;
                        plan = again;
                        facts = await spawn();
                        id = facts.id;
                        if (!was || facts.program.fingerprint !== was) {
                            await discard();
                            return refuse("Denied", `ml.sh: ${facts.program.path} changed while its flavour was read: not run`);
                        }
                    }
                    f = shFacts(facts, version, place);
                }
                catch (e) { await discard(); throw e; }
                const v = await decide(ctx, f);
                if ("refused" in v) { await discard(); return refuse("Denied", v.refused); }
                verdict = v;
                // Judged again where the process starts: a policy saved while the card waited still holds.
                const again = judgeCall(ctx.runId, "sh", asPolicyFacts(f), f.placement);
                if (again.decision === "deny") { await discard(); return refuse("Denied", `ml.sh: ${denyText(again.by)}`); }
                if (ctx.signal.aborted) { await discard(); return refuse("Denied", "ml.sh: the run was cancelled"); }
                // Listening BEFORE the start: a cancel that lands while the host is starting it still reaches it (finding C).
                const onAbort = () => { void h.client.cancel(id).catch(() => { /* not started yet, or already done */ }); };
                ctx.signal.addEventListener("abort", onAbort);
                // The narrowest envelope the approved claims permit, and only to a sandboxed call on a host that both
                // understands it (K3's `hello.sandbox.landlockAbi`) and can hold it. An unsandboxed call is refused
                // an envelope outright (window-ml-host `src/session.rs`: "this call is not sandboxed, so it cannot
                // hold an envelope"), and `hostTakesEnvelope` already excludes a bwrap without Landlock. The script's
                // word is never an input: `envelopeFor` reads only the facts the person or the policy approved.
                // Absent = today's floor, never a silent widening.
                asked = f.placement === "host-sandbox" && hostTakesEnvelope(h.hello) ? envelopeFor(f) : undefined;
                // An undescribed call's operands, read around it: what a draft that later calls it a reader is checked
                // against, since its evidence run under `write: none` cannot see a write the program swallows.
                const before = f.described ? undefined : await readOperands(h, ctx.runId, facts);
                try {
                    try { await h.client.start(id, asked); }
                    catch (e) {
                        if (!(e instanceof HostError && e.code === "PinChanged")) throw e;
                        // The script changed after its facts were read: it is another program than the one judged. Its fresh
                        // facts no longer match the pin, so the first time it is described afresh and asks. A file the PERSON
                        // approved that changed before it started is refused: what they approved is not what would run.
                        const fresh = await spawn();
                        if (attempt === 0 && verdict.by !== "person") { facts = fresh; continue; }
                        void h.client.discard(fresh.id).catch(() => { /* gone */ });
                        const hashOf = (x: HostFacts) => x.paths.find((p) => p.sha256 !== undefined);
                        const was = hashOf(facts), now = hashOf(fresh);
                        recordRunLog(ctx.runId, { level: "warn", subsystem: "shell", kind: "pin-changed", reason: verdict.by === "person" ? "person" : "policy",
                            detail: { seq: ctx.seq, path: was?.path ?? "", approved: was?.sha256 ?? "unreadable", now: now?.sha256 ?? "unreadable" } });
                        return refuse("Denied", `ml.sh: ${was?.path ?? "the script"} changed between approval and start (sha256 ${was?.sha256 ?? "unreadable"} approved, now ${now?.sha256 ?? "unreadable"}): not run`);
                    }
                    noteRan(ctx.runId, facts);
                    if (ctx.signal.aborted) onAbort();
                    started(h, id, () => ctx.signal.removeEventListener("abort", onAbort));
                    done = await h.client.waitDone(id);
                    if (before) noteOperands(ctx.runId, id, before, await readOperands(h, ctx.runId, facts));
                } finally { ctx.signal.removeEventListener("abort", onAbort); }
                break;
            }
            const stdout = await keep(ctx, h, done.stdout, f);
            const stderr = await keep(ctx, h, done.stderr, f);
            const result: ShResult = { ...shResult(done, f, plan.description, { stdout, stderr }, asked), approvedBy: verdict.by, ...(verdict.waitedMs !== undefined ? { waitedMs: verdict.waitedMs } : {}) };
            recordRunLog(ctx.runId, { ...(result.ok ? {} : { level: "warn" as const }), subsystem: "shell", kind: "run", reason: verdict.by === "person" ? "person" : verdict.by === "builtin" ? "builtin" : "policy",
                ms: done.durationMs, detail: { seq: ctx.seq, program: f.argv[0] ?? "", code: done.code ?? -1, placement: f.placement,
                    ...(result.killed ? { killed: result.killed } : {}), ...(result.peakFootprint !== undefined ? { peakFootprint: result.peakFootprint } : {}),
                    ...(result.memoryBound !== undefined ? { memoryBound: result.memoryBound } : {}),
                    ...(result.cpuMs !== undefined ? { cpuMs: result.cpuMs } : {}), ...envelopeDetail(result) } });
            if (result.protectedChanged?.length) {
                // Its own record, at warn: what someone reading the log after a surprise looks for.
                recordRunLog(ctx.runId, { level: "warn", subsystem: "shell", kind: "protected-changed", reason: f.placement,
                    detail: { seq: ctx.seq, program: f.argv[0] ?? "", count: result.protectedChanged.length, changes: protectedChangesText(result.protectedChanged, !!result.protectedChangedTruncated, MAX_DETAIL_STRING),
                        ...(result.protectedChangedTruncated ? { truncated: true } : {}) } });
            }
            if (verdict.askId) await noteAskOutcome(ctx.runId, ctx.seq, verdict.askId, shOutcome(result));
            const k = `${ctx.runId}:${ctx.seq}`;
            // A call no one was asked about is drawn under its step from this, in the card's words: what ran without
            // asking is never only in the run log.
            const unasked: ShUnasked | undefined = verdict.by === "person" ? undefined
                : { by: verdict.policy !== undefined ? "policy" : "default", ...(verdict.policy !== undefined ? { policy: verdict.policy } : {}),
                    argv: [...f.argv], ...(f.tilde.length ? { tilde: f.tilde } : {}), ...(f.hiddenSecrets.length ? { hiddenSecrets: f.hiddenSecrets } : {}), ...(f.files.length ? { files: f.files } : {}), outcome: shOutcome(result) as unknown as Record<string, unknown> };
            spansByStep.set(k, [...(spansByStep.get(k) ?? []), shSpanOf(f.argv[0] ?? "", result, unasked)]);
            if (spansByStep.size > SPAN_STEPS_MAX) spansByStep.delete(spansByStep.keys().next().value!);
            return { ok: result };
        });
    } catch (e) { return failure(e); }
}

/** The owner the host records for a call (its `status`, its orphan list): the run and the step's seq, never the script's word. */
const ownerOf = (ctx: Pick<ShCallContext, "runId" | "seq">): { run: string; seq: number } => ({ run: ctx.runId, seq: ctx.seq });

/** The facts as a policy's `c`: ShFacts is plain data with `effects`. */
const asPolicyFacts = (f: ShFacts): Record<string, unknown> & { effects: EffectsData } => f as unknown as Record<string, unknown> & { effects: EffectsData };

/** A policy's refusal in words. */
const denyText = (by: unknown): string => `the policy "${(by as { label?: string } | undefined)?.label ?? "?"}" refuses it`;

/**
 * Whether the call may start: a policy's answer, the built-in default's (effects inside the placement's bound), or the
 * person's on a nested ask.
 * @param ctx the step
 * @param f the call's facts
 */
async function decide(ctx: ShCallContext, f: ShFacts): Promise<{ by: string; policy?: string; waitedMs?: number; askId?: string } | { refused: string }> {
    const j = judgeCall(ctx.runId, "sh", asPolicyFacts(f), f.placement);
    if (j.decision === "deny") return { refused: `ml.sh: ${denyText(j.by)}` };
    if (j.decision === "allow") {
        if (j.by === "builtin") return { by: "builtin" };
        const policy = (j.by as { label?: string } | undefined)?.label ?? "?";
        return { by: `policy "${policy}"`, policy };
    }
    // No policy answers, an `ask` policy matched (it beats an allow and the built-in default), or the store is not loaded
    // yet: the person does, on a card inside the running step. The card offers no "remember" (an ask's card never does).
    // A call that asks only because its program reveals other processes says so, and its card offers "Always allow".
    const why = askWhyOf(j) ?? revealsAskWhy(j, ctx.runId, "sh", asPolicyFacts(f), f.placement);
    if (why) recordRunLog(ctx.runId, { subsystem: "policy", kind: why.cause === BROKEN_POLICY_CAUSE ? BROKEN_POLICY_CAUSE : askedByPolicy(why) ? "ask" : why.cause === REVEALS_CAUSE ? "reveals" : "lapsed", reason: why.cause, detail: { tool: "sh", policy: why.policy ?? "" } });
    const o = await raiseAsk(ctx.runId, ctx.seq, { kind: "sh", consumer: "sh", facts: asPolicyFacts(f), placement: f.placement, ...(why ? { why } : {}) });
    if (!o.allowed) return { refused: `ml.sh: ${o.state === "denied" ? "the person declined" : o.note || o.state}${o.state === "denied" && o.note ? ` (${o.note})` : ""}${why ? `. ${why.detail}` : ""}` };
    return { by: "person", waitedMs: o.waitedMs, ...(o.askId ? { askId: o.askId } : {}) };
}

/**
 * The run record's words for the sandbox and the protected names: what was asked (`floor` when nothing was sent), what
 * the host applied (`unknown` when it reported nothing), a mismatch between the two, and how many protected names
 * changed during the call (`unknown` from a host that reported none).
 * @param r the call's result
 */
function envelopeDetail(r: ShResult): Record<string, string | number | boolean> {
    return {
        asked: r.asked ? envelopeText(r.asked) : "floor",
        applied: r.envelope ? envelopeText(r.envelope) : "unknown",
        ...(envelopeMismatch(r.envelope, r.asked) ? { envelopeMismatch: true } : {}),
        protectedChanged: r.protectedChanged ? r.protectedChanged.length : "unknown",
        ...(r.hiddenSecrets ? { hiddenSecrets: r.hiddenSecrets.length + (r.hiddenSecretsMore ?? 0) } : {}),
        ...(r.protectedChangedTruncated ? { protectedChangedTruncated: true } : {}),
    };
}

/** `shellRevealsAllow` from the config, through {@link revealsAllowOf}: never the raw stored value. */
export async function revealsAllowList(): Promise<readonly string[]> {
    return revealsAllowOf((await getConfig()).shellRevealsAllow);
}

/**
 * The version the program reports, for a manifest written against a version range (the coordinator's ruling): an
 * ordinary call of the manifest's own version args, effects empty, judged like any other; free only under the OS
 * sandbox, so on the plain host it is never raised (and the version stays unread). Refused outright for a program
 * inside the workspace roots, which the script could have written. Cached by the program file's fingerprint.
 * @param ctx the step
 * @param h the host
 * @param facts the call's facts
 * @param manifests the manifests the call is described by (default: the shipped ones)
 * @param revealsAllow `shellRevealsAllow`: the probe of a program that shows other processes is judged with the marker
 *  (ruling 31), so it starts only once the program is listed
 * @returns the version, null when it was not read, or null too for a manifest that reads none
 */
export async function versionOf(ctx: Pick<ShCallContext, "runId" | "seq" | "signal">, h: ShellHost, facts: HostFacts, manifests?: readonly ProgramManifest[], revealsAllow: readonly string[] = []): Promise<string | null> {
    const m = manifestFor(facts.argv, undefined, manifests);
    // A flavoured manifest reads its gnu probe, and only when nothing cheaper told the flavour (an in-root program, a
    // file of another name, the macOS system program: flavourOf); any other manifest reads its version range's.
    const spec = m?.flavours ? (flavourOf(m, facts.program, h.hello.platform, undefined, isShipped(m)).probe ? m.flavours.gnu!.probe : null)
        : m?.version && m.version.range !== "*" && m.version.args.length ? m.version : null;
    if (!m || !spec) return null;
    const fp = facts.program.fingerprint;
    const log = (reason: string, version?: string | null) => recordRunLog(ctx.runId, { subsystem: "shell", kind: "version-probe", reason, detail: { program: facts.program.path, ...(version !== undefined ? { version: version ?? "unread" } : {}) } });
    // Refused BEFORE the cache: a hard link inside a root to a probed program shares its fingerprint, and must not
    // borrow its version (red-team finding A).
    if (facts.program.inRoot) { log("program-in-root"); return null; }
    if (facts.placement !== "host-sandbox") { log("not-sandboxed"); return null; }
    if (!fp) { log("no-fingerprint"); return null; }
    if (versions.has(fp)) return versions.get(fp) ?? null;
    // Nothing starts after a cancel, the probe included (finding B).
    if (ctx.signal.aborted) return null;
    const probe = await spawnBound(h, ctx.runId, { argv: [facts.program.path, ...spec.args], cwd: facts.cwd.path, mode: "host", timeoutMs: PROBE_TIMEOUT_MS, owner: ownerOf(ctx) });
    const drop = () => h.client.discard(probe.id).catch(() => { /* gone */ });
    // The same file the call resolved, under the same enforcer: otherwise its answer is not this program's.
    if (probe.program.fingerprint !== fp || probe.placement !== "host-sandbox") { await drop(); log("changed"); return null; }
    // Judged with no effects, and that same judged object derives its envelope below (ruled 2026-10-19: the approved
    // claims are the judge's facts, so `git --version` gets write none like any other probe).
    // A revealing program's probe carries the marker, by its manifest or by its name (`revealingName`), as its call does.
    const reveals = m.reveals || revealingName(m, facts.program.path) ? { what: "processes" as const, program: m.program, allowed: revealsListed(revealsAllow, m.program) } : null;
    const judged: ShFacts = { ...shFacts(probe), effects: [], reveals };
    const j = judgeCall(ctx.runId, "sh", asPolicyFacts(judged), "host-sandbox");
    // Only an allow starts it: a store not loaded yet, an `ask` policy or no answer would need a card, which a probe never raises.
    if (j.decision !== "allow") { await drop(); log(j.decision === "deny" ? "denied" : "would-ask"); return null; }
    if (ctx.signal.aborted) { await drop(); return null; }
    let version: string | null = null;
    try {
        // The probe's envelope derives from what was judged, as every start's does: a probe never runs under the floor
        // while its claims permit narrower (K3 audit, red team #827).
        await h.client.start(probe.id, hostTakesEnvelope(h.hello) ? envelopeFor(judged) : undefined);
        const done = await h.client.waitDone(probe.id);
        for (const s of [done.stdout, done.stderr]) {
            if ("error" in s) continue;
            if (s === done.stdout && done.code === 0 && s.size) {
                const r = await h.client.read(s.ptr, 0, PROBE_BYTES);
                const bytes = bytesOf(r.data);
                if (!binaryKind(bytes)) version = new RegExp(spec.pattern, "m").exec(new TextDecoder().decode(bytes))?.[1] ?? null;
            }
            await h.client.release(s.ptr).catch(() => { /* gone with the session */ });
        }
    } catch { version = null; }
    versions.set(fp, version);
    log("ran", version);
    return version;
}

/**
 * One stream as the script gets it: its head read now, and a pointer noted in the run's store. A stream longer than its
 * head stays held by the host for `ml.sh.read`; a short one is released at once.
 * @param ctx the step
 * @param h the host
 * @param s the stream
 * @param f the call's facts, for the pointer's `in`
 */
async function keep(ctx: ShCallContext, h: ShellHost, s: HostStream, f: ShFacts): Promise<ShOut> {
    if ("error" in s) return shOut(s, null, new Uint8Array());
    const head = s.size ? bytesOf((await h.client.read(s.ptr, 0, Math.min(SH_HEAD_BYTES, READ_CHUNK))).data) : new Uint8Array();
    // Its own seed, so it never collides with the loop's per-step ids.
    const id = toolToken(`${ctx.runId}:sh:${crypto.randomUUID()}`, ctx.seq);
    const out = await scrubbedHead(shOut(s, `@tool:${id}`, head), head, s.size, (c) => noteInnerCuts(ctx, c));
    ctx.tokens.note({ id, tool: "ml.sh", kind: "text", out: out.text, in: JSON.stringify(f.argv), t: Date.now(), step: ctx.local.step, seq: ctx.local.seq });
    if (head.length >= s.size) { await h.client.release(s.ptr).catch(() => { /* gone */ }); return out; }
    held.set(id, { runId: ctx.runId, ptr: s.ptr, size: s.size, client: h.client });
    holdOutput(1);
    if (!watched.has(h.client)) { watched.add(h.client); h.client.onClosed(() => forgetClient(h.client)); }
    const mine = [...held].filter(([, x]) => x.runId === ctx.runId);
    for (const [old] of mine.slice(0, Math.max(0, mine.length - SH_HELD_PER_RUN))) releaseOne(old);
    return out;
}

/**
 * A stream's head as it crosses into the script: the config's and the registered secrets taken out (`forModel`), and,
 * when the head is cut, any tail that begins a registered value or a GitHub token's body held back, so the script never
 * holds a secret or the front of one. The run's token store keeps this text, never the raw head. A binary head is a
 * note, with nothing to take.
 * @param out the stream as `shOut` shaped it
 * @param head the head's bytes
 * @param size the stream's whole size
 * @param counted told how many values the scrub took out, per name
 * @returns the stream with its text scrubbed
 */
async function scrubbedHead(out: ShOut, head: Uint8Array, size: number, counted: (c: Record<string, number>) => void): Promise<ShOut> {
    if (out.error !== undefined || !head.length || binaryKind(head)) return out;
    const whole = head.length >= size;
    // A cut head stops before a character the cut split (utf8CutTail), and holds back a tail that begins a registered
    // form or a GitHub token. Its note names the RAW offset where its text ends, so a read from there skips nothing.
    const body = whole ? head : head.subarray(0, head.length - utf8CutTail(head));
    const raw = new TextDecoder("utf-8", { fatal: false }).decode(body);
    const s = await forModel(raw);
    counted(s.counts);
    let text = s.text;
    let kept = text.length;
    if (!whole) {
        kept = text.length - Math.max(heldTail(text, registrySubsNow()), tokenTail(text));
        // The held characters are WITHHELD from the head's text either way: shown, they would let a form's front through.
        // They are the raw text's own end exactly when no replacement ends after `kept` (the registry's from its cuts,
        // the token's and the config's by their markers). Then their UTF-8 bytes are the raw bytes they stand for, and N
        // is where those bytes start, so a read from N gives them back. Otherwise (a form that starts with a marker's
        // last characters) there is no raw offset for them: N is the body's end, and what they stand for is lost to a
        // read from N, never shown and never doubled.
        const held = text.slice(kept);
        const ends = [...s.cuts.map(([at, name]) => at + `[REDACTED:${name}]`.length), ...scrubMarkerEnds(text)];
        const rawTail = !ends.some((e) => e > kept);
        const n = body.length - (rawTail ? new TextEncoder().encode(held).length : 0);
        text = `${text.slice(0, kept)}… [first ${n} of ${size} bytes]`;
    }
    const scrubbed = { ...out, text };
    // Kept beside the stream, never on it: the script gets the text and its markers, and only the worker follows them.
    const cuts = s.cuts.filter(([at, name]) => at + `[REDACTED:${name}]`.length <= kept);
    if (cuts.length) streamCuts.set(scrubbed, cuts);
    return scrubbed;
}

/**
 * A byte string as one character per byte, so a byte range maps to a character range exactly.
 * @param b the bytes
 * @returns the latin-1 string
 */
function latin1(b: Uint8Array): string {
    let s = "";
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return s;
}

/**
 * The registry's substitutions as latin-1 strings of their UTF-8 bytes, for scrubbing bytes through {@link latin1}.
 * @param subs the substitutions
 * @returns the same, byte for byte
 */
function bytewise(subs: readonly RegistrySub[]): RegistrySub[] {
    const enc = new TextEncoder();
    return subs.map((x) => ({ ...x, find: latin1(enc.encode(x.find)), put: latin1(enc.encode(x.put)) }));
}

/** Release one held output (the host deletes it). */
function releaseOne(id: string): void {
    const x = held.get(id);
    if (!x) return;
    held.delete(id);
    holdOutput(-1);
    if (!x.client.isClosed) void x.client.release(x.ptr).catch(() => { /* gone */ });
}

/** The host went: everything it held is gone with it. */
function forgetClient(c: HostClient): void {
    for (const [id, x] of [...held]) if (x.client === c) { held.delete(id); holdOutput(-1); }
}

/**
 * Release what the host holds for a run: its session is gone (sw-runs.ts `releaseSessionTokens`).
 * @param runId the run
 */
export function releaseShOutputs(runId: string): void {
    for (const [id, x] of [...held]) if (x.runId === runId) releaseOne(id);
}

/** The most one `ml.sh.read` returns: the host's read chunk. */
export const SH_READ_MAX = READ_CHUNK;

/**
 * `ml.sh.read(pointer, { offset, length })`: a range of an output the host holds for THIS run. Text comes back as text;
 * binary as `{ $bytes }`, never decoded for the model.
 * @param ctx the step
 * @param args the pointer (`@tool:<id>` or the id) and the range
 */
export async function shRead(ctx: ShCallContext, args: readonly unknown[]): Promise<ShAnswer> {
    const [ref, range] = args;
    if (typeof ref !== "string") return refuse("BadRequest", "ml.sh.read takes an output's pointer (@tool:<id>) and { offset, length }");
    const id = ref.replace(/^@tool:/, "");
    const o = range && typeof range === "object" ? range as { offset?: unknown; length?: unknown } : {};
    const offset = o.offset === undefined ? 0 : o.offset, length = o.length === undefined ? SH_HEAD_BYTES : o.length;
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || typeof length !== "number" || !Number.isSafeInteger(length) || length < 0)
        return refuse("BadRequest", "ml.sh.read's offset and length are whole numbers of bytes, 0 or more");
    const x = held.get(id);
    // Another run's output reads as one that does not exist: a script learns nothing about what other runs hold.
    if (!x || x.runId !== ctx.runId) return refuse("Refused", `${ref} is not an ml.sh output the process host still holds for this run (a short output is all in its head; a released or evicted one is gone): read its head with ml.dereference`);
    try {
        const h = await shellHost();
        if (h.client !== x.client) { forgetClient(x.client); return refuse("Refused", `${ref}: the process host restarted, and the output went with it`); }
        await registryReady();
        const subs = registrySubsNow();
        // Widened by the longest registered form or GitHub token on each side, so a value the range cuts is still seen
        // whole and replaced where it overlaps (SECRET_HANDLES.md, "A cut never lets a prefix through"); the range
        // shrinks to keep the widened read inside the host's cap.
        const m = margin(subs), want = Math.min(length, SH_READ_MAX - 2 * m);
        const lo = Math.max(0, offset - m);
        const r = await h.client.read(x.ptr, lo, want + (offset - lo) + m);
        const win = bytesOf(r.data);
        const bytes = win.subarray(offset - lo, Math.min(win.length, offset - lo + want));
        const eof = r.eof && offset - lo + want >= win.length;
        const base = { offset, length: bytes.length, size: r.size, eof };
        if (binaryKind(bytes)) {
            const sc = scrubRange(latin1(win), offset - lo, offset - lo + bytes.length, bytewise(subs));
            noteInnerCuts(ctx, sc.counts);
            const n = Object.values(sc.counts).reduce((a, b) => a + b, 0) + sc.tokens;
            const out = Uint8Array.from(sc.text, (c) => c.charCodeAt(0));
            return { ok: { ...base, bytes: { $bytes: base64Of(out) }, ...(n ? { scrubbed: n } : {}) } };
        }
        const dec = (b: Uint8Array): string => new TextDecoder("utf-8", { fatal: false }).decode(b);
        // Both ends are taken to a character boundary of the ONE decoded window (the start back, the end forward): a
        // range that starts inside a multi-byte character would otherwise count its continuation bytes as replacement
        // characters and end that many characters past the range, in the margin, where a form cut by the window's edge
        // is never matched.
        const cont = (i: number): boolean => i < win.length && (win[i] & 0xc0) === 0x80;
        let a = offset - lo, b = a + bytes.length;
        while (a > 0 && cont(a)) a--;
        while (cont(b)) b++;
        const from = dec(win.subarray(0, a)).length, to = dec(win.subarray(0, b)).length;
        const sc = scrubRange(dec(win), from, to, subs);
        const n = Object.values(sc.counts).reduce((a, b) => a + b, 0) + sc.tokens;
        const m2 = await forModel(sc.text);
        noteInnerCuts(ctx, addCounts(sc.counts, m2.counts));
        return { ok: { ...base, text: m2.text, ...(n ? { scrubbed: n } : {}) } };
    } catch (e) { return failure(e); }
}

/** The sentence for a put from a run started on another device: the file would land on this machine, where the person is not. */
export const PUT_REMOTE = "ml.sh.put: this run was started from another device, and the file would land on this machine, where the person is not; nothing was written";

/**
 * `ml.sh.put(file, path)`: write an attached file's ORIGINAL bytes to the host's disk (FILE_ATTACHMENTS.md ruling 3, as
 * amended 2026-11-08). The handle resolves on THIS run's shelf only; the host resolves the target (`put`, which writes
 * nothing), the call is judged as an in-root write ({@link putFacts}), and an existing file always asks the person,
 * whatever a policy allows. Then the bytes go in chunks of the host's read cap and `commit` renames them into place,
 * replacing only what the person approved replacing. Never detaches.
 * @param ctx the step
 * @param args the script's arguments: the `@file:` handle and the path
 * @returns `{ path, root, size, sha256, replaced }`, `path` relative to its root, or why not
 */
export async function shPut(ctx: ShCallContext, args: readonly unknown[]): Promise<ShAnswer> {
    let req: { ref: string; path: string };
    try { req = parseShPut(args); } catch (e) { return failure(e); }
    // Another run's handle reads as one that does not exist: the refusal names nothing of that run's file.
    const file = ctx.tokens.files.resolve(req.ref).file;
    if (!file) return refuse("Refused", `ml.sh.put: ValueMissing: ${req.ref} is not a file this run holds`);
    const origin = ctx.origin?.();
    if (!origin) return refuse("Refused", "ml.sh.put: where this run was started cannot be told, so the file is not written");
    if (origin.remote) return refuse("Refused", PUT_REMOTE);
    try {
        return await withShell(async (h) => {
            const cap = h.hello.put;
            if (!cap || typeof cap.max !== "number") return refuse("Refused", "ml.sh.put: the process host cannot take a file (it is older than put, or reached over the hub); nothing was sent");
            if (file.bytes > cap.max) return refuse("TooLarge", putTooLargeText(file.bytes, cap.max));
            const cwd = h.configured.roots[0]?.path;
            if (!cwd) return refuse("Refused", "No workspace folder is configured for ml.sh.");
            let bytes: Uint8Array;
            try { bytes = await readStoredBytes(file.data, ctx.runId); }
            catch { return refuse("Refused", `ml.sh.put: ValueMissing: ${req.ref} is no longer held for this run`); }
            if (bytes.length > cap.max) return refuse("TooLarge", putTooLargeText(bytes.length, cap.max));
            let facts: HostPutFacts;
            try { facts = await h.client.put({ path: req.path, cwd, size: bytes.length }); }
            catch (e) { return e instanceof HostError ? refuse(e.code === "TooLarge" ? "TooLarge" : "Refused", putRefusalText(e.code, e.message, req.path)) : failure(e); }
            const discard = () => h.client.discard(facts.id).catch(() => { /* expired or gone */ });
            const f = putFacts(facts, { name: file.name, type: file.type, bytes: bytes.length, sha256: file.sha256 });
            const v = await decidePut(ctx, f);
            if ("refused" in v) { await discard(); return refuse("Denied", v.refused); }
            const startedMs = Date.now();
            try {
                for (let at = 0; at < bytes.length; at += READ_CHUNK) {
                    if (ctx.signal.aborted) { await discard(); return refuse("Denied", "ml.sh.put: the run was cancelled; nothing was written"); }
                    await h.client.write(facts.id, at, { $bytes: base64Of(bytes.subarray(at, at + READ_CHUNK)) });
                }
                if (ctx.signal.aborted) { await discard(); return refuse("Denied", "ml.sh.put: the run was cancelled; nothing was written"); }
            } catch (e) { await discard(); return failure(e); }
            let done;
            // A commit consumes the put whatever its outcome: nothing to discard after it.
            try { done = await h.client.commit(facts.id, facts.exists && v.by === "person"); }
            catch (e) { return e instanceof HostError ? refuse("Refused", putRefusalText(e.code, e.message, facts.rel)) : failure(e); }
            const replaced = facts.exists;
            recordRunLog(ctx.runId, { subsystem: "shell", kind: "put", reason: v.by === "person" ? "person" : v.by === "builtin" ? "builtin" : "policy",
                ms: Date.now() - startedMs, detail: { seq: ctx.seq, path: done.rel, size: done.size, ...(replaced ? { replaced: true } : {}) } });
            if (v.askId) await noteAskOutcome(ctx.runId, ctx.seq, v.askId, { put: { path: done.rel, size: done.size, sha256: done.sha256 } });
            if (v.by !== "person") {
                const k = `${ctx.runId}:${ctx.seq}`;
                const unasked: ShUnasked = { by: v.policy !== undefined ? "policy" : "default", ...(v.policy !== undefined ? { policy: v.policy } : {}),
                    argv: ["ml.sh.put", req.ref, done.rel], outcome: { put: { path: done.rel, size: done.size, sha256: done.sha256 } } };
                spansByStep.set(k, [...(spansByStep.get(k) ?? []), shSpanOf("ml.sh.put", { durationMs: Date.now() - startedMs }, unasked)]);
                if (spansByStep.size > SPAN_STEPS_MAX) spansByStep.delete(spansByStep.keys().next().value!);
            }
            return { ok: { path: done.rel, root: facts.root, size: done.size, sha256: done.sha256, replaced } };
        });
    } catch (e) { return failure(e); }
}

/**
 * Whether a put may write: a deny always holds; a NEW file is judged like any in-root write (a policy, or the built-in
 * default over {@link putFacts}' effects); an EXISTING file always asks the person, and no policy's allow answers it.
 * @param ctx the step
 * @param f the put's facts
 */
async function decidePut(ctx: ShCallContext, f: PutFacts): Promise<{ by: string; policy?: string; askId?: string } | { refused: string }> {
    const c = f as unknown as Record<string, unknown> & { effects: EffectsData };
    const j = judgeCall(ctx.runId, "sh", c, f.placement);
    if (j.decision === "deny") return { refused: `ml.sh.put: ${denyText(j.by)}; nothing was written` };
    if (j.decision === "allow" && !f.put.exists) {
        if (j.by === "builtin") return { by: "builtin" };
        const policy = (j.by as { label?: string } | undefined)?.label ?? "?";
        return { by: `policy "${policy}"`, policy };
    }
    const why = askWhyOf(j);
    const o = await raiseAsk(ctx.runId, ctx.seq, { kind: "put", consumer: "sh", facts: c, placement: f.placement, ...(why ? { why } : {}) });
    if (!o.allowed) return { refused: `ml.sh.put: ${o.state === "denied" ? "the person declined" : o.note || o.state}${o.state === "denied" && o.note ? ` (${o.note})` : ""}; nothing was written` };
    // Judged again: a deny saved while the card waited still holds.
    const again = judgeCall(ctx.runId, "sh", c, f.placement);
    if (again.decision === "deny") return { refused: `ml.sh.put: ${denyText(again.by)}; nothing was written` };
    return { by: "person", ...(o.askId ? { askId: o.askId } : {}) };
}
