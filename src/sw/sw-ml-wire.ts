// sw-ml-wire.ts — `ml` over the wire: the clients the worker vouches for, and the ML_CALL handler that answers them.

// docs/spec/ML_WIRE.md. Code that cannot hold `window.ml` (a Pyodide cell, later CPython at the process host) calls it
// as a message. The worker OPENS a client when it starts that code, binding a fresh handle to the sender kind that will
// carry its calls, the run it is for and its realm; a call is answered only when both the handle and the browser-set
// sender match. The run id in the message is checked against the handle's, never read as authority: a hostile page
// knows every run id. `ML_CALL` is not in HANDLE_MAP, so no page can start one, and a tab's sender never matches.
//
// The members are the worker survey's own (`workerReadonlyMl` through `mlFacade` with realm "worker"), cut to
// ML_READONLY_METHODS: what reads the page is absent there, so it is absent here, and a member added to the list later
// arrives here without a second list to update.

import type { MlWireAnswer, MlWireRequest } from "../contract";
import { ML_READONLY_METHODS, mlFacade } from "../readonly-exec/policy";
import { workerReadonlyMl, derefWhole, FORMS_UNREADABLE, type RunDeref } from "./worker-readonly-ml";
import { sessionFakeForms } from "./sw-fake-key";
import { fakeValue, FakedKeysClash, type FakedForm } from "../secret-fake";
import { pipeStages } from "../pointers/token-pipe";
import { FILE_PREFIX } from "../pointers/token-prefixes";
import type { PipeLimits } from "../pointers/text-pipe";
import { MAX_STRING, PIPE_CHARS_PER_STEP, STEP_BUDGET } from "../readonly-exec/limits";
import { derefByRun, isWorkerRun, runControllers, sessionTokens, turnByRun } from "./sw-runs";
import { shPut, shRead, shRun, type ShAnswer, type ShCallContext } from "./sw-shell-call";
import { forPage } from "./sw-scrub";
import { tableMemberFor } from "./sw-ml-table";
import { isOffscreenSender } from "./sw-offscreen";
import { serveWireCall, wirePointer, WireError, wireClient, deliverIfOpen, fakeKeyOf, type WireMember, type WireClient, type WireFrom, type WireArgsMeter } from "./ml-wire-serve";

/** The largest value a call answers in full, as JSON characters; past it, a pointer read answers its pointer instead.
 *  One megabyte: chrome serialises each message as JSON, and a cell awaiting more than this wants a pipe, not the bytes. */
export const WIRE_VALUE_CAP = 1 << 20;

/**
 * Whether the browser-set sender is the one the client was opened for. Every fact must match, and an absent one does not.
 * @param from the client's sender kind
 * @param sender the message's sender
 * @returns true when it is
 */
function senderIs(from: WireFrom, sender: chrome.runtime.MessageSender): boolean {
    return from.kind === "offscreen" && isOffscreenSender(sender);
}

/**
 * The members a client's realm has. `full` adds `sh.run`/`sh.read`/`sh.put` for a client a running step of its run opened; the
 * other gated members (a live fetch, `chat`, `click`) come with the consent path, each with its own gate.
 * @param client the client
 * @param forms its forms with their fakes, for the members that answer what the worker holds (null: they answer nothing)
 * @returns its members, by name
 */
function membersFor(client: WireClient, forms: readonly FakedForm[] | null): Record<string, WireMember> {
    const deref = client.run ? derefByRun.get(client.run) : undefined;
    // `ml.settings`: only for a client bound to a run the worker built. The run is the handle's, which the worker opened.
    const host = workerReadonlyMl(client.tabUrl(), deref, client.run ?? "", forms, !!client.run && isWorkerRun(client.run));
    const facade = mlFacade(host, undefined, undefined, undefined, "worker") ?? {};
    const out: Record<string, WireMember> = Object.create(null);
    for (const name of ML_READONLY_METHODS) {
        const fn = facade[name];
        if (typeof fn !== "function") continue;
        out[name] = { run: name === "dereference" && deref ? dereferenceOverWire(deref, client.run!, meterOf(client), forms) : fn as (...a: unknown[]) => unknown };
    }
    // ml.sh: an approved (full) client of a run, opened by one of its steps, and only while that run runs. Bound to the run
    // and step the HANDLE records, never to anything in the request; each call is judged or asked inside that step
    // (sw-shell-call.ts). A read-only client never has it.
    // ml.table: a run the worker built reads at call time; a page's cell reads what its page hoisted (sw-ml-table.ts).
    const table = tableMemberFor(client);
    if (table) out.table = table;
    const sh = shContextFor(client);
    if (sh) {
        out["sh.run"] = { run: (...a: unknown[]) => shMember(shRun, sh, a) };
        out["sh.read"] = { run: (...a: unknown[]) => shMember(shRead, sh, a) };
        out["sh.put"] = { run: (...a: unknown[]) => shMember(shPut, sh, a) };
    }
    return out;
}

