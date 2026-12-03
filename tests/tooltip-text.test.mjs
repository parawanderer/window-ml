// tooltip-text.test.mjs — every tooltip's text is ours or drawn as text (ruling 160): an enumeration of every call, not a sample.
//
// `cursorTipOn(string)` and `<TipText md=…>` render markdown, so a link in their text is a live link in the tip. Our own
// words may use it; text from outside (a page, a model, a tool or a server, a file's or a site's name, a label someone
// typed) goes through `cursorTipPlain` or in a node. This reads every call in src/ with the compiler's parser and holds
// each argument to: a literal, a ternary of literals, a JSX node, a call to a helper that returns a node, or an entry
// on a NAMED list below with its reason. A new site that is none of these fails here until it is drawn as text or
// named. The same holds for `mdInline` outside the tip itself: each file that calls it is named, with how many calls.

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ts = createRequire(import.meta.url)("@ts-morph/common").ts;

/** Helpers that return a JSX node, so what they are given is drawn as text. */
const NODE_HELPERS = new Set(["paneTip", "memberTip"]);

/** Arguments that are none of the shapes above, each with why it is ours or a node. Keyed `file|argument text`. */
const NAMED = new Map([
    ["src/chat/page-chip.tsx|tip", "a JSX node (the page's title and URL as children): drawn as text"],
    ["src/sidebar/card/card-start.tsx|list", "a JSX <ul> of startMechanics lines: drawn as text"],
    ["src/sidebar/transcript/approval-row.tsx|list", "a JSX <ul> of approvalMechanics lines: drawn as text"],
    ["src/sidebar/run-state-view.tsx|m.describe", "reached only for a member whose realm is not the page: a declaration's sentence, written in our source (a page-realm member's is drawn as text beside it)"],
]);

/** Each file that calls `mdInline` on text that is not a tooltip argument, with how many calls and why. */
const MDINLINE_SITES = new Map([
    ["src/sidebar/ui-kit.tsx", [2, "the tip itself: TipText and the cursor layer's string mode, which the rule above holds to our words"]],
    ["src/sidebar/code-block.tsx", [1, "ruling 163: the Explain model's gloss on a code line, drawn in the transcript body by the answer's renderer with links and images off"]],
    ["src/sidebar/transcript/prose.tsx", [4, "the model's own prose, drawn in the transcript body by the answer's renderer"]],
]);

/**
 * Whether an argument is ours by its SHAPE alone: a literal, a ternary of such, a JSX node, or a node-returning helper.
 * @param n the argument's node
 * @returns true when the shape says so
 */
function byShape(n) {
    while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n)) n = n.expression;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return true;
    if (ts.isJsxElement(n) || ts.isJsxFragment(n) || ts.isJsxSelfClosingElement(n)) return true;
    if (ts.isConditionalExpression(n)) return byShape(n.whenTrue) && byShape(n.whenFalse);
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && NODE_HELPERS.has(n.expression.text)) return true;
    return false;
}

/** Every `.ts`/`.tsx` under src/, generated files aside. */
function* sources(dir = path.join(ROOT, "src")) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) yield* sources(p);
        else if (/\.tsx?$/.test(e.name) && !/\.gen\.ts$/.test(e.name)) yield p;
    }
}

/**
 * Every tooltip argument and every `mdInline` call in a source text.
 * @param rel the file, relative to the repo
 * @param text its source
 * @returns the tooltip arguments (site, line, text, shape verdict) and the number of mdInline calls
 */
