// policy-language.test.mjs — the policy LANGUAGE (src/readonly-exec/policy-language.ts, docs/spec/POLICIES.md, "Admitted",
// "Refused", "The check at save"; ruling 109): a whitelist walk over the dialect parser's tree, run when a policy is saved
// and when a stored one loads. Every source anyone has written is walked (never sampled), every admitted form parses and
// answers, every refused form is refused with a line that names the rewrite, and a node kind the walk has never heard of is
// refused, not admitted. The stored-policy upgrade and the shared meter are in policy-language-store.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const { evalPolicy, checkPolicySource } = await import("../src/readonly-exec.ts");
const { checkPolicyTree, PolicyLanguageError, LANGUAGE_MARK } = await import("../src/readonly-exec/policy-language.ts");
const { Parser } = await import("../src/readonly-exec/parser.ts");
const { tokenize } = await import("../src/readonly-exec/tokenizer.ts");
const { checkProposal } = await import("../src/sw/policy-proposal.ts");
const { BUILTIN_POLICY, rememberedFetchSource } = await import("../src/sw/sw-policies.ts").then((m) => ({ BUILTIN_POLICY: m.BUILTIN_POLICY, rememberedFetchSource: m.fetchUrlPolicySource }));

const { loadVectors } = await import("./dialect-vectors.mjs");
const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const corpus = JSON.parse(read("tests/fixtures/policy-corpus.json")).policies;

const FACTS = Object.freeze({
    kind: "fetch", url: "https://a.example/x?q=1", host: "a.example", credentials: false,
    argv: ["git", "status", "-s"], key: "theme",
    paths: [{ path: "/r/a", inRoot: true, secret: false }, { path: "/r/b", inRoot: true, secret: false }],
    effects: [{ op: "read", res: { kind: "net", host: "a.example" } }, { op: "read", res: { kind: "fs", path: "/r/a", inRoot: true, secret: false } }],
});
const answer = (src) => evalPolicy(src, FACTS, "allow");

// --- the corpus, every source: complete policies pass, everything else is refused with a line ---

/** Complete `(c) => …` functions the corpus marks functional that the language refuses, each with why: these are tests of the
 *  DIALECT's own strictness (an index past the end reads `undefined`; a write to `c`), or a model's answer that reached for a
 *  refused form. None is shipped or documented. */
