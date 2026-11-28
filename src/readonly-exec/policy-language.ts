// policy-language.ts — the policy language: a whitelist walk over the dialect's parse tree, run when a policy is saved and loaded.

// docs/spec/POLICIES.md, "Admitted" and "Refused" (ruling 109). A policy is written in a smaller language than the dialect
// it runs in: `(c) => <expression>`, or a block of leading `const` bindings and `for…of` statements ending in one `return`.
// There is no second parser: the dialect's Parser builds the tree and this walk NAMES the node kinds it admits, so a kind it
// has never heard of (one a later parser change adds) is refused, never admitted by omission. Every refusal is ONE line
// that names the rewrite; a model writing a policy reads it, so each says what to write instead.

import type { Node } from "./parser";

/** A source outside the language: carries the one line that names the rewrite. */
export class PolicyLanguageError extends Error {}

/** The prefix every refusal line shares, so a reader (the policy page, a card) can tell it from a runtime break. */
export const LANGUAGE_MARK = "not in the policy language";

const refuse = (msg: string): never => { throw new PolicyLanguageError(msg); };

/** What a name in scope is: plain data, or a `Set` (read with `.has` and `.size` only). */
type Kind = "value" | "set" | "regex";
type Scope = ReadonlyMap<string, Kind>;

const METHODS = ".some, .every, .includes, .startsWith, .endsWith, .slice, .join, .test (on a regex literal), .has, .uses";

/** The methods that take plain expression arguments. */
const PLAIN_METHODS: ReadonlySet<string> = new Set(["includes", "startsWith", "endsWith", "slice", "join", "has", "uses"]);

/** What a named JS global is refused with, where the rewrite is not the generic one. */
const GLOBAL_LINES: Readonly<Record<string, string>> = {
    JSON: "`JSON` is " + LANGUAGE_MARK + ": the facts are already values on `c`; read them there",
    Map: "`Map` is " + LANGUAGE_MARK + ": use `new Set([...])` read with `.has`, or an array's `.includes`",
    Math: "`Math` is " + LANGUAGE_MARK + ": compare with `<`, `>` and `===`",
    Object: "`Object` is " + LANGUAGE_MARK + ": read the field you want on `c`",
    Array: "`Array` is " + LANGUAGE_MARK + ": the facts are already arrays; read `.length`, `.some` and `.every`",
    String: "`String` is " + LANGUAGE_MARK + ": compare the fact as it is, with `===`",
    Number: "`Number` is " + LANGUAGE_MARK + ": compare the fact as it is, with `===`, `<` and `>`",
    Boolean: "`Boolean` is " + LANGUAGE_MARK + ": compare with `===`, or use `!` for a truth test",
    Date: "`Date` is " + LANGUAGE_MARK + ": the clock is not a fact of the call",
    RegExp: "`RegExp` is " + LANGUAGE_MARK + ": write a regex literal and call `.test` on it",
    parseInt: "`parseInt` is " + LANGUAGE_MARK + ": compare the fact as it is, with `===`, `<` and `>`",
    parseFloat: "`parseFloat` is " + LANGUAGE_MARK + ": compare the fact as it is, with `===`, `<` and `>`",
    isNaN: "`isNaN` is " + LANGUAGE_MARK + ": compare the fact with `===`",
    isFinite: "`isFinite` is " + LANGUAGE_MARK + ": compare the fact with `<` and `>`",
    undefined: "`undefined` is " + LANGUAGE_MARK + ": a fact the call lacks is refused when read, so there is nothing to compare; read the field and compare its value",
};