function scan(rel, text) {
    const src = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const args = [];
    let mdInline = 0;
    const at = (n) => src.getLineAndCharacterOfPosition(n.getStart()).line + 1;
    const visit = (n) => {
        // A direct write of the signal: `cursorTip.value = …` must be null, or an object whose `text`, if it has one, is
        // marked `plain: true`. Anything else (a variable, a spread, a call) cannot be read here and is not ours.
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && n.left.getText() === "cursorTip.value") {
            const r = n.right;
            const ok = r.kind === ts.SyntaxKind.NullKeyword || (ts.isObjectLiteralExpression(r) && r.properties.every((p) => ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))
                && (!r.properties.some((p) => p.name?.getText() === "text")
                    || r.properties.some((p) => ts.isPropertyAssignment(p) && p.name.getText() === "plain" && p.initializer.kind === ts.SyntaxKind.TrueKeyword)));
            args.push({ site: "cursorTip.value =", line: at(n), arg: r.getText(), ok });
        }
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
            if (n.expression.text === "cursorTipOn" && n.arguments[0]) args.push({ site: "cursorTipOn", line: at(n), arg: n.arguments[0].getText(), ok: byShape(n.arguments[0]) });
            if (n.expression.text === "mdInline") mdInline++;
        }
        if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && n.tagName.getText() === "TipText") {
            for (const p of n.attributes.properties) {
                if (!ts.isJsxAttribute(p) || p.name.getText() !== "md" || !p.initializer) continue;
                const e = ts.isJsxExpression(p.initializer) ? p.initializer.expression : p.initializer;
                args.push({ site: "TipText md=", line: at(e), arg: e.getText(), ok: byShape(e) });
            }
        }
        ts.forEachChild(n, visit);
    };
    visit(src);
    return { args, mdInline };
}

// --- every tooltip argument in src/ is ours by its shape, or named ---

test("every cursorTipOn argument, TipText md= value and direct cursorTip write is a literal, a node, or named with its reason", () => {
    const used = new Set();
    const bad = [];
    let seen = 0;
    for (const f of sources()) {
        const rel = path.relative(ROOT, f).split(path.sep).join("/");
        if (rel === "src/sidebar/ui-kit.tsx") continue;   // where both are defined, and cursorTipPlain wraps its text in a node
        for (const a of scan(rel, fs.readFileSync(f, "utf8")).args) {
            seen++;
            if (a.ok) continue;
            const key = `${rel}|${a.arg.replace(/\s+/g, " ")}`;
            if (NAMED.has(key)) { used.add(key); continue; }
            bad.push(`${rel}:${a.line} ${a.site}(${a.arg.replace(/\s+/g, " ").slice(0, 100)})`);
        }
    }
    assert.ok(seen > 60, `${seen} tooltip arguments read: the scan found too few to be reading the sources`);
    assert.deepEqual(bad, [], "text that may come from outside goes through cursorTipPlain or in a node; our own words may be named in NAMED with why");
    assert.deepEqual([...NAMED.keys()].filter((k) => !used.has(k)), [], "a NAMED entry no call uses any more: remove it");
});

test("the shape rule's default: an argument it cannot read as ours is not ours", () => {
    const one = (code) => scan("x.tsx", code).args[0].ok;
    for (const code of ['cursorTipOn(label)', 'cursorTipOn(`Remove ${name}`)', 'cursorTipOn(a.why.detail)', 'cursorTipOn(on ? "ours" : label)',
        'cursorTipOn(tips.join(", "))', 'cursorTipOn(paneTipLike("x"))', '<TipText md={desc} />', 'cursorTip.value = { x, y, text: label }',
        'cursorTip.value = { x, y, text: label, plain: false }', 'cursorTip.value = { ...t, plain: true }', 'cursorTip.value = next']) assert.equal(one(code), false, code);
    for (const code of ['cursorTipOn("ours")', 'cursorTipOn(`ours`)', 'cursorTipOn(on ? "a" : "b")', 'cursorTipOn(<>{label}</>)', 'cursorTipOn(paneTip(x))',
        '<TipText md="**ours**" />', 'cursorTip.value = null', 'cursorTip.value = { x, y, node: tip(i) }', 'cursorTip.value = { x, y, text: label, plain: true }'])
        assert.equal(one(code), true, code);
});

// --- cursorTipOn is only ever CALLED: handed on as a value, its argument is out of the guard's sight ---

/**
 * Every reference to `cursorTipOn` that is not the callee of a call, an import or its own declaration: a prop
 * (`markTip={cursorTipOn}`), an object field (`tip: cursorTipOn`), an alias. The receiver calls it with whatever it
 * holds, and the call rule above never sees that argument.
 * @param rel the file
 * @param text its source
 * @returns `line text` for each
 */
function handedOn(rel, text) {
    const src = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const out = [];
    const visit = (n) => {
        if (ts.isIdentifier(n) && n.text === "cursorTipOn") {
            const p = n.parent;
            // A specifier only when it keeps the name: `{ cursorTipOn as tipMd }` makes a name the call rule does not read.
            const ok = (ts.isCallExpression(p) && p.expression === n) || ((ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) && !p.propertyName)
                || (ts.isVariableDeclaration(p) && p.name === n);
            if (!ok) out.push(`${src.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${p.getText().replace(/\s+/g, " ").slice(0, 80)}`);
        }
        ts.forEachChild(n, visit);
    };
    visit(src);
    return out;
}

