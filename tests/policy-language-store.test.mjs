// policy-language-store.test.mjs — what the policy language (docs/spec/POLICIES.md, ruling 109) does to the STORE and to
// JUDGING: a stored policy saved before the language loads as broken and is judged as docs/spec/POLICIES.md says (a broken
// `deny` or `ask` asks, a broken `allow` is no opinion), the ONE step meter every policy judged on a call shares, and the
// person's save path (the `POLICIES` message, through the built worker). The walk itself is in policy-language.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

// What the build before the language left in chrome.storage.local: sources the dialect admitted and the language does not,
// one per effect, each of a kind the old build let a person or a model save.
const OLD = {
    deny: '(c) => { let n = 0; for (const a of c.argv) n += 1; return n > 1 && c.argv[0] === "rm"; }',
    ask: '(c) => Array.isArray(c.argv) && c.argv[0] === "curl"',
    allow: '(c) => { try { return c.argv[0] === "git" && c.argv[1] === "status"; } catch (e) { return false; } }',
};
const rec = (id, effect, label, source) => ({ id, scope: "global", consumer: "sh", effect, source, label, origin: "person", created: 1760000000000 });
let stored = { ml_policies_global: [rec("pol-old-deny", "deny", "never rm", OLD.deny), rec("pol-old-ask", "ask", "ask about curl", OLD.ask), rec("pol-old-allow", "allow", "git status", OLD.allow)] };
globalThis.chrome = { storage: { local: { get: async () => structuredClone(stored), set: async (o) => { stored = { ...stored, ...structuredClone(o) }; } } } };

const P = await import("../src/sw/sw-policies.ts");
const { evalPolicy, checkPolicySource, POLICY_STEPS } = await import("../src/readonly-exec.ts");
await P.policiesReady;
const sh = (argv) => ({ argv, effects: [{ op: "exec", res: { kind: "process" } }] });
/** Replace every stored policy with these `[effect, label, source]`, as a store the old build wrote would hold them once loaded. */
function seed(list) {
    for (const p of P.globalPolicies()) P.removePolicy(p.id);
    return list.map(([effect, label, source]) => P.addGlobalPolicy({ consumer: "sh", effect, source, label }));
}
const only = (effect, label, fn) => { seed([[effect, label, OLD[effect]]]); return fn(); };

// --- a stored policy outside the language: what a person gets, for each effect ---

test("every stored policy of the old build is outside the language, so each is broken when it loads", () => {
    for (const [effect, src] of Object.entries(OLD)) {
        assert.ok(checkPolicySource(src), `${effect}: ${src}`);
        const r = evalPolicy(src, sh(["git", "status"]), effect);
        assert.equal(r.decision, undefined);
        assert.match(r.broken, /not in the policy language/);
    }
});

test("the store the old build wrote, read by the new one: all three load, and the call asks, with the deny named first", () => {
    assert.deepEqual(P.globalPolicies().map((p) => p.id), ["pol-old-deny", "pol-old-ask", "pol-old-allow"], "every record loads, none dropped");
    const j = P.judgeCall(undefined, "sh", sh(["ls"]), "host-plain");
    assert.equal(j.decision, "ask");
    assert.equal(j.brokenAsk.policy.id, "pol-old-deny", "the first broken deny or ask is the reason the card names");
    assert.deepEqual(j.broken.map((b) => b.policy.id), ["pol-old-deny", "pol-old-ask", "pol-old-allow"], "all three are reported broken");
    assert.deepEqual(Object.keys(P.policyView().broken).sort(), ["pol-old-allow", "pol-old-ask", "pol-old-deny"], "and the policy page lists each with why");
});

test("a stored deny outside the language ASKS (ruling 108), names the policy on the card and says what to do", () => {
    const j = only("deny", "never rm", () => P.judgeCall(undefined, "sh", sh(["ls"])));
    assert.equal(j.decision, "ask", "never an allow, never a silent pass");
    assert.equal(j.brokenAsk.policy.label, "never rm");
    assert.equal(j.broken.length, 1);
    const why = P.askWhyOf(j);
    assert.equal(why.cause, "broken-policy");
    assert.equal(why.policyId, j.brokenAsk.policy.id);
    assert.match(why.line, /^Asking because the policy "never rm" is broken: it is outside the policy language\. It may have been meant to refuse calls like this\. Edit it to fix it\.$/);
    assert.ok(P.askedByPolicy(why), "the card offers no remember");
    assert.match(P.brokenReason(j.brokenAsk.policy.id), /bind with `const`/, "the policy page shows why");
});

test("a stored ask outside the language ASKS, and the card says it would have asked", () => {
    const j = only("ask", "ask about curl", () => P.judgeCall(undefined, "sh", sh(["ls"])));
    assert.equal(j.decision, "ask");
    assert.equal(j.brokenAsk.policy.label, "ask about curl");
    const why = P.askWhyOf(j);
    assert.match(why.line, /^Asking because the policy "ask about curl" is broken: it is outside the policy language\. It may have been meant to ask about calls like this\. Edit it to fix it\.$/);
});