/** What a method outside the language is refused with, where the rewrite is specific. */
const METHOD_LINES: Readonly<Record<string, string>> = {
    sort: "`.sort` is " + LANGUAGE_MARK + ": a policy reads the facts in the order given; use `.some` or `.every`",
    reduce: "`.reduce` is " + LANGUAGE_MARK + ": there is no accumulator; use `.some` or `.every`, or a `for…of` with `if (…) return …`",
    map: "`.map` is " + LANGUAGE_MARK + ": a policy builds no new list; use `.some` or `.every`",
    filter: "`.filter` is " + LANGUAGE_MARK + ": use `.some` or `.every` over the same condition",
    find: "`.find` is " + LANGUAGE_MARK + ": use `.some` with the same condition",
    forEach: "`.forEach` is " + LANGUAGE_MARK + ": use `for (const x of xs) if (…) return …;` or `.some`",
    push: "`.push` is " + LANGUAGE_MARK + ": a policy changes nothing; use `.some` or `.every`, or `for (const x of xs)` with `if (…) return …;`",
    add: "`.add` is " + LANGUAGE_MARK + ": a `Set` is read with `.has` and `.size` only; list its members in `new Set([...])`",
    delete: "`.delete` is " + LANGUAGE_MARK + ": a `Set` is read with `.has` and `.size` only; list the members you want in `new Set([...])`",
    clear: "`.clear` is " + LANGUAGE_MARK + ": a `Set` is read with `.has` and `.size` only; list the members you want in `new Set([...])`",
    set: "`.set` is " + LANGUAGE_MARK + ": a policy changes nothing; use `.some` or `.every`, or `for (const x of xs)` with `if (…) return …;`",
    match: "`.match` is " + LANGUAGE_MARK + ": ask a regex literal, `/…/.test(x)`",
    replace: "`.replace` is " + LANGUAGE_MARK + ": a policy builds no new text; test the original with `.includes` or a regex literal's `.test`",
    split: "`.split` is " + LANGUAGE_MARK + ": a policy builds no new list; test the text with `.includes`, `.startsWith` or a regex literal's `.test`",
    toLowerCase: "`.toLowerCase` is " + LANGUAGE_MARK + ": write the regex literal with the `i` flag, `/…/i.test(x)`",
    toUpperCase: "`.toUpperCase` is " + LANGUAGE_MARK + ": write the regex literal with the `i` flag, `/…/i.test(x)`",
    toLocaleLowerCase: "`.toLocaleLowerCase` is " + LANGUAGE_MARK + ": it depends on the locale; write the regex literal with the `i` flag, `/…/i.test(x)`",
    toLocaleUpperCase: "`.toLocaleUpperCase` is " + LANGUAGE_MARK + ": it depends on the locale; write the regex literal with the `i` flag, `/…/i.test(x)`",
    localeCompare: "`.localeCompare` is " + LANGUAGE_MARK + ": it depends on the locale; compare with `===`, `<` and `>`",
    toLocaleString: "`.toLocaleString` is " + LANGUAGE_MARK + ": it depends on the locale; compare the fact as it is",
    exec: "`.exec` is " + LANGUAGE_MARK + ": ask a regex literal, `/…/.test(x)`",
    append: "`.append` is " + LANGUAGE_MARK + ": a policy changes nothing and builds nothing to append to; compare the fact with `===`, `.includes`, `.startsWith` or `.endsWith`",
    get: "`.get` is " + LANGUAGE_MARK + ": read the field itself, `c.field`",
    toString: "`.toString` is " + LANGUAGE_MARK + ": compare the fact as it is, with `===`",
    trim: "`.trim` is " + LANGUAGE_MARK + ": compare the fact as it is, or use a regex literal's `.test`",
    indexOf: "`.indexOf` is " + LANGUAGE_MARK + ": use `.includes`, or `.startsWith` for a prefix",
    concat: "`.concat` is " + LANGUAGE_MARK + ": a policy builds no new list; test each list with its own `.includes`",
};

/** What a policy written with the `function` keyword is refused with. */
const FUNCTION_LINE_TOKEN = "a `function` is " + LANGUAGE_MARK + ": write the policy as `(c) => <expression>`";