// Out of reach, by reason: `kit["cursorTipOn"](x)` names it by a string, which no syntactic guard can follow; a namespace
// import's `kit.cursorTipOn` is caught (a property access, not a call's callee).
test("cursorTipOn is never handed on as a value or renamed, ui-kit included: what is passed on is cursorTipPlain", () => {
    const bad = [];
    for (const f of sources()) {
        const rel = path.relative(ROOT, f).split(path.sep).join("/");
        for (const r of handedOn(rel, fs.readFileSync(f, "utf8"))) bad.push(`${rel}:${r}`);
    }
    assert.deepEqual(bad, [], "a receiver calls it with text this guard cannot see: hand on cursorTipPlain (a node is still drawn as a node)");
    for (const code of ["<C markTip={cursorTipOn} />", "const o = { tip: cursorTipOn }", "const o = { cursorTipOn }", "const f = cursorTipOn;", "[cursorTipOn].map(String)",
        "export { cursorTipOn as tipMd }", 'import { cursorTipOn as tipMd } from "./ui-kit"', "kit.cursorTipOn(s.url)"])
        assert.equal(handedOn("x.tsx", code).length, 1, code);
    for (const code of ['cursorTipOn("a")', 'import { cursorTipOn } from "./ui-kit"', "export const cursorTipOn = () => 0", "<C markTip={cursorTipPlain} />"])
        assert.equal(handedOn("x.tsx", code).length, 0, code);
});

// --- markdown outside a tooltip: each file that draws text with mdInline is named ---

test("mdInline is called only in the named files, as many times as named", () => {
    const found = new Map();
    for (const f of sources()) {
        const rel = path.relative(ROOT, f).split(path.sep).join("/");
        if (rel === "src/sidebar/format.ts") continue;   // where it is defined
        const n = scan(rel, fs.readFileSync(f, "utf8")).mdInline;
        if (n) found.set(rel, n);
    }
    assert.deepEqual(Object.fromEntries(found), Object.fromEntries([...MDINLINE_SITES].map(([f, [n]]) => [f, n])),
        "a new mdInline site on text that is not ours is a tooltip's defect in another place: draw it as text, or name it here with why");
});

// --- what the layer draws: a plain tip is text, a string of ours is markdown ---

let h, render, act, ui;
before(async () => {
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { pretendToBeVisual: true });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
    const req = createRequire(import.meta.url);
    ({ h, render } = req("preact"));
    ({ act } = req("preact/test-utils"));
    ui = await import("../src/sidebar/ui-kit.tsx");
});

/**
 * Hover a trigger carrying the given handlers and return the tip the layer draws.
 * @param handlers what cursorTipOn or cursorTipPlain returned
 * @returns the .cursor-tip element
 */
async function hover(handlers) {
    const host = document.getElementById("root");
    await act(() => { render(null, host); render(h("div", null, h("span", { id: "trigger", ...handlers }, "x"), h(ui.CursorTipLayer, null)), host); });
    await act(() => { document.getElementById("trigger").dispatchEvent(new window.MouseEvent("pointermove", { bubbles: true, clientX: 50, clientY: 50 })); });
    const tip = document.querySelector(".cursor-tip");
    assert.ok(tip, "the tip is drawn");
    return tip;
}

test("a plain tip draws a link, emphasis and an image as their text; a string tip of ours still draws markdown", async () => {
    const hostile = "[x](https://evil.example) **b** ![i](https://evil.example/p.png) <a href='https://evil.example'>y</a>";
    const plain = await hover(ui.cursorTipPlain(hostile));
    assert.equal(plain.textContent, hostile, "shown as it is");
    assert.equal(plain.querySelector("a, strong, img, button, .md-link, .md-addr"), null, "no element drawn from the text");
    const ours = await hover(ui.cursorTipOn("**b**"));
    assert.ok(ours.querySelector("strong"), "our own words keep their markdown");
    await act(() => { ui.cursorTip.value = null; render(null, document.getElementById("root")); });
});
