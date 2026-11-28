// policy-realm.ts — evaluating a policy: a function over one call's resolved facts, run in the dialect's `policy` realm.
//
// docs/spec/POLICIES.md, "The policy realm". A policy runs on every gated call, in the approval path, so it must be pure,
// must halt and must be unable to do anything but answer: it is a script of the read-only dialect, with no `ml`, no
// DOM and no clock, whose only root is `c`. `c` refuses a field it does not have, and `==`/`!=` are refused, so the two
// quiet mistakes that turn a rule into a grant (a typo'd field, a coercing compare) are a BROKEN policy instead. Anything
// that goes wrong is no opinion: a broken policy fails closed, and the caller stores the reason against it.

import { NotInDialect, Denied, ResourceStop } from "./limits";
import { tokenize } from "./tokenizer";
import { Parser, Node } from "./parser";
import { Evaluator, runSync } from "./evaluator";
import { checkPolicyTree, PolicyLanguageError, tokenRefusal } from "./policy-language";
import { effectSet, EffectsData } from "../effects";

/** What a policy says about a call when it holds: run it, refuse it, or put it to the person (`ask`, which never runs or
 *  refuses a call itself). */
export type PolicyEffect = "allow" | "deny" | "ask";

/** One evaluation: the decision, or `undefined` for no opinion, why the policy is broken when it is, and, for an ALLOW
 *  that held over a fact that is `null` (unknown) and so did not fire, which fact. `exhausted` is set when the evaluation
 *  stopped on the step budget it was given (always with `broken`), so a caller sharing one budget can tell a spent meter
 *  from any other break. */
export type PolicyResult = { decision: PolicyEffect | undefined; broken?: string; unknown?: string; exhausted?: true };

/** The step budget of one policy evaluation. Policies run on every gated call, often several per call, so this is a
 *  fraction of a survey's: a predicate over an argv or an effect set uses a few hundred. */
export const POLICY_STEPS = 50_000;

/** How many parsed policies are kept, by source. A policy is parsed once and evaluated on every call. */
const PARSE_CACHE_SIZE = 256;

// state: cache — parses by source text; losing it costs a re-parse.
const parsed = new Map<string, { ast: Node } | { error: string }>();

/** Parse a policy once, caching the tree (or the parse error) by its source. */
function parse(source: string, language = true): Node {
    const key = language ? source : `\0${source}`;   // the same text parses once under each reading
    let hit = parsed.get(key);
    if (hit) { parsed.delete(key); parsed.set(key, hit); }   // most recently used last
    else {
        try {
            const toks = tokenize(source);
            let ast: Node;
            try { ast = new Parser(toks).parseProgram(); }
            catch (e) { const line = tokenRefusal(toks, false); if (line) throw new PolicyParseError(line); throw e; }
            // `async` is skipped by the parser, so no node shows it: its token is looked for here.
            const asyncLine = tokenRefusal(toks, true);
            if (asyncLine) throw new PolicyParseError(asyncLine);
            // Refused when PARSED, not only when reached: a `==` on a branch most calls skip would otherwise leave the
            // policy looking sound until the one call that takes it. (The evaluator refuses it too, keyed on the realm.)
            const loose = findNode(ast, (n) => n.type === "Binary" && (n.op === "==" || n.op === "!="));
            // `while` and `do…while` are exec-realm only (docs/dev/policies.md): a policy is a function of the call, and its
            // loops are `for…of` over what the call holds. Refused when parsed, whatever the test or the body.
            const loop = findNode(ast, (n) => n.type === "While" || n.type === "DoWhile");
            hit = loose ? { error: `not allowed in a policy: ${loose.op} coerces; compare with ${loose.op}=` }
                : loop ? { error: LOOP_REFUSAL } : { ast };
            // The policy LANGUAGE (docs/spec/POLICIES.md, ruling 109): a whitelist walk over the tree, which names the node
            // kinds it admits and refuses every other. It runs here, once per source, so a source outside it is refused when
            // saved and loads as broken when stored (`parsed` keeps the refusal beside the tree).
            if (language && "ast" in hit) { try { checkPolicyTree(ast); } catch (e) { if (!(e instanceof PolicyLanguageError)) throw e; hit = { error: e.message }; } }
        } catch (e) { hit = { error: reason(e) }; }
        parsed.set(key, hit);
        if (parsed.size > PARSE_CACHE_SIZE) parsed.delete(parsed.keys().next().value as string);
    }
    if ("error" in hit) throw new PolicyParseError(hit.error);
    return hit.ast;
}