/** What a keyword the parser cannot build a node for is refused with, keyed by the keyword. */
const TOKEN_LINES: Readonly<Record<string, string>> = {
    throw: "`throw` is " + LANGUAGE_MARK + ": nothing is caught: a policy that fails is broken and the call asks; fold the condition into the one `return`",
    async: "`async` is " + LANGUAGE_MARK + ": a policy answers at once from the facts; write `(c) => <expression>`",
    class: "`class` is " + LANGUAGE_MARK + ": a policy is the one function `(c) => <expression>`",
    switch: "`switch` is " + LANGUAGE_MARK + ": use `a ? b : c`, or `||` over `===` tests",
    case: "`case` is " + LANGUAGE_MARK + ": use `a ? b : c`, or `||` over `===` tests",
    delete: "`delete` is " + LANGUAGE_MARK + ": a policy changes nothing; leave the field out of the comparison",
    void: "`void` is " + LANGUAGE_MARK + ": write the expression itself",
    yield: "`yield` is " + LANGUAGE_MARK + ": a policy is a plain function that answers once",
    import: "`import` is " + LANGUAGE_MARK + ": a policy reads only the call's facts, `c`",
    export: "`export` is " + LANGUAGE_MARK + ": a policy is the one function `(c) => <expression>`",
    with: "`with` is " + LANGUAGE_MARK + ": read the fields as `c.field`",
    function: FUNCTION_LINE_TOKEN,
    debugger: "`debugger` is " + LANGUAGE_MARK + ": remove it",
    break: "`break` is " + LANGUAGE_MARK + ": a `for…of` body is `if (<expression>) return <expression>;`, which already leaves the loop",
    continue: "`continue` is " + LANGUAGE_MARK + ": a `for…of` body is `if (<expression>) return <expression>;`; the iteration moves on by itself",
};

/**
 * A line for a source the parser could not read or whose tree hides a keyword, from its tokens: a keyword in {@link TOKEN_LINES}
 * (not after a `.`), or a classic `for (const i = 0; …)`. The parser's own messages say what it could not read, not what to
 * write; this names the rewrite. Undefined when nothing here applies. With `parsed` the source did parse, so only `async`,
 * which the parser skips, is looked for.
 */
export function tokenRefusal(toks: { t: string; v: string }[], parsed: boolean): string | undefined {
    for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        if (t.t !== "name" || toks[i - 1]?.v === ".") continue;
        if (t.v === "async") return toks[i + 1]?.v === "function" ? TOKEN_LINES.function : TOKEN_LINES.async;
        if (parsed) continue;
        if (TOKEN_LINES[t.v]) return TOKEN_LINES[t.v];
        if (t.v === "for" && toks[i + 1]?.v === "(") {
            const kw = toks[i + 2], after = toks[i + 4];
            if (kw?.t === "name" && ["const", "let", "var"].includes(kw.v) && after && after.v !== "of" && after.v !== "in")
                return "the classic `for` is " + LANGUAGE_MARK + ": loop with `for (const x of xs)`";
            if (toks[i + 2]?.v === ";") return "the classic `for` is " + LANGUAGE_MARK + ": loop with `for (const x of xs)`";
            if (after?.v === "in") return "`for…in` is " + LANGUAGE_MARK + ": loop with `for (const x of xs)` and read the fields off `x`";
        }
    }
    return undefined;
}

/** The URL members a policy never reads: they are objects or methods, not strings. */
const NOT_URL_STRING = "`searchParams`";

/** Whether a literal is a value the language has: a string, a number or a boolean. */
const isLiteralValue = (v: unknown): boolean => typeof v === "string" || typeof v === "number" || typeof v === "boolean";

/**
 * Check one policy tree against the language, throwing {@link PolicyLanguageError} (one line naming the rewrite) at the
 * first form outside it, in source order. The walk names the node kinds it admits; every other kind is refused.
 * @param ast the `Program` node the dialect's Parser built
 */