test("a stored allow outside the language is no opinion: the call it covered is no longer allowed, it asks as any unlisted call does", () => {
    const git = sh(["git", "status"]);
    const j = only("allow", "git status", () => P.judgeCall(undefined, "sh", git, "host-plain"));
    assert.equal(j.decision, undefined, "no opinion: the consumer asks the person, as for any call nothing allows");
    assert.equal(j.by, undefined, "decided by no policy");
    assert.equal(j.brokenAsk, undefined, "a broken ALLOW has no card line of its own");
    assert.equal(j.broken[0].policy.label, "git status");
    assert.match(j.broken[0].reason, /`try`/, "but the policy page shows it broken, with the line");
    assert.equal(P.askWhyOf(j), undefined, "the ordinary card, no policy named");
    assert.match(P.policyView().broken[j.broken[0].policy.id], /not in the policy language/);
});

test("a clean deny still wins over a broken policy; a broken deny beats a clean allow", () => {
    seed([["deny", "never rm", OLD.deny], ["deny", "never wipe", '(c) => c.argv[0] === "wipe"'], ["allow", "ls", '(c) => c.argv[0] === "ls"']]);
    assert.equal(P.judgeCall(undefined, "sh", sh(["wipe"])).decision, "deny");
    assert.equal(P.judgeCall(undefined, "sh", sh(["ls"])).decision, "ask", "the broken deny makes the call ask even though an allow holds");
    seed([["allow", "ls", '(c) => c.argv[0] === "ls"'], ["allow", "git status", OLD.allow]]);
    assert.equal(P.judgeCall(undefined, "sh", sh(["ls"])).decision, "allow", "a broken allow is only no opinion: the clean one still allows");
});

// --- ONE step meter per call, shared by every policy judged on it ---

/** About 40,400 steps over this call's argv, so one fits the budget and two do not. */
const HEAVY = '(c) => c.argv.every((a) => c.argv.every((b) => a !== "x"))';
const heavyFacts = { argv: Array(100).fill("y"), effects: [{ op: "exec", res: { kind: "process" } }] };

test("each heavy policy fits the budget alone; together they exhaust it", () => {
    const m = { steps: 0 };
    const r = evalPolicy(HEAVY, heavyFacts, "allow", { meter: m });
    assert.equal(r.broken, undefined);
    assert.ok(m.steps > 30_000 && m.steps < POLICY_STEPS, `one costs ${m.steps}`);
    assert.ok(2 * m.steps > POLICY_STEPS, "two cost more than the budget");
});

test("two allow policies that each fit but together exhaust the meter make the call ASK, never allow", () => {
    for (const id of P.globalPolicies().map((p) => p.id)) P.removePolicy(id);
    const first = P.addGlobalPolicy({ consumer: "sh", effect: "allow", source: HEAVY, label: "heavy one" });
    P.addGlobalPolicy({ consumer: "sh", effect: "allow", source: HEAVY, label: "heavy two" });
    const alone = P.judgeCall(undefined, "sh", heavyFacts, "host-plain");
    assert.equal(alone.decision, "ask", "the second ran out of the shared budget");
    assert.equal(alone.exhausted, true);
    assert.equal(alone.brokenAsk.policy.label, "heavy two", "the policy the budget ran out on is named");
    assert.match(alone.brokenAsk.reason, /step budget/);
    const why = P.askWhyOf(alone);
    assert.equal(why.cause, "broken-policy");
    assert.match(why.line, /used up their step budget together, at "heavy two"/);
    P.removePolicy(P.globalPolicies().find((p) => p.label === "heavy two").id);
    const one = P.judgeCall(undefined, "sh", heavyFacts, "host-plain");
    assert.equal(one.decision, "allow", "with the second gone the first fits and allows");
    assert.equal(one.by.id, first.id);
});

test("three policies: a cheap allow, then two heavy ones that exhaust the meter: ask, not the cheap allow", () => {
    for (const id of P.globalPolicies().map((p) => p.id)) P.removePolicy(id);
    P.addGlobalPolicy({ consumer: "sh", effect: "allow", source: "(c) => c.argv.length > 0", label: "cheap allow" });
    P.addGlobalPolicy({ consumer: "sh", effect: "ask", source: HEAVY.replace('"x"', '"zz"') + " && false", label: "heavy ask" });
    P.addGlobalPolicy({ consumer: "sh", effect: "deny", source: HEAVY, label: "heavy deny" });
    const j = P.judgeCall(undefined, "sh", heavyFacts, "host-plain");
    assert.equal(j.decision, "ask");
    assert.equal(j.exhausted, true);
});