const KNOWN_OUTSIDE = new Map([
    ['(c) => c.argv[5] === undefined && c.argv[1] === "status"', "compares with undefined"],
    ["(c) => c.argv[9]?.length === undefined", "optional chaining and undefined"],
    ["(c) => ({ ...c }).argv0 === undefined", "an object literal"],
    ["(c) => { c = 1; return true; }", "an assignment"],
    ["(c) => Math.pwned === undefined", "a global"],
    ["(c) => { let n = 0; for (const a of c.argv) n += a.length; return n > 0; }", "`let` and an accumulator"],
]);
/** A model's answer that reached for a form outside (read from the corpus by its prefix; the exact text is in the fixture). */
const MODEL_OUTSIDE = [/^\(c\) =>\s+Array\.isArray/, /c\.program\.inRoot !== undefined/, /^\(c\) => \{\s+if \(c\.effects\.has\("write"\)\) return false;/, /^\(c\) => \{\s+const prog = c\.program;\s+if \(/, /"names" in p\.res/];

test("the corpus is read whole: 331 entries, each walked, none throws", () => {
    assert.equal(corpus.length, 331);
    for (const e of corpus) {
        let r;
        assert.doesNotThrow(() => { r = checkPolicySource(e.src); }, e.src);
        assert.ok(r === undefined || (typeof r === "string" && r.length > 0), `a refusal is a line: ${e.src}`);
    }
});

test("every complete function the corpus marks functional passes the walk, except the enumerated ones", () => {
    let walked = 0, outside = 0;
    for (const e of corpus) {
        if (e.shape !== "arrow" || !e.roles.includes("functional")) continue;
        walked++;
        const r = checkPolicySource(e.src);
        const known = KNOWN_OUTSIDE.has(e.src) || (e.author === "model" && MODEL_OUTSIDE.some((re) => re.test(e.src)));
        if (known) { outside++; assert.ok(r, `${e.src} is enumerated as outside the language but passed`); continue; }
        assert.equal(r, undefined, `a functional policy fails the walk: ${e.src}\n  ${r}`);
    }
    assert.ok(walked >= 100, `walked ${walked}`);
    assert.equal(outside, KNOWN_OUTSIDE.size + MODEL_OUTSIDE.length, "every enumerated exception is in the corpus and refused");
});

/** The non-function corpus shapes that pass since the top-level literal `const` amendment (2026-11-28): a `const` list or Set before the arrow. 229 (`function when(c) {…}` after a const list) is refused since the `function` keyword is. */
const NOW_ADMITTED = [74, 308, 309, 310, 311, 314, 315, 318];

test("every source in the corpus that is not a complete function is refused with a line, never admitted, except the const-first ones the amendment admits", () => {
    const passing = [];
    corpus.forEach((e, i) => {
        if (e.shape === "arrow" || e.shape === "zero-param arrow") return;
        if (e.shape === "template" && !checkPolicySource(e.src)) return;   // a template whose text happens to be a function
        if (!checkPolicySource(e.src)) passing.push(i);
    });
    assert.deepEqual(passing, NOW_ADMITTED);
});

// --- every other policy the code ships, shows or generates ---

test("the policies the code generates and ships: remembered-URL sources, the starter, the gallery examples, the tool's example", () => {
    for (const url of ["https://a.example/x", "https://a.example/x?q=\"1\"&r=\\2", "https://例え.example/パス", "http://localhost:8080/", `https://a.example/${"p".repeat(500)}`])
        assert.equal(checkPolicySource(rememberedFetchSource(url)), undefined, url);
    const settings = read("src/sidebar/settings/settings.tsx");
    const starter = /POLICY_STARTER = '([^']+)'/.exec(settings);
    assert.ok(starter, "the settings page's starter policy is found");
    assert.equal(checkPolicySource(starter[1]), undefined, starter[1]);
    const gallery = [...settings.matchAll(/@gallery \w+ \w+ (\{.*\})$/gm)].map((m) => JSON.parse(m[1]).policy?.source).filter(Boolean);
    assert.ok(gallery.length >= 3, `gallery examples found: ${gallery.length}`);
    for (const g of gallery) assert.equal(checkPolicySource(g), undefined, g);
    const tool = /e\.g\. (\(c\) => c\.host === \\"docs\.python\.org\\")\./.exec(read("src/tools/propose-policy-tool.ts"));
    assert.ok(tool, "the tool description's example is found");
    assert.equal(checkPolicySource(tool[1].replace(/\\"/g, '"')), undefined);
});

test("the built-in default policy is a DISPLAYED description of `free()` over the effect algebra, never source a policy runs", () => {
    assert.match(BUILTIN_POLICY.source, /⊆/, "it is pseudo-code, which no walk admits");
    assert.ok(checkPolicySource(BUILTIN_POLICY.source), "so it is refused if anyone tried to store it");
});

test("every policy a doc shows as a complete function passes; a placeholder is refused", () => {
    const docs = ["docs/spec/POLICIES.md", "docs/spec/SHELL.md", "docs/spec/MODEL_SETTINGS.md", "docs/dev/policies.md", "docs/dev/readonly-exec.md", "docs/spec/READONLY_EXEC_SPEC.md"];
    let walked = 0, placeholders = 0;
    for (const f of docs) {
        const t = read(f);
        const found = new Set();
        for (const m of t.matchAll(/`(\(c\) =>[^`\n]*)`/g)) found.add(m[1]);
        for (const m of t.matchAll(/^\s*(\(c\) =>.*)$/gm)) found.add(m[1].trim());
        for (const s of found) {
            if (/<[a-z-]+>|…/.test(s)) { placeholders++; assert.ok(checkPolicySource(s), `a placeholder is not a source: ${s}`); continue; }
            walked++;
            assert.equal(checkPolicySource(s), undefined, `${f}: ${s}\n  ${checkPolicySource(s)}`);
        }
    }
    assert.ok(walked >= 8, `walked ${walked}`);
    assert.ok(placeholders >= 3, `placeholders ${placeholders}`);
});

// --- one row per ADMITTED form: it parses and answers ---

const ADMITTED = [
    ["a boolean literal", "(c) => true", "allow"],
    ["a string literal, ===", '(c) => c.host === "a.example"', "allow"],
    ["!==", '(c) => c.host !== "b.example"', "allow"],
    ["a number literal and .length", "(c) => c.argv.length === 3", "allow"],
    ["a negative number literal", "(c) => c.argv.length > -1", "allow"],
    ["same-type <", "(c) => c.argv.length < 4", "allow"],
    ["same-type >", "(c) => c.argv.length > 2", "allow"],
    ["&&", '(c) => c.kind === "fetch" && c.host === "a.example"', "allow"],
    ["||", '(c) => c.kind === "act" || c.host === "a.example"', "allow"],
    ["!", "(c) => !c.credentials", "allow"],
    ["the ternary", '(c) => c.credentials ? false : c.host === "a.example"', "allow"],
    ["indexing", '(c) => c.argv[1] === "status"', "allow"],
    ["a computed key", '(c) => c["host"] === "a.example"', "allow"],
    ["an array of strings, .includes", '(c) => ["a.example", "b.example"].includes(c.host)', "allow"],
    ["a regex literal, .test", "(c) => /^a\\./.test(c.host)", "allow"],
    ["a regex literal with flags", "(c) => /^A\\./i.test(c.host)", "allow"],
    [".startsWith", '(c) => c.url.startsWith("https://a.example/")', "allow"],
    [".endsWith", '(c) => c.host.endsWith(".example")', "allow"],
    [".slice and .join", '(c) => c.argv.slice(0, 2).join(" ") === "git status"', "allow"],
    [".some with an inline arrow", '(c) => c.argv.some((a) => a === "-s")', "allow"],
    [".every with an inline arrow", "(c) => c.paths.every((p) => p.inRoot && !p.secret)", "allow"],
    [".some with a second parameter", "(c) => c.argv.some((a, i) => i === 1 && a === \"status\")", "allow"],
    ["c.effects.has", '(c) => c.effects.has("read", "net")', "allow"],
    ["c.effects.has, answered false", '(c) => c.effects.has("write")', undefined],
    ["c.effects.uses", '(c) => c.effects.uses("github")', undefined],
    ["a block of const bindings and one return", '(c) => { const first = c.argv[0]; const git = first === "git"; return git && c.argv.length > 1; }', "allow"],
    ["new Set bound with const, read with .has", '(c) => { const ok = new Set(["git", "npm"]); return ok.has(c.argv[0]); }', "allow"],
    ["new Set read where it stands", '(c) => new Set(["git", "npm"]).has(c.argv[0])', "allow"],
    ["a Set's .size", '(c) => { const s = new Set(["a", "b", "b"]); return s.size === 2; }', "allow"],
    ["for…of with if-return", '(c) => { for (const a of c.argv) if (a === "-s") return true; return false; }', "allow"],
    ["for…of with a braced if-return", '(c) => { for (const a of c.argv) { if (a === "git") { return true; } } return false; }', "allow"],
    ["for…of, several ifs in a block body", '(c) => { for (const p of c.paths) { if (p.secret) return false; if (!p.inRoot) return false; } return true; }', "allow"],
    ["nested for…of", '(c) => { for (const p of c.paths) for (const a of c.argv) if (p.path === "/r/a" && a === "git") return true; return false; }', "allow"],
    ["for…of that finds nothing", '(c) => { for (const a of c.argv) if (a === "--force") return true; return false; }', undefined],
    ["const then for…of then return", '(c) => { const want = "-s"; for (const a of c.argv) if (a === want) return true; return false; }', "allow"],
    ["a function expression of one parameter", '(c) => c.argv.every((a) => a.length > 0)', "allow"],
];

for (const [name, src, want] of ADMITTED) {
    test(`admitted: ${name}`, () => {
        assert.equal(checkPolicySource(src), undefined, src);
        const r = answer(src);
        assert.equal(r.broken, undefined, `${src} broke: ${r.broken}`);
        assert.equal(r.decision, want, src);
    });
}

test("a Set is read-only in the language: .add, .delete, .clear and passing it on are refused", () => {
    for (const src of [
        '(c) => { const s = new Set(["a"]); s.add("b"); return s.size === 2; }',
        '(c) => { const s = new Set(["a"]); s.delete("a"); return s.size === 0; }',
        '(c) => { const s = new Set(["a"]); s.clear(); return true; }',
        '(c) => { const s = new Set(["a"]); const t = s; return t.has("a"); }',
        '(c) => { const s = new Set(["a"]); return [s].length === 1; }',
        '(c) => { const s = new Set(["a"]); return s.forEach === s.forEach; }',
        '(c) => new Set(["a"]).add("b").size === 2',
        "(c) => new Set(c.argv).has(\"git\")",
        '(c) => new Set(["a"], ["b"]).has("a")',
    ]) assert.ok(checkPolicySource(src), src);
});

// --- one row per REFUSED form: refused, and the line names the rewrite ---

/** [form, source, a fragment of the line that names the rewrite]. The fragments are what a model writing the policy is told to write. */
const REFUSED = [
    ["let", "(c) => { let n = 1; return n === 1; }", "bind with `const`"],
    ["var", "(c) => { var n = 1; return n === 1; }", "bind with `const`"],
    ["assignment to a binding", "(c) => { const n = 1; n = 2; return true; }", "bind a new `const`"],
    ["assignment to a fact", '(c) => { c.host = "x"; return true; }', "bind a new `const`"],
    ["a compound assignment", "(c) => { const n = 1; n += 1; return true; }", "bind a new `const`"],
    ["++", "(c) => { const n = 1; n++; return true; }", "bind a new `const`"],
    ["a helper function", "(c) => { const f = (x) => x === 1; return f(1); }", "except as the argument of `.some` or `.every`"],
    ["a helper function declared beside the policy", "const f = (x) => x; (c) => f(1)", "inline the helper"],
    ["a const beside the policy bound to a non-literal", "const OK = [1]; (c) => OK.includes(c.argv.length)", "unless it is bound to a literal"],
    ["recursion", "(c) => { const f = (n) => f(n + 1); return f(0); }", "except as the argument of `.some` or `.every`"],
    ["an arrow that is not .some or .every's", "(c) => c.argv.map((a) => a).length > 0", "use `.some` or `.every`"],
    ["an arrow passed to .includes", "(c) => c.argv.includes((a) => a)", "except as the argument of `.some` or `.every`"],
    [".some with a block-bodied arrow", "(c) => c.argv.some((a) => { return a === \"x\"; })", "write `(x) => <expression>`"],
    [".some with a function that is not inline", "(c) => { const f = c.argv; return f.some(c.argv); }", "write `.some((x) => <expression>)`"],
    ["try/catch", "(c) => { try { return true; } catch (e) { return false; } }", "`try`"],
    ["throw", '(c) => { throw new Error("x"); }', "throw"],
    ["while", "(c) => { while (c.credentials) { } return true; }", "loop with `for (const x of"],
    ["do…while", "(c) => { do { } while (c.credentials); return true; }", "loop with `for (const x of"],
    ["the classic for", "(c) => { for (const i = 0; i < 3; i++) { } return true; }", "for (const x of"],
    ["for…in", "(c) => { for (const k in c) { } return true; }", "for (const x of"],
    ["a for…of with let", "(c) => { for (let a of c.argv) if (a) return true; return false; }", "loop with `for (const x of xs)`"],
    ["a for…of that destructures", "(c) => { for (const [a, b] of c.paths) if (a) return true; return false; }", "read the fields off `x`"],
    ["a for…of body that is not if-return", "(c) => { for (const a of c.argv) c.argv.includes(a); return false; }", "`if (<expression>) return <expression>;`"],
    ["a for…of body with else", "(c) => { for (const a of c.argv) if (a) return true; else return false; return false; }", "`else`"],
    ["a for…of body that binds", "(c) => { for (const a of c.argv) { const b = a; if (b) return true; } return false; }", "bind it before the loop"],
    ["new RegExp", '(c) => new RegExp("a").test(c.host)', "write a regex literal"],
    ["new Map", "(c) => new Map().size === 0", "`new Set([...])`"],
    ["Map", "(c) => Map.length === 0", "`Map`"],
    ["new Date", "(c) => new Date().getTime() > 0", "the only constructor is `new Set([...])`"],
    ["JSON.parse", '(c) => JSON.parse("{}") !== 1', "`JSON`"],
    [".sort", "(c) => c.argv.sort().length > 0", "`.sort`"],
    [".reduce", "(c) => c.argv.reduce((a, b) => a + b, 0) === 0", "`.reduce`"],
    ["async", "(c) => { return (async () => true)(); }", "a policy answers at once"],
    ["await", "(c) => await c.host", "answers at once"],
    ["toLocaleLowerCase", "(c) => c.host.toLocaleLowerCase() === \"a.example\"", "`i` flag"],
    ["localeCompare", '(c) => c.host.localeCompare("a") === 0', "locale"],
    ["toLowerCase", '(c) => c.host.toLowerCase() === "a.example"', "`i` flag"],
    ["a Set's .add", '(c) => { const s = new Set(["a"]); s.add("b"); return s.size === 2; }', "`.add`"],
    ["a Set's .delete", '(c) => { const s = new Set(["a"]); s.delete("a"); return true; }', "`.delete`"],
    ["a Set's .clear", '(c) => { const s = new Set(["a"]); s.clear(); return true; }', "`.clear`"],
    ["a Set built from a non-literal", '(c) => new Set(c.argv).has("git")', "one array literal of strings"],
    ["a Set used as a value", '(c) => { const s = new Set(["a"]); return s === s; }', "`.has(x)` and `.size` only"],
    ["new URL, until the evaluator can build one", '(c) => new URL(c.url).host === "a.example"', "`new URL` is not built yet in the policy language: take the host from `c.host` or `c.url`"],
    ["a URL's searchParams", '(c) => c.url.searchParams === 1', "`searchParams`"],
    [".test on a non-literal", '(c) => { const r = "a"; return r.test(c.host); }', "regex literal"],
    ["a regex literal that is not called", "(c) => c.host === /a/", "regex literal"],
    ["a regex literal passed on", "(c) => c.argv.some(/a/)", "write `.some((x) => <expression>)`"],
    ["==", '(c) => c.host == "a.example"', "compare with ==="],
    ["!=", '(c) => c.host != "a.example"', "compare with !=="],
    ["??", '(c) => (c.host ?? "a") === "a"', "||"],
    ["arithmetic", "(c) => c.argv.length + 1 === 4", "builds no new values"],
    ["a template literal", "(c) => `${c.host}` === \"a.example\"", "builds no new text"],
    ["an object literal", "(c) => ({ a: 1 }).a === 1", "builds no new data"],
    ["a spread", "(c) => [...c.argv].length === 3", "list the members"],
    ["typeof", '(c) => typeof c.host === "string"', "`===`"],
    ["optional chaining", "(c) => c.argv?.length === 3", "read them with `.`"],
    ["null", "(c) => c.host !== null", "is unknown and is handled before the policy answers; compare with `=== true` or `=== false`"],
    ["undefined", "(c) => c.host !== undefined", "read the field and compare its value"],
    ["an array's .push", "(c) => c.argv.push(1) > 0", "`for (const x of xs)` with `if (…) return …;`"],
    [".trim", "(c) => c.host.trim() === \"a\"", "compare the fact as it is, or use a regex literal's `.test`"],
    ["a throw's rewrite", '(c) => { throw 1; }', "nothing is caught: a policy that fails is broken and the call asks"],
    ["try's rewrite", "(c) => { try { return true; } catch (e) { return false; } }", "nothing is caught: a policy that fails is broken and the call asks"],
    ["a global", "(c) => Math.max(1, 2) === 2", "`Math`"],
    ["an unknown name", "(c) => zzz === 1", "its parameter"],
    ["a call that is not a method", "(c) => fetch(c.url)", "a helper function or a global"],
    ["an unlisted method", '(c) => c.host.split(".").length === 2', "`.split`"],
    ["a statement after return", "(c) => { return true; return false; }", "end the block with the one `return"],
    ["a block with no return", "(c) => { const a = 1; }", "final `return"],
    ["an if outside a for…of", "(c) => { if (c.credentials) return false; return true; }", "fold the tests into the one `return`"],
    ["destructuring", "(c) => { const { host } = c; return host === \"a\"; }", "destructuring"],
    ["two parameters", "(c, d) => true", "exactly one plain parameter"],
    ["no parameter", "() => true", "exactly one plain parameter"],
    ["a function declaration", "function when(c) { return c.host === \"a\"; }", "a `function` is not in the policy language: write the policy as `(c) => <expression>`"],
    ["a function declaration after a literal const (corpus 229)", 'const H = ["a"]; function when(c) { return H.includes(c.host); }', "a `function` is not in the policy language: write the policy as `(c) => <expression>`"],
    ["an async function", "async function when(c) { return true; }", "a `function` is not in the policy language: write the policy as `(c) => <expression>`"],
    ["a function*", "function* g(c) { yield true; }", "a `function` is not in the policy language: write the policy as `(c) => <expression>`"],
    ["a function expression as the whole policy", "(function (c) { return true; })", "a `function` is not in the policy language: write the policy as `(c) => <expression>`"],
    ["a function expression inside the policy", "(c) => ((function (x) { return x; })(c.host) === \"a\")", "a `function` is not in the policy language: write the policy as `(c) => <expression>`"],
    ["a source that is not a function", '1 === 1', "`(c) => <expression>`"],
    ["two statements", "(c) => true; (c) => false", "second statement"],
];

for (const [name, src, fragment] of REFUSED) {
    test(`refused: ${name}`, () => {
        const line = checkPolicySource(src);
        assert.ok(line, `${src} must be refused`);
        assert.ok(line.includes(fragment), `the line for ${name} names the rewrite (${fragment}): ${line}`);
        assert.ok(!/\n/.test(line), "one line");
        assert.deepEqual(answer(src).decision, undefined, "and a refused policy answers nothing");
        assert.equal(answer(src).broken, line, "evalPolicy reports the same line");
    });
}

test("every refusal line the walk can give is one line, and a language refusal says so", () => {
    for (const [, src] of REFUSED) {
        const line = checkPolicySource(src);
        assert.ok(/not in the policy language|in the policy language|not allowed in a policy|coerces/.test(line) || /^\w/.test(line), line);
    }
    assert.match(checkPolicySource("(c) => { let n = 1; return true; }"), new RegExp(LANGUAGE_MARK));
});

// --- default-refuse: a node kind the walk has never heard of is refused ---

test("a node kind the walk does not name is refused, wherever it stands (a future parser form is not admitted by omission)", () => {
    const parse = (s) => new Parser(tokenize(s)).parseProgram();
    const stand = { type: "Frobnicate", at: 0 };
    // In an expression position of every shape the walk descends into.
    const hosts = [
        ["the arrow's expression body", (t) => { t.body[0].expr.body.expr = stand; }, "(c) => true"],
        ["an operand of &&", (t) => { t.body[0].expr.body.expr.right = stand; }, "(c) => c.credentials && c.credentials"],
        ["a method's argument", (t) => { t.body[0].expr.body.expr.args[0] = stand; }, '(c) => c.host.includes("a")'],
        ["a .some arrow's body", (t) => { t.body[0].expr.body.expr.args[0].body.expr = stand; }, "(c) => c.argv.some((a) => a)"],
        ["a const's initialiser", (t) => { t.body[0].expr.body.body[0].init = stand; }, "(c) => { const a = 1; return a === 1; }"],
        ["the returned expression", (t) => { t.body[0].expr.body.body[1].arg = stand; }, "(c) => { const a = 1; return a === 1; }"],
        ["a for…of's iterable", (t) => { t.body[0].expr.body.body[0].iter = stand; }, "(c) => { for (const a of c.argv) if (a) return true; return false; }"],
        ["a for…of body statement", (t) => { t.body[0].expr.body.body[0].body = stand; }, "(c) => { for (const a of c.argv) if (a) return true; return false; }"],
        ["a statement of the policy's block", (t) => { t.body[0].expr.body.body.unshift(stand); }, "(c) => { return true; }"],
        ["the top level", (t) => { t.body.push(stand); }, "(c) => true"],
    ];
    for (const [where, inject, src] of hosts) {
        const tree = parse(src);
        assert.doesNotThrow(() => checkPolicyTree(tree), `the unmodified tree is admitted: ${src}`);
        inject(tree);
        assert.throws(() => checkPolicyTree(tree), (e) => e instanceof PolicyLanguageError && e.message.length > 0, `Frobnicate in ${where}`);
    }
});

test("the node kinds the dialect's parser can build that the walk does not name are all refused: no kind is admitted by default", () => {
    // Every node kind in parser.ts, read from its source; each is either named by the walk's admitted set or refused when put alone.
    const kinds = new Set([...read("src/readonly-exec/parser.ts").matchAll(/type: "(\w+)"/g)].map((m) => m[1]));
    const admitted = new Set(["Program", "ExprStmt", "Arrow", "ExprBody", "Block", "VarDecl", "ForOf", "If", "Return", "Lit", "Ident", "Array", "Regex", "Unary", "Binary", "Logical", "Cond", "Member", "Call", "New"]);
    for (const k of kinds) {
        if (admitted.has(k)) continue;
        const tree = { type: "Program", body: [{ type: "ExprStmt", expr: { type: "Arrow", params: ["c"], body: { type: "ExprBody", expr: { type: k } } } }] };
        assert.throws(() => checkPolicyTree(tree), PolicyLanguageError, `${k} alone as an expression`);
    }
    assert.ok(kinds.size >= 20, `kinds read from the parser: ${[...kinds].join(", ")}`);
});

// --- both save paths ask the same walk ---

test("the model's path: propose_policy refuses an out-of-language source, naming the rewrite, and shows no card", () => {
    for (const [name, src, fragment] of REFUSED.filter(([, s]) => !/^(function|const OK|\(c, d\)|\(\) =>)/.test(s)).slice(0, 12)) {
        const r = checkProposal({ effect: "allow", when: src, label: "a rule" });
        assert.ok("error" in r, `${name}: ${src}`);
        assert.match(r.error, /^Error: the policy does not run: .* It is not proposed\.$/);
        assert.ok(r.error.includes(fragment), r.error);
    }
    const ok = checkProposal({ effect: "allow", when: '(c) => c.host === "a.example"', label: "a rule" });
    assert.ok("proposal" in ok, JSON.stringify(ok));
});

// --- the shared abuse and halting vectors, through the WALKED path ---

test("every shared dialect vector written for the policy realm is stopped on the way in: refused by the walk or by the realm, never an answer", () => {
    let n = 0;
    for (const genre of ["abuse", "halting"]) for (const v of loadVectors(genre)) {
        if (v.env !== "policy" || v.js === undefined) continue;
        n++;
        const r = evalPolicy(v.js, FACTS, "allow");
        assert.equal(r.decision, undefined, `${v.name}: must not decide`);
        assert.ok(r.broken, `${v.name}: must be broken, got ${JSON.stringify(r)}`);
    }
    assert.ok(n >= 8, `policy vectors walked: ${n}`);
});

// --- the test-only seam stays test-only ---

test("no file under src/ imports evalPolicyBeyondLanguage: it is a test seam, never a caller's way around the walk", () => {
    const hits = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = `${d}/${e.name}`;
        if (e.isDirectory()) walk(f);
        else if (/\.(ts|tsx|mjs|js)$/.test(e.name) && !/\.gen\.ts$/.test(e.name) && fs.readFileSync(f, "utf8").includes("evalPolicyBeyondLanguage") && !f.endsWith("readonly-exec/policy-realm.ts")) hits.push(f);
    } };
    walk(new URL("../src", import.meta.url).pathname);
    assert.deepEqual(hits, [], "only policy-realm.ts, which defines it, may name it");
});

// --- top-level literal consts (ruling of 2026-11-28) ---

const TOP_ADMITTED = [
    ["a string", 'const H = "a.example"; (c) => c.host === H', "allow"],
    ["a number", "const N = 3; (c) => c.argv.length === N", "allow"],
    ["a negative number", "const N = -1; (c) => c.argv.length > N", "allow"],
    ["a boolean", "const B = false; (c) => c.credentials === B", "allow"],
    ["an array of strings", 'const HOSTS = ["a.example", "b.example"]; (c) => HOSTS.includes(c.host)', "allow"],
    ["an array read by .some", 'const WORDS = ["-s", "-x"]; (c) => c.argv.some((a) => WORDS.includes(a))', "allow"],
    ["a regex literal, receiver of .test", "const RE = /^a\\./; (c) => RE.test(c.host)", "allow"],
    ["a Set, read with .has", 'const OK = new Set(["git", "npm"]); (c) => OK.has(c.argv[0])', "allow"],
    ["a Set, read with .size", 'const OK = new Set(["git", "npm"]); (c) => OK.size === 2', "allow"],
    ["several consts, each read in a block body", 'const A = "git"; const L = ["status"]; (c) => { const first = c.argv[0]; return first === A && L.includes(c.argv[1]); }', "allow"],
    ["a const read inside a for…of body", 'const BAD = ["--force"]; (c) => { for (const a of c.argv) if (BAD.includes(a)) return false; return true; }', "allow"],
    ["a const that does not match", 'const H = "b.example"; (c) => c.host === H', undefined],
];
for (const [name, src, want] of TOP_ADMITTED) {
    test(`admitted top-level const: ${name}`, () => {
        assert.equal(checkPolicySource(src), undefined, src);
        const r = answer(src);
        assert.equal(r.broken, undefined, `${src} broke: ${r.broken}`);
        assert.equal(r.decision, want, src);
    });
}

test("a top-level regex const is the receiver of .test and nothing else; a top-level Set const is read with .has and .size only", () => {
    for (const src of [
        "const RE = /a/; (c) => c.argv.some(RE)",
        "const RE = /a/; (c) => RE === RE",
        "const RE = /a/; (c) => RE.source === \"a\"",
        'const S = new Set(["a"]); (c) => S === S',
        'const S = new Set(["a"]); (c) => [S].length === 1',
        'const S = new Set(["a"]); (c) => { S.add("b"); return true; }',
        'const S = new Set(["a"]); (c) => S.forEach === S.forEach',
    ]) assert.ok(checkPolicySource(src), src);
});

// --- every top-level initialiser kind that is not a literal is refused, the kinds read from the parser ---

test("every parser node kind other than the literal ones is refused as a top-level const initialiser (default-refuse)", () => {
    const kinds = new Set([...read("src/readonly-exec/parser.ts").matchAll(/type: "(\w+)"/g)].map((m) => m[1]));
    const withShape = new Set(["Lit", "Unary", "Array", "Regex", "New"]);   // admitted in one shape only: the rows below try the others
    let n = 0;
    for (const k of kinds) {
        if (withShape.has(k)) continue;
        n++;
        const tree = { type: "Program", body: [{ type: "VarDecl", kind: "const", name: "X", init: { type: k } }, { type: "ExprStmt", expr: { type: "Arrow", params: ["c"], body: { type: "ExprBody", expr: { type: "Lit", value: true } } } }] };
        assert.throws(() => checkPolicyTree(tree), PolicyLanguageError, `${k} as a top-level initialiser`);
    }
    assert.ok(n >= 15, `kinds tried: ${n}`);
    // The kinds with an admitted shape, bare (no content) and in every shape that is not it.
    for (const k of ["Lit", "Unary", "Array", "New"]) {
        const tree = { type: "Program", body: [{ type: "VarDecl", kind: "const", name: "X", init: { type: k } }, { type: "ExprStmt", expr: { type: "Arrow", params: ["c"], body: { type: "ExprBody", expr: { type: "Lit", value: true } } } }] };
        assert.throws(() => checkPolicyTree(tree), PolicyLanguageError, `a bare ${k}`);
    }
});

const TOP_REFUSED = [
    ["an arrow", "const F = (x) => x; (c) => F(1)", "helper function"],
    ["a function", "const F = function (x) { return x; }; (c) => F(1)", "a `function` is not in the policy language"],
    ["an object", "const O = { a: 1 }; (c) => O.a === 1", "bound to a literal"],
    ["a template", "const T = `x`; (c) => T === c.host", "bound to a literal"],
    ["a call", "const C = [].concat([]); (c) => C.length === 0", "bound to a literal"],
    ["a member read", "const M = [\"a\"].length; (c) => M === 1", "bound to a literal"],
    ["another name", 'const A = "a"; const B = A; (c) => B === c.host', "bound to a literal"],
    ["new Map", "const M = new Map(); (c) => M.size === 0", "bound to a literal"],
    ["new RegExp", 'const R = new RegExp("a"); (c) => R.test(c.host)', "bound to a literal"],
    ["new Set of a non-literal", "const S = new Set(c0); (c) => S.has(c.host)", "bound to a literal"],
    ["new Set of numbers", "const S = new Set([1, 2]); (c) => S.has(c.argv.length)", "bound to a literal"],
    ["an array holding a number", "const L = [1]; (c) => L.includes(c.argv.length)", "bound to a literal"],
    ["an array holding a name", 'const A = "a"; const L = [A]; (c) => L.includes(c.host)', "bound to a literal"],
    ["a spread array", 'const A = ["a"]; const L = [...A]; (c) => L.includes(c.host)', "bound to a literal"],
    ["a unary", "const U = !true; (c) => U", "bound to a literal"],
    ["a binary", 'const B = "a" + "b"; (c) => c.host === B', "bound to a literal"],
    ["a conditional", 'const C = true ? "a" : "b"; (c) => c.host === C', "bound to a literal"],
    ["null", "const N = null; (c) => c.host === N", "bound to a literal"],
    ["undefined", "const U = undefined; (c) => c.host === U", "bound to a literal"],
    ["an assignment", "const A = (B = 1); (c) => true", "bound to a literal"],
    ["an await", "const A = await 1; (c) => true", "bound to a literal"],
    ["a let", 'let H = "a"; (c) => c.host === H', "helper function or a second statement"],
    ["a destructuring", 'const { a } = { a: 1 }; (c) => a === 1', "helper function or a second statement"],
    ["a const after the function", '(c) => true; const H = "a";', "second statement"],
];
for (const [name, src, fragment] of TOP_REFUSED) {
    test(`refused top-level const: ${name}`, () => {
        const line = checkPolicySource(src);
        assert.ok(line, `${src} must be refused`);
        assert.ok(line.includes(fragment), `${name}: ${line}`);
    });
}

// --- an inner binding may not reuse a top-level const name ---

for (const [name, src] of [
    ["a body const", 'const H = "a"; (c) => { const H = "b"; return c.host === H; }'],
    ["a for…of variable", 'const H = "a"; (c) => { for (const H of c.argv) if (H === "x") return true; return false; }'],
    ["an arrow parameter", 'const H = "a"; (c) => c.argv.some((H) => H === "x")'],
    ["the policy's own parameter", 'const c = "a"; (c) => true'],
    ["a second arrow parameter", 'const I = "a"; (c) => c.argv.some((a, I) => a === "x")'],
    ["the same top-level name twice", 'const H = "a"; const H = "b"; (c) => c.host === H'],
]) test(`shadowing a top-level const is refused: ${name}`, () => {
    const line = checkPolicySource(src);
    assert.match(line ?? "", /^`\w+` is already a top-level `const`: give the inner binding another name$/, src);
});

test("a name that is not a top-level const may be reused freely", () => {
    assert.equal(checkPolicySource('const H = "a"; (c) => c.argv.some((a) => a === H) && c.argv.every((a) => a !== "z")'), undefined);
});

// --- same-type <= and >= ---

for (const [name, src, want] of [
    ["<= on numbers, equal", "(c) => c.argv.length <= 3", "allow"],
    ["<= on numbers, less", "(c) => c.argv.length <= 4", "allow"],
    ["<= on numbers, greater", "(c) => c.argv.length <= 2", undefined],
    [">= on numbers, equal", "(c) => c.argv.length >= 3", "allow"],
    [">= on numbers, greater", "(c) => c.argv.length >= 2", "allow"],
    [">= on numbers, less", "(c) => c.argv.length >= 4", undefined],
    ["<= on strings", '(c) => c.host <= "b"', "allow"],
    [">= on strings", '(c) => c.host >= "a"', "allow"],
]) test(`admitted: ${name}`, () => {
    assert.equal(checkPolicySource(src), undefined, src);
    const r = answer(src);
    assert.equal(r.broken, undefined, r.broken);
    assert.equal(r.decision, want, src);
});

for (const [name, src] of [
    ["<= number against string", '(c) => c.argv.length <= "3"'],
    [">= string against number", "(c) => c.host >= 3"],
    ["<= string against number", "(c) => c.host <= 3"],
    [">= number against boolean", "(c) => c.argv.length >= true"],
]) test(`refused (at run time, as < and > are): ${name}`, () => {
    assert.equal(checkPolicySource(src), undefined, "the walk admits the operator");
    const r = answer(src);
    assert.equal(r.decision, undefined);
    assert.match(r.broken ?? "", /coerces/, src);
    assert.match(evalPolicy(src.replace(/<=|>=/, (m) => m[0]), FACTS, "allow").broken ?? "", /coerces/, "and so is the bare < or >");
});