export function checkPolicyTree(ast: Node): void {
    const fn = findFunctionKeyword(ast);
    if (fn) refuse(FUNCTION_LINE_TOKEN);
    const body: Node[] | undefined = ast?.type === "Program" && Array.isArray(ast.body) ? ast.body : undefined;
    const top = body?.at(-1);
    const lead: Node[] = body ? body.slice(0, -1) : [];
    const isFn = top?.type === "ExprStmt" && top.expr?.type === "Arrow";
    if (!body || !body.length || (lead.length && !isFn)) {
        if (lead.length && lead.every((x) => x?.type === "VarDecl" && x.kind === "const" && !x.pattern && x.init?.type !== "Arrow"))
            refuse(CONST_OUTSIDE);
        refuse("a helper function or a second statement is " + LANGUAGE_MARK + ": a policy is the one function `(c) => <expression>`, optionally after top-level `const`s bound to literals; inline the helper's expression where it is used");
    }
    if (!isFn)
        return refuse("a policy is a function of the call, " + LANGUAGE_MARK + " in any other shape: write `(c) => <expression>`");
    const scope = new Map<string, Kind>();
    TOP_NAMES = new Set();
    try {
        for (const d of lead) {
            const ok = d?.type === "VarDecl" && d.kind === "const" && !d.pattern;
            if (!ok || d.init?.type === "Arrow") refuse("a helper function or a second statement is " + LANGUAGE_MARK + ": a policy is the one function `(c) => <expression>`, optionally after top-level `const`s bound to literals; inline the helper's expression where it is used");
            const kind = topLiteral(d.init);
            if (kind === undefined) refuse(CONST_OUTSIDE);
            if (TOP_NAMES.has(d.name)) refuse(`\`${d.name}\` is already a top-level \`const\`: give the inner binding another name`);
            TOP_NAMES.add(d.name);
            scope.set(d.name, kind!);
        }
        arrowRoot(top.expr, scope);
    } finally { TOP_NAMES = new Set(); }
}

/** The first Arrow node the parser marked as written with the `function` keyword, anywhere in the tree. */
function findFunctionKeyword(n: unknown): boolean {
    if (n === null || typeof n !== "object") return false;
    if (Array.isArray(n)) return n.some(findFunctionKeyword);
    if ((n as Node).type === "Arrow" && (n as Node).fromFunction === true) return true;
    return Object.values(n).some(findFunctionKeyword);
}

/** The names bound by top-level `const`s of the policy being walked: an inner binding may not reuse one. */
// state: plumbing — the walk is synchronous and resets it in a finally, so nothing outlives one check.
let TOP_NAMES: Set<string> = new Set();

const CONST_OUTSIDE = "a `const` outside the function is " + LANGUAGE_MARK + " unless it is bound to a literal (a string, number, boolean, array of strings, regex literal or `new Set([...])`): move it inside, `(c) => { const NAME = …; return <expression>; }`";

/** What a top-level `const` initialiser binds, or undefined when it is not one of the literal kinds. */
function topLiteral(init: Node): Kind | undefined {
    switch (init?.type) {
        case "Lit": return isLiteralValue(init.value) ? "value" : undefined;
        case "Unary": return init.op === "-" && init.arg?.type === "Lit" && typeof init.arg.value === "number" ? "value" : undefined;
        case "Array": return Array.isArray(init.elements) && init.elements.every((e: Node) => e?.type === "Lit" && typeof e.value === "string") ? "value" : undefined;
        case "Regex": return "regex";
        case "New": return init.ctor === "Set" && init.args?.length === 1 && init.args[0]?.type === "Array" && Array.isArray(init.args[0].elements)
            && init.args[0].elements.every((e: Node) => e?.type === "Lit" && typeof e.value === "string") ? "set" : undefined;
        default: return undefined;
    }
}

/** Refuse an inner binding that reuses a top-level `const` name. */
function noShadow(name: string): void {
    if (TOP_NAMES.has(name)) refuse(`\`${name}\` is already a top-level \`const\`: give the inner binding another name`);
}

/** The policy's own function: one plain parameter, then an expression or a block of `const`/`for…of` ending in a `return`. */
function arrowRoot(fn: Node, top: Scope): void {
    if (fn.params.length !== 1 || typeof fn.params[0] !== "string")
        refuse("a policy takes exactly one plain parameter, " + LANGUAGE_MARK + " otherwise: write `(c) => <expression>` and read fields as `c.field`");
    noShadow(fn.params[0]);
    const scope = new Map<string, Kind>(top);
    scope.set(fn.params[0], "value");
    const body = fn.body;
    if (body?.type === "ExprBody") { expr(body.expr, scope); return; }
    if (body?.type !== "Block") return refuse("the body of a policy is " + LANGUAGE_MARK + " in this shape: write an expression, or a block ending in one `return <expression>`");
    const stmts: Node[] = body.body;
    let sc: Scope = scope;
    for (let i = 0; i < stmts.length; i++) {
        const s = stmts[i];
        if (s.type === "Return") {
            if (i !== stmts.length - 1) refuse("a statement after `return` is " + LANGUAGE_MARK + ": end the block with the one `return <expression>`");
            expr(s.arg, sc, true);
            return;
        }
        sc = statement(s, sc);
    }
    refuse("a policy block without a final `return <expression>` is " + LANGUAGE_MARK + ": end it with one `return <expression>` (its value is true or false)");
}