test("a policy that never got to run because the meter was spent is not marked broken, and the call still asks", () => {
    for (const id of P.globalPolicies().map((p) => p.id)) P.removePolicy(id);
    P.addGlobalPolicy({ consumer: "sh", effect: "allow", source: HEAVY, label: "h1" });
    P.addGlobalPolicy({ consumer: "sh", effect: "allow", source: HEAVY, label: "h2" });
    const late = P.addGlobalPolicy({ consumer: "sh", effect: "allow", source: "(c) => true", label: "late" });
    const j = P.judgeCall(undefined, "sh", heavyFacts, "host-plain");
    assert.equal(j.decision, "ask");
    assert.equal(P.brokenReason(late.id), undefined, "the one that never ran is not broken");
});

test("with the budget spent exactly by the policies that ran, a clean answer stands: only running out asks", () => {
    for (const id of P.globalPolicies().map((p) => p.id)) P.removePolicy(id);
    P.addGlobalPolicy({ consumer: "sh", effect: "allow", source: "(c) => c.argv.length > 0", label: "cheap" });
    P.addGlobalPolicy({ consumer: "sh", effect: "allow", source: HEAVY, label: "heavy" });
    const j = P.judgeCall(undefined, "sh", heavyFacts, "host-plain");
    assert.equal(j.decision, "allow");
    assert.equal(j.exhausted, undefined);
});

// --- the person's save path ---

const require = createRequire(import.meta.url);
const { loadBackground } = require("./helpers");
const EXT_PAGE = { url: "chrome-extension://test/sidebar.html" };
const plain = (x) => JSON.parse(JSON.stringify(x ?? null));
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

test("the person's path: a POLICIES add of an out-of-language source is refused with the line, and nothing is stored", async () => {
    const bg = loadBackground({ config: { chatUrl: "http://host/api/chat/completions", apiKey: "k", model: "m", apiFormat: "openai" }, local: {} });
    for (const [src, fragment] of [["(c) => { let n = 1; return n === 1; }", "bind with `const`"], ['(c) => c.host.toLowerCase() === "a"', "`i` flag"], ["(c) => c.argv.map((a) => a).length > 0", "use `.some` or `.every`"]]) {
        const r = plain(await bg.send({ type: "POLICIES", payload: { op: "add", effect: "allow", source: src, label: "x" } }, EXT_PAGE));
        assert.ok(r.error?.includes(fragment), JSON.stringify(r));
        assert.equal(r.data, undefined);
    }
    await flush();
    assert.deepEqual(bg.localStore.ml_policies_global ?? [], [], "nothing was saved");
    const ok = plain(await bg.send({ type: "POLICIES", payload: { op: "add", effect: "allow", source: '(c) => c.host === "a.example"', label: "fine" } }, EXT_PAGE));
    assert.equal(ok.error, undefined);
    assert.equal(ok.data.global.length, 1);
});

test("the person's path: an edit to an out-of-language source is refused and the stored source is unchanged", async () => {
    const stored1 = { id: "pol-1", scope: "global", consumer: "fetch", effect: "deny", source: '(c) => c.host === "a.example"', label: "no a", origin: "person", created: 1760000000000 };
    const bg = loadBackground({ config: { chatUrl: "http://host/api/chat/completions", apiKey: "k", model: "m", apiFormat: "openai" }, local: { ml_policies_global: [stored1] } });
    const r = plain(await bg.send({ type: "POLICIES", payload: { op: "edit", id: "pol-1", source: "(c) => { let x = 1; return true; }" } }, EXT_PAGE));
    assert.ok(r.error?.includes("bind with `const`"), JSON.stringify(r));
    await flush();
    assert.equal(bg.localStore.ml_policies_global[0].source, stored1.source);
    const fine = plain(await bg.send({ type: "POLICIES", payload: { op: "edit", id: "pol-1", label: "renamed only" } }, EXT_PAGE));
    assert.equal(fine.error, undefined, "an edit that leaves the source alone is not judged by it");
});

// --- a mixed-type comparison is checked when the policy RUNS, so the call asks ---

for (const op of ["<", ">", "<=", ">="]) test(`a mixed-type ${op} breaks the policy at run time: a deny asks, an allow is no opinion, and the card says why`, () => {
    const src = `(c) => c.argv.length ${op} "2"`;
    assert.equal(checkPolicySource(src), undefined, "the save does not check types");
    seed([["deny", "mixed deny", src]]);
    const j = P.judgeCall(undefined, "sh", sh(["ls"]));
    assert.equal(j.decision, "ask");
    assert.match(j.brokenAsk.reason, new RegExp(`^not allowed in a policy: ${op} between a number and a string coerces$`));
    assert.match(P.askWhyOf(j).line, /^Asking because the policy "mixed deny" is broken: not allowed in a policy: .* between a number and a string coerces\. It may have been meant to refuse calls like this\. Edit it to fix it\.$/);
    seed([["allow", "mixed allow", src]]);
    assert.equal(P.judgeCall(undefined, "sh", sh(["ls"]), "host-plain").decision, undefined);
});