/**
 * Check a policy's source against the policy language without running it: the line naming the rewrite when it is outside
 * it (or does not parse), undefined when it is inside. The ONE check both save paths call (the person's `POLICIES`
 * message and the model's `propose_policy`), and the one a stored policy meets when it loads (`evalPolicy` runs the same
 * `parse`).
 * @param source the policy's code
 */
export function checkPolicySource(source: string): string | undefined {
    try { parse(source); return undefined; } catch (e) { return reason(e); }
}

/** A parse failure, carrying the reason already worded for the person. */
class PolicyParseError extends Error {}

/** The first node of the tree, in source order, that `pred` holds for. */
function findNode(node: unknown, pred: (n: Node) => boolean): Node | undefined {
    if (node === null || typeof node !== "object") return undefined;
    if (Array.isArray(node)) {
        for (const x of node) { const f = findNode(x, pred); if (f) return f; }
        return undefined;
    }
    if (typeof (node as Node).type === "string" && pred(node as Node)) return node as Node;
    for (const v of Object.values(node)) { const f = findNode(v, pred); if (f) return f; }
    return undefined;
}

/** What a policy containing `while` or `do…while` is broken with, whatever the test: the loop forms are for scripts. */
const LOOP_REFUSAL = "not allowed in a policy: `while` and `do…while` are for scripts, not policies; loop with `for (const x of …)`";

/** The text stored against a broken policy. A {@link ResourceStop} is worded for a policy, not as a script's error: a
 *  loop stop (a constant-true `while`) is the same refusal as any `while`; every other bound keeps its own text, which names the
 *  bound and the way on, without the class name. */
function reason(e: unknown): string {
    if (e instanceof PolicyParseError) return e.message;
    if (e instanceof ResourceStop) return e.kind === "loop" ? LOOP_REFUSAL : e.message;
    if (e instanceof NotInDialect || e instanceof Denied) return `not allowed in a policy: ${e.message}`;
    if (e instanceof Error) return `${e.name}: ${e.message}`;
    return `threw ${String(e)}`;
}

/** The names a policy can reach besides its parameter: NONE. The policy language (policy-language.ts) names no global, and
 *  `new Set` is built by the evaluator's own constructor table, not through a name. (Before ruling 109 the root held
 *  `Array`, `Object`, `JSON`, `Math`, `String`, `Number`, `Boolean`, `parseInt`, `parseFloat`, `isNaN`, `isFinite`,
 *  `undefined`, `NaN` and `Infinity`; the walk refuses each of them as a name, and the evaluator no longer has them.)
 *  `beyondLanguage` (tests only, {@link evalPolicyBeyondLanguage}) gives the old root back, so the evaluator's refusals
 *  of what those names reach stay under test. */
function policyRoot(beyondLanguage: boolean): Record<string, unknown> {
    const root: Record<string, unknown> = Object.create(null);
    if (beyondLanguage) Object.assign(root, { Array, Object, JSON, Math, String, Number, Boolean, parseInt, parseFloat, isNaN, isFinite, undefined, NaN, Infinity });
    return root;
}

/** Build `c` from the consumer's facts: a deep, frozen copy whose every object and array is a STRICT facade, so
 *  reading a field the call does not have is a refusal. A list holding a `null` marks the evaluation as having read one. `effects`, when present, is the effect set's policy view
 *  (effects.ts), whose `has` and `uses` are the only callables `c` holds. The caller's facts are never touched. */