/** One leading statement of the policy's block: a `const` binding or a `for…of`. Returns the scope after it. */
function statement(s: Node, scope: Scope): Scope {
    switch (s.type) {
        case "VarDecl": {
            if (s.kind !== "const") return refuse(`\`${s.kind}\` is ${LANGUAGE_MARK}: bind with \`const\``);
            if (s.pattern) return refuse("destructuring is " + LANGUAGE_MARK + ": bind the value, then read its fields (`const x = c.field;`)");
            noShadow(s.name);
            const next = new Map(scope);
            next.set(s.name, bind(s.init, scope));
            return next;
        }
        case "ForOf": return forOf(s, scope);
        case "If": return refuse("`if` is " + LANGUAGE_MARK + " in the policy's block: fold the tests into the one `return` with `&&`, `||` or `a ? b : c`, or put `if (…) return …;` inside a `for (const x of xs)` body");
        case "ExprStmt": {
            const e = s.expr;
            if (e?.type === "Assign" || e?.type === "Update") return refuse("assignment is " + LANGUAGE_MARK + ": a policy changes nothing; bind a new `const` instead");
            if (e?.type === "Ident" && TOKEN_LINES[e.name]) return refuse(TOKEN_LINES[e.name]);
            if (e?.type === "Call") call(e, scope);   // names the method (a Set's `.add`, `.push`) when it is not one of the listed
            return refuse("a statement that only computes is " + LANGUAGE_MARK + ": a policy block holds `const` bindings, `for…of` and one `return`");
        }
        case "Try": return refuse("`try`/`catch` is " + LANGUAGE_MARK + ": nothing is caught: a policy that fails is broken and the call asks; fold the condition into the one `return`");
        default: return refuse(`${statementName(s)} is ${LANGUAGE_MARK}: a policy block holds \`const\` bindings, \`for (const x of xs)\` and one \`return <expression>\``);
    }
}

/** How a statement kind is spoken of in a refusal. */
function statementName(s: Node): string {
    switch (s.type) {
        case "Try": return "`try`/`catch`";
        case "While": return "`while`";
        case "DoWhile": return "`do…while`";
        case "Block": return "a bare block";
        case "Return": return "`return`";
        case "ExprStmt": return "a statement that only computes";
        default: return `a \`${String(s.type)}\` statement`;
    }
}

/** What an initialiser binds: a plain value, or a `Set` (the only place a bare `new Set([...])` may stand). */
function bind(init: Node, scope: Scope): Kind {
    if (init?.type === "New") { newSet(init, scope); return "set"; }
    expr(init, scope);
    return "value";
}

/** `new Set([...])`: the one constructor, over an array literal of strings. */
function newSet(n: Node, scope: Scope): void {
    if (n.ctor === "URL")
        refuse("`new URL` is not built yet in the policy language: take the host from `c.host` or `c.url`, and test it with `.startsWith`, `.includes` or a regex literal's `.test`");
    if (n.ctor === "RegExp") refuse("`new RegExp` is " + LANGUAGE_MARK + ": write a regex literal, `/…/.test(x)`");
    if (n.ctor === "Map") refuse(GLOBAL_LINES.Map);
    if (n.ctor !== "Set") refuse(`\`new ${n.ctor}\` is ${LANGUAGE_MARK}: the only constructor is \`new Set([...])\``);
    if (n.args.length !== 1 || n.args[0]?.type !== "Array")
        refuse("`new Set` is " + LANGUAGE_MARK + " in this shape: pass one array literal of strings, `new Set([\"a\", \"b\"])`");
    stringArray(n.args[0], scope);
}