/**
 * The context an `ml.sh` call from this client runs in, or undefined when the client may not have `ml.sh`.
 * @param client the client
 */
function shContextFor(client: WireClient): ShCallContext | undefined {
    if (client.realm !== "full" || !client.run || !client.step) return undefined;
    const ctl = runControllers.get(client.run);
    if (!ctl) return undefined;
    const run = client.run;
    return { runId: run, seq: client.step.seq, local: { ...client.step.local }, signal: ctl.signal, tokens: sessionTokens(run), origin: () => turnByRun.get(run)?.()?.origin };
}

/**
 * One `ml.sh` call as a wire member: its value, or a WireError with the call's own code.
 * @param fn `shRun`, `shRead` or `shPut`
 * @param ctx the call's context
 * @param args the copied arguments
 */
async function shMember(fn: (c: ShCallContext, a: readonly unknown[]) => Promise<ShAnswer>, ctx: ShCallContext, args: unknown[]): Promise<unknown> {
    const r = await fn(ctx, args);
    if ("error" in r) throw new WireError(r.code, r.error, "task" in r ? r.task : undefined);
    return r.ok;
}

/**
 * The pipe limits that charge a client's budget: what each stage reads and makes, at the dialect's rate, and what its
 * searches can cost (regex-cost.ts). A search or a stage's input past what is left throws `OverBudget` before it runs;
 * a stage's output is charged once made, and held to MAX_STRING, checked before building for the stages that grow
 * by more than a constant factor (`sed`, pretty-printed JSON), as the dialect's pipe is. One cell's calls draw on one
 * budget; without it each is bounded alone and a loop of them is not.
 * @param client the client
 * @returns the limits
 */
function meterOf(client: WireClient): PipeLimits {
    const spend = (n: number): void => {
        if ((client.budget.left -= n) < 0) throw new WireError("OverBudget", `this code's ml calls are over their ${STEP_BUDGET.toLocaleString("en-US")} steps together; read less per call, or read once and work on the value in the cell`);
    };
    return {
        charge: (chars) => spend(Math.ceil(chars / PIPE_CHARS_PER_STEP)), steps: spend, maxChars: MAX_STRING,
        tooLarge: (msg) => { throw new WireError("OverBudget", `${msg}, too much for one call to build`); },
    };
}

/**
 * The client's budget as a call's arguments are charged against it: the same meter and rate as the pipe's, so there is
 * one budget and one price.
 * @param client the client
 * @returns what {@link serveWireCall} charges the arguments' size to
 */
function argsMeterOf(client: WireClient): WireArgsMeter {
    const limits = meterOf(client);
    return { room: () => Math.max(0, client.budget.left) * PIPE_CHARS_PER_STEP, charge: (chars) => limits.charge!(chars) };
}

/**
 * `dereference` for the wire, read from the run's resolver rather than through the page's DerefText: its `DerefRead` is
 * already plain data. Answers `{ text, meta?, warning? }`, or the pointer when that is larger than {@link WIRE_VALUE_CAP}.
 * A text whose whole body is stored is read whole (`derefWhole`), so a pipe runs at the store and only its result crosses.
 * @param deref the run's pointer resolver
 * @param run the client's run, which must hold a stored value to read it
 * @param limits the client's budget, which the pipe charges
 * @returns the member's function
 */