function buildFacade(ev: Evaluator, facts: Record<string, unknown>): Record<string, unknown> {
    const seen = new Map<object, object>();
    const copy = (v: unknown, depth: number): unknown => {
        if (typeof v === "function") throw new TypeError("a policy's facts are data: a function is not one");
        if (v === null || typeof v !== "object") return v;
        if (depth > 32) throw new TypeError("a policy's facts are nested too deeply");
        const got = seen.get(v);
        if (got) return got;
        if (Array.isArray(v)) {
            const a: unknown[] = [];
            seen.set(v, a);
            for (const x of v) a.push(copy(x, depth + 1));
            // A list holding a `null` is a list with an unknown member, and its elements leave the facade by more ways
            // than a member read (a join, a rest pattern, a coercion), so the whole call is unknown to an ALLOW. No fact
            // list the product builds holds one.
            if (v.includes(null)) ev.nullRead ??= "a list that holds null";
            return Object.freeze(ev.markStrict(a));
        }
        const proto = Object.getPrototypeOf(v);
        if (proto !== Object.prototype && proto !== null) throw new TypeError("a policy's facts are plain objects and arrays");
        const o: Record<string, unknown> = Object.create(null);
        seen.set(v, o);
        for (const k of Object.keys(v)) o[k] = copy((v as Record<string, unknown>)[k], depth + 1);
        return Object.freeze(ev.markStrict(o));
    };
    const { effects, ...rest } = facts;
    const c = Object.create(null) as Record<string, unknown>;
    for (const k of Object.keys(rest)) c[k] = copy(rest[k], 1);
    if (effects !== undefined) {
        const s = effectSet(effects as EffectsData);
        const view: Record<string, unknown> = Object.create(null);
        Object.assign(view, { unknown: s.unknown, pairs: copy(s.pairs, 2), reads: copy(s.reads, 2), writes: copy(s.writes, 2), has: s.has, uses: s.uses });
        c.effects = Object.freeze(ev.markStrict(view));
    }
    return Object.freeze(ev.markStrict(c));
}

/**
 * Evaluate one policy over one call. `source` is a dialect script whose value is a function, `(c) => …`, returning
 * `true` when the policy holds (the answer is then `effect`) and `false` when it does not (no opinion). ANY other
 * outcome is no opinion plus `broken`: a parse or dialect refusal, a runtime throw, the step budget or call depth
 * spent, reading a field `c` does not have, `==`/`!=`, or a result that is not a boolean (`c.paths.length && …`
 * returns a number). An `allow` that holds after reading a fact that is `null` is no opinion too, with `unknown`
 * naming the fact, but not broken: the policy is sound and the fact unknown. The facts are copied, so nothing a policy
 * does reaches them.
 */
export function evalPolicy(source: string, facts: Record<string, unknown>, effect: PolicyEffect = "allow",
    opts: { stepBudget?: number; meter?: { steps: number } } = {}): PolicyResult {
    return evalPolicyIn(source, facts, effect, opts, true);
}

/**
 * TESTS ONLY (never wired to a caller, and left out of the `readonly-exec` barrel): {@link evalPolicy} without the language
 * walk, so the evaluator's OWN refusals (a write to `c`, a `constructor` read, an alias of `c`, the call depth) stay under
 * test for a source the walk now stops first. They are the second wall: a hole in the walk must still meet them.
 */
export function evalPolicyBeyondLanguage(source: string, facts: Record<string, unknown>, effect: PolicyEffect = "allow",
    opts: { stepBudget?: number; meter?: { steps: number } } = {}): PolicyResult {
    return evalPolicyIn(source, facts, effect, opts, false);
}

function evalPolicyIn(source: string, facts: Record<string, unknown>, effect: PolicyEffect,
    opts: { stepBudget?: number; meter?: { steps: number } }, language: boolean): PolicyResult {
    let ev: Evaluator | undefined;
    // `meter` is told what the evaluation spent of its budget, the whole budget when it ran out: for a caller that shares
    // one budget across evaluations (a setting measure). The result itself is unchanged.
    const spent = (): void => { if (opts.meter && ev) opts.meter.steps = ev.stepsSpent(); };
    try {
        const ast = parse(source, language);
        ev = new Evaluator(null, opts.stepBudget ?? POLICY_STEPS, "policy");
        const c = buildFacade(ev, facts);
        const fn = runSync(ev.eval(ast, Object.create(policyRoot(!language))));
        const out = runSync(ev.callOwn(fn, [c]));
        spent();
        if (typeof out !== "boolean") return { decision: undefined, broken: `returned ${out === null ? "null" : typeof out}, not true or false` };
        // A fact that is null is UNKNOWN, and an ALLOW over an unknown never fires; a DENY or an ASK over one does, the narrow
        // direction (POLICIES.md, the tree's ruling of 2026-10-21). The deciding layer's rule, not one a writer must remember.
        if (out && effect === "allow" && ev.nullRead !== undefined) return { decision: undefined, unknown: ev.nullRead };
        return { decision: out ? effect : undefined };
    } catch (e) {
        spent();
        return { decision: undefined, broken: reason(e), ...(e instanceof ResourceStop && (e.kind === "steps" || e.kind === "steps-left") ? { exhausted: true as const } : {}) };
    }
}