/** An array literal of string literals. */
function stringArray(n: Node, _scope: Scope): void {
    for (const e of n.elements) {
        if (e?.type === "Spread") refuse("a spread is " + LANGUAGE_MARK + ": list the members out in the array literal");
        if (e?.type !== "Lit" || typeof e.value !== "string") refuse("an array in a policy is " + LANGUAGE_MARK + " unless it lists strings: write the members as string literals");
    }
}

/** `for (const x of xs) <body>`: the body holds only `if (<expression>) return <expression>;` and nested `for…of`. */
function forOf(s: Node, scope: Scope): Scope {
    if (s.kind !== "const") refuse(`\`${s.kind}\` is ${LANGUAGE_MARK}: loop with \`for (const x of xs)\``);
    if (s.pattern) refuse("destructuring is " + LANGUAGE_MARK + ": loop with `for (const x of xs)` and read the fields off `x`");
    expr(s.iter, scope);
    noShadow(s.name);
    const inner = new Map(scope);
    inner.set(s.name, "value");
    const stmts: Node[] = s.body?.type === "Block" ? s.body.body : [s.body];
    if (!stmts.length) refuse("an empty `for…of` body is " + LANGUAGE_MARK + ": it holds `if (<expression>) return <expression>;`");
    for (const st of stmts) loopStatement(st, inner);
    return scope;
}

/** One statement of a `for…of` body. */
function loopStatement(st: Node, scope: Scope): void {
    if (st.type === "ForOf") { forOf(st, scope); return; }
    if (st.type === "If") {
        if (st.alt) refuse("`else` is " + LANGUAGE_MARK + ": a `for…of` body is `if (<expression>) return <expression>;`, one after another");
        expr(st.test, scope);
        const r = st.cons?.type === "Block" && st.cons.body.length === 1 ? st.cons.body[0] : st.cons;
        if (r?.type !== "Return") refuse("an `if` in a `for…of` body is " + LANGUAGE_MARK + " unless it is `if (<expression>) return <expression>;`");
        expr(r.arg, scope, true);
        return;
    }
    if (st.type === "VarDecl") refuse("a binding inside a `for…of` body is " + LANGUAGE_MARK + ": bind it before the loop, or read `x.field` where it is used");
    refuse(`${st.type === "Return" ? "a bare `return`" : statementName(st)} in a \`for…of\` body is ${LANGUAGE_MARK}: the body holds \`if (<expression>) return <expression>;\` and nested \`for…of\``);
}

/** Which operators a policy has, with the line a refused one gets. */
const BINARY_OK: ReadonlySet<string> = new Set(["===", "!==", "<", ">", "<=", ">="]);

/** The line for a binary operator outside the language. */
function binaryLine(op: string): string {
    if (op === "==" || op === "!=") return `not allowed in a policy: ${op} coerces; compare with ${op}=`;
    if (op === "??") return "`??` is " + LANGUAGE_MARK + ": a fact is never missing (reading one the call lacks is refused); use `||` or a ternary";
    if (op === "in" || op === "instanceof") return `\`${op}\` is ${LANGUAGE_MARK}: read the field on \`c\``;
    return `\`${op}\` is ${LANGUAGE_MARK}: a policy compares facts and builds no new values; use \`.includes\`, \`.startsWith\`, \`.slice\` or \`.join\` on the fact itself`;
}

/** The names a loop or an arrow parameter binds, checked to be plain. */
function plainParams(params: unknown[]): string[] {
    const out: string[] = [];
    for (const p of params) {
        if (typeof p !== "string") return refuse("destructuring is " + LANGUAGE_MARK + ": name the parameter and read the fields off it");
        out.push(p);
    }
    return out;
}