function dereferenceOverWire(deref: RunDeref, run: string, limits: PipeLimits, forms: readonly FakedForm[] | null): (...a: unknown[]) => unknown {
    return async (ref: unknown, opts?: unknown) => {
        const o = opts && typeof opts === "object" ? opts as { pipe?: unknown } : {};
        const pipe = o.pipe ?? null;
        if (pipe !== null && typeof pipe !== "string" && !(Array.isArray(pipe) && pipe.every((x) => typeof x === "string")))
            throw new WireError("BadRequest", "dereference's pipe is a string or an array of strings");
        const read = await derefWhole(run, deref, String(ref ?? ""), pipeStages(pipe as string | string[] | null), limits, forms);
        const value = { text: read.value, ...(read.meta ? { meta: read.meta } : {}), ...(read.warning ? { warning: read.warning } : {}) };
        const size = JSON.stringify(value).length;
        if (size <= WIRE_VALUE_CAP) return value;
        const id = read.meta?.id;
        if (!id) throw new WireError("TooLarge", `the value is ${size} characters, past the wire's ${WIRE_VALUE_CAP}; read part of it with a pipe`);
        return wirePointer({ token: `${read.meta?.file ? FILE_PREFIX : "@tool:"}${id}`, label: read.meta?.file?.name ?? read.meta?.label ?? read.meta?.tool ?? id, size });
    };
}

/** Scrub an error's text: every client's output reaches a page or the model (sw-scrub.ts). */
const scrub = async (text: string): Promise<string> => (await forPage({ error: text })).error;

/**
 * Deliver the final answer to a call that answered `ask` first, if its client is still open.
 * @param handle the client
 * @param answer the answer
 */
function deliverLater(handle: string, answer: MlWireAnswer): void {
    deliverIfOpen(handle, answer, (m) => { void chrome.runtime.sendMessage(m).catch(() => { /* the document went: nothing waits */ }); });
}

/**
 * ML_CALL: answer one wire request, from a client the worker opened and a sender that matches it.
 * @param message the request
 * @param sender the browser-set sender
 * @param sendResponse where the first answer goes
 * @returns true: the answer is asynchronous
 */
export function onMlCall(message: Partial<MlWireRequest>, sender: chrome.runtime.MessageSender, sendResponse: (a: MlWireAnswer) => void): boolean {
    const seq = typeof message?.seq === "number" ? message.seq : 0;
    const handle = typeof message?.client === "string" ? message.client : "";
    const client = wireClient(handle);
    // An unknown handle and a wrong sender read the same, so neither tells a caller which handles exist.
    if (!client || !senderIs(client.from, sender)) {
        sendResponse({ seq, error: { code: "Refused", message: "this sender cannot call ml over the wire" } });
        return true;
    }
    // WHAT CODE IS SERVED IS FAKED (ruling 133): the members that answer what the worker holds, and every answer as it
    // leaves, with the fakes of the client's run's session, or of the client itself when it has no run (a cell a page
    // started), whose key no session hash can equal. Forms that cannot be read fail every answer.
    sessionFakeForms(fakeKeyOf(client, handle)).catch(() => null)
        .then((forms) => serveWireCall(message, { run: client.run, members: membersFor(client, forms), argsMeter: argsMeterOf(client), later: (a) => deliverLater(handle, a), isOpen: () => wireClient(handle) !== undefined, scrub, fake: wireFake(forms), onCall: (n) => client.calls.set(n, (client.calls.get(n) ?? 0) + 1) }))
        .then(sendResponse, async (e) => sendResponse({ seq, error: { code: "Failed", message: await scrub(String((e as Error)?.message || e)) } }));
    return true;
}

/**
 * The wire's catch-all mask (ruling 133, "Where the mask sits", 5): every string of an answer in wire form, values and
 * keys, faked; or, with no forms, a refusal of every answer.
 * @param forms the client's forms with their fakes, or null when they could not be read
 * @returns the mask `serveWireCall` applies
 */
export function wireFake(forms: readonly FakedForm[] | null): (v: unknown) => unknown {
    return (v) => {
        if (!forms) throw new WireError("Failed", FORMS_UNREADABLE);
        try { return fakeValue(v, forms, true); }
        catch (e) { throw e instanceof FakedKeysClash ? new WireError("Failed", e.message) : e; }
    };
}