/** An expression of the language. `value` marks a position that holds the policy's answer (only for the message of a `Set`). */
function expr(n: Node, scope: Scope, _answer = false): void {
    if (n === null || typeof n !== "object") return refuse("an empty expression is " + LANGUAGE_MARK + ": write `true` or `false`, or a condition");
    switch (n.type) {
        case "Lit":
            if (isLiteralValue(n.value)) return;
            if (n.value === null) return refuse("`null` is " + LANGUAGE_MARK + ": a fact that is `null` is unknown and is handled before the policy answers; compare with `=== true` or `=== false`");
            return refuse("`undefined` is " + LANGUAGE_MARK + ": a fact the call lacks is refused when read, so there is nothing to compare; read the field and compare its value");
        case "Ident": {
            const kind = scope.get(n.name);
            if (kind === undefined) return refuse(GLOBAL_LINES[n.name] ?? `\`${n.name}\` is ${LANGUAGE_MARK}: a policy names only its parameter, its own \`const\`s and its loop or arrow parameters; read the fact as \`c.field\``);
            if (kind === "set") refuse("a `Set` is " + LANGUAGE_MARK + " as a value: read it with `.has(x)` and `.size` only");
            if (kind === "regex") refuse("a regex `const` is " + LANGUAGE_MARK + " except as `NAME.test(x)`: call `.test` on it where it is used, do not pass it on");
            return;
        }
        case "Array":
            return stringArray(n, scope);
        case "Regex":
            return refuse("a regex literal is " + LANGUAGE_MARK + " except as `/…/.test(x)`: call `.test` on it where it is written, do not bind or pass it");
        case "Unary":
            if (n.op === "!") return expr(n.arg, scope);
            if (n.op === "-" && n.arg?.type === "Lit" && typeof n.arg.value === "number") return;
            return refuse(n.op === "typeof" ? "`typeof` is " + LANGUAGE_MARK + ": compare the fact with `===` against a literal of the type you expect"
                : `unary \`${n.op}\` is ${LANGUAGE_MARK}: a policy converts nothing; use \`!\`, or compare with \`===\``);
        case "Binary":
            if (!BINARY_OK.has(n.op)) return refuse(binaryLine(n.op));
            expr(n.left, scope); expr(n.right, scope);
            return;
        case "Logical":
            if (n.op === "&&" || n.op === "||") { expr(n.left, scope); expr(n.right, scope); return; }
            return refuse(binaryLine(n.op));
        case "Cond":
            expr(n.cond, scope); expr(n.cons, scope); expr(n.alt, scope);
            return;
        case "Member":
            return member(n, scope);
        case "Call":
            return call(n, scope);
        case "New":
            return refuse(n.ctor === "Set" ? "`new Set` is " + LANGUAGE_MARK + " here: bind it with `const s = new Set([...]);` and read `s.has(x)`, or read it where it stands, `new Set([...]).has(x)`"
                : newSetRefusal(n));
        case "Arrow":
            return refuse("an arrow function is " + LANGUAGE_MARK + " except as the argument of `.some` or `.every`: inline the expression, or write `for (const x of xs) if (…) return …;`");
        case "Assign": case "Update":
            return refuse("assignment is " + LANGUAGE_MARK + ": a policy changes nothing; bind a new `const` instead");
        case "Template":
            return refuse("a template literal is " + LANGUAGE_MARK + ": a policy builds no new text; compare the fact with `===`, `.includes`, `.startsWith` or `.endsWith`");
        case "Object":
            return refuse("an object literal is " + LANGUAGE_MARK + ": a policy builds no new data; read the fields on `c`");
        case "Spread":
            return refuse("a spread is " + LANGUAGE_MARK + ": a policy builds no new lists; use `.includes`, `.some` or `.every`");
        case "Await":
            return refuse("`await` and `async` are " + LANGUAGE_MARK + ": a policy answers at once from the facts");
        default:
            // A kind this walk has never heard of: refused, never admitted by omission.
            return refuse(`a \`${String(n.type)}\` expression is ${LANGUAGE_MARK}: the forms are literals, \`c\` reads, comparisons, \`&&\`, \`||\`, \`!\`, the ternary and the listed methods (${METHODS})`);
    }
}

/** The line for a `new X` that is not a `Set` in a position that takes one. */
function newSetRefusal(n: Node): string {
    try { newSet(n, new Map()); } catch (e) { if (e instanceof PolicyLanguageError) return e.message; throw e; }
    return `\`new ${n.ctor}\` is ${LANGUAGE_MARK}`;
}

/** A property read: `c.x`, `x.length`, an index `x[i]`, a Set's `.size`. */
function member(n: Node, scope: Scope): void {
    if (n.optional) refuse("`?.` is " + LANGUAGE_MARK + ": the facts a call has are always there; read them with `.`");
    if (n.computed) { expr(n.obj, scope); expr(n.prop, scope); return; }
    if (n.prop === "searchParams") refuse(`${NOT_URL_STRING} is ${LANGUAGE_MARK}: a policy reads a URL's string properties, or the call's own fields`);
    if (n.obj?.type === "New") { newSet(n.obj, scope); if (n.prop !== "size") refuse("a `Set` is " + LANGUAGE_MARK + " read any way but `.has(x)` and `.size`"); return; }
    if (n.obj?.type === "Ident" && scope.get(n.obj.name) === "set") {
        if (n.prop !== "size") refuse(`\`.${n.prop}\` on a \`Set\` is ${LANGUAGE_MARK}: a \`Set\` is read with \`.has(x)\` and \`.size\` only`);
        return;
    }
    expr(n.obj, scope);
}

/** A call: only the listed methods, each with the receiver and arguments it is admitted with. */
function call(n: Node, scope: Scope): void {
    const f = n.callee;
    if (n.optional) refuse("`?.` is " + LANGUAGE_MARK + ": the facts a call has are always there; call the method with `.`");
    if (f?.type === "Arrow") refuse("an arrow function is " + LANGUAGE_MARK + " except as the argument of `.some` or `.every`: inline the expression, do not call a function");
    if (f?.type !== "Member" || f.computed || f.optional) {
        if (f?.type === "Ident") refuse(`calling \`${f.name}(…)\` is ${LANGUAGE_MARK}: a helper function or a global; inline the expression, or use one of the methods (${METHODS})`);
        return refuse("a call is " + LANGUAGE_MARK + " except a listed method on a value: " + METHODS);
    }
    const m: string = f.prop;
    for (const a of n.args) if (a?.type === "Spread") refuse("a spread is " + LANGUAGE_MARK + ": pass the arguments out");
    if (m === "some" || m === "every") {
        expr(f.obj, scope);
        const a = n.args[0];
        if (n.args.length !== 1 || a?.type !== "Arrow") refuse(`\`.${m}\` is ${LANGUAGE_MARK} without an inline arrow: write \`.${m}((x) => <expression>)\``);
        const names = plainParams(a.params);
        names.forEach(noShadow);
        if (names.length < 1 || names.length > 2) refuse(`the arrow of \`.${m}\` is ${LANGUAGE_MARK} with ${names.length} parameters: write \`(x) => <expression>\``);
        if (a.body?.type !== "ExprBody") refuse(`the arrow of \`.${m}\` is ${LANGUAGE_MARK} with a block body: write \`(x) => <expression>\``);
        const inner = new Map(scope);
        for (const p of names) inner.set(p, "value");
        expr(a.body.expr, inner);
        return;
    }
    if (f.type === "Member" && f.obj?.type === "New" && m !== "has") expr(f.obj, scope);   // names the constructor
    if (m === "test") {
        if (f.obj?.type === "Ident" && scope.get(f.obj.name) === "regex") { /* a top-level regex const */ }
        else if (f.obj?.type !== "Regex") refuse("`.test` is " + LANGUAGE_MARK + " on anything but a regex literal: write `/…/.test(x)`");
        if (n.args.length !== 1) refuse("`.test` takes one argument: `/…/.test(x)`");
        n.args.forEach((a: Node) => expr(a, scope));
        return;
    }
    if (PLAIN_METHODS.has(m)) {
        if (m === "has" && f.obj?.type === "New") newSet(f.obj, scope);
        else if (m === "has" && f.obj?.type === "Ident" && scope.get(f.obj.name) === "set") { /* a Set read */ }
        else expr(f.obj, scope);
        for (const a of n.args) {
            if (a?.type === "Arrow") refuse("an arrow function is " + LANGUAGE_MARK + " except as the argument of `.some` or `.every`: inline the expression");
            expr(a, scope);
        }
        return;
    }
    if (f.obj?.type === "Ident" && !scope.has(f.obj.name) && GLOBAL_LINES[f.obj.name]) refuse(GLOBAL_LINES[f.obj.name]);
    refuse(METHOD_LINES[m] ?? `\`.${m}\` is ${LANGUAGE_MARK}: the methods are ${METHODS}`);
}
