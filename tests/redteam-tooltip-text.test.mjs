// redteam-tooltip-text.test.mjs — what a page, a model, a tool, a server, a file or site name, or a label someone
// typed must NOT get from a tooltip (rulings 160, 163): never markdown, a link, an image or HTML.
//
// tests/tooltip-text.test.mjs holds every tooltip ARGUMENT to a shape it can read as ours. These rows probe the
// paths that guard cannot see: a text from outside that reaches a tip the guard has to trust (a JSX node that draws
// markdown inside, TipText or mdInline handed on as a value, a direct `cursorTip.value` write), each of the sites
// the sweep named, rendered with hostile text and hovered for real, and the code-line gloss's links-off renderer
// against the shapes a link regex can be talked out of matching. A row that passes is a pin on a property; a row
// that fails names a defect in the commit that adds it. docs/spec/LINKS.md, threat 4/5; docs/dev/sidebar.md.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ts = createRequire(import.meta.url)("@ts-morph/common").ts;

/** A hostile summary: a live link, emphasis, inline math, an image, and raw HTML. Every clause must stay text. */
const HOSTILE = "[x](https://evil.example) **b** $x^2$ ![i](https://evil.example/p.png) <a href='https://evil.example'>y</a>";
/** What a drawn-from-markdown tip would put in the DOM. `code`/`.katex` included: `$…$` typesets, and a `code` span is
 *  the renderer's word that it parsed the text rather than showing it. */
const DRAWN = "a, strong, em, img, code, .md-link, .md-addr, .katex";
/** An address, for the shapes that go through the `window-ml:` grammar as well. */
const ADDRESSED = "[tasks](window-ml:tasks) [s](window-ml:s/laptop:3f9a0c21/summary/tasks)";

// --- the layer: text from outside is a text node, whatever it contains ---

let h, render, act, ui;
const real = {};
before(async () => {
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { pretendToBeVisual: true });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
    const req = createRequire(import.meta.url);
    ({ h, render } = req("preact"));
    ({ act } = req("preact/test-utils"));
    ui = await import("../src/sidebar/ui-kit.tsx");
});

after(async () => { await act(() => { ui.cursorTip.value = null; render(null, document.getElementById("root")); }); });

/**
 * Mount `view` beside the one tip layer, bring the pointer onto `selector`, and return the tip drawn.
 * @param view what to mount
 * @param selector the trigger
 * @param waitMs how long a delayed tip is given
 * @returns the `.cursor-tip`, or null
 */
async function hover(view, selector, waitMs = 0) {
    const host = document.getElementById("root");
    await act(() => { render(null, host); render(h("div", null, view, h(ui.CursorTipLayer, null)), host); });
    const el = document.querySelector(selector);
    assert.ok(el, `the trigger ${selector} is drawn`);
    await act(() => { el.dispatchEvent(new window.MouseEvent("pointermove", { bubbles: true, clientX: 50, clientY: 50 })); });
    if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
    return document.querySelector(".cursor-tip");
}

/** Put the tip away and unmount, so the next row starts from nothing. */
async function clean() { await act(() => { ui.cursorTip.value = null; render(null, document.getElementById("root")); }); }

/**
 * The property every row below asserts: the tip holds `text` as its words and nothing made from them.
 * @param tip the drawn tip
 * @param text what must be readable in it, literally
 */
function textsOnly(tip, text) {
    assert.ok(tip, "the tip is drawn");
    assert.equal(tip.querySelector(DRAWN), null, `no element drawn from the text: ${tip.innerHTML}`);
    assert.ok(tip.textContent.includes(text), `the text is readable as written: ${JSON.stringify(tip.textContent.slice(0, 120))}`);
}

test("plain tip: a link, emphasis, math, an image, HTML and a window-ml address draw as their text", async () => {
    for (const s of [HOSTILE, ADDRESSED, "nested [a [b](https://evil.example) c](https://evil.example/two)",
        "autolink <https://evil.example>", "reference [x][r] [r]: https://evil.example", "javascript [x](javascript:window.__pwned=1)"]) {
        const tip = await hover(h("span", { ...ui.cursorTipPlain(s) }, "x"), "span");
        assert.ok(tip, `a tip for ${s}`);
        assert.equal(tip.querySelector(DRAWN), null, `no element drawn: ${tip.innerHTML}`);
        assert.equal(tip.textContent, s, "shown as it is");
        assert.equal(document.querySelector("a[href]"), null);
        await clean();
    }
});

test("delayed plain tip: text too, and it waits for a trigger that is actually cut off", async () => {
    const tip = await hover(h("span", { ...ui.cursorTipPlain(HOSTILE, { delayMs: 5, onlyIf: () => true }) }, "x"), "span", 60);
    textsOnly(tip, HOSTILE);
    await clean();
    const none = await hover(h("span", { ...ui.cursorTipPlain(HOSTILE, { delayMs: 5, onlyIf: () => false }) }, "x"), "span", 60);
    assert.equal(none, null, "the pointer rested on something that is not cut off: no tip");
    await clean();
});

test("a node tip draws the node, and text inside it is text", async () => {
    const tip = await hover(h("span", { ...ui.cursorTipOn(h("span", { class: "t" }, HOSTILE)) }, "x"), "span");
    textsOnly(tip, HOSTILE);
    await clean();
});

test("our own words keep their markdown: the plain mode did not swallow the tips that explain code", async () => {
    const tip = await hover(h("span", { ...ui.cursorTipOn("`df['total']` is **ours**") }, "x"), "span");
    assert.ok(tip.querySelector("strong"), "emphasis of our own words still draws");
    assert.ok(tip.querySelector("code"), "our backticked identifier still draws");
    await clean();
});

// --- the sites: one row per place the sweep named, each with the real component and hostile text ---

const card = await import("../src/sidebar/transcript/ask-card.tsx");
const detail = await import("../src/sidebar/transcript/agent-detail.tsx");
const jt = await import("../src/sidebar/transcript/json-tree.tsx");
const bring = await import("../src/sidebar/card/card-bring.tsx");
const filesPanel = await import("../src/chat/files-panel.tsx");
const prose = await import("../src/sidebar/transcript/prose.tsx");
const answerRender = await import("../src/sidebar/transcript/answer-render.tsx");
const streak = await import("../src/sidebar/transcript/step-streak.tsx");
const renderPanel = await import("../src/sidebar/transcript/render-panel.tsx");

test("site: the prose citation's tip (a model's tool name) is text", async () => {
    const view = h(prose.Prose, { md: "see [it](@tool:abcdef5)", steps: [{ step: 1, seq: 1, token: "abcdef5", tool: HOSTILE, result: "r" }], hash: "h1" });
    textsOnly(await hover(view, ".prose-link"), HOSTILE);
    await clean();
});

test("site: the answer citation's tip (a model's tool name) is text", async () => {
    const view = h(answerRender.AnswerBody, { text: "see [it](@tool:abcdef5)", run: { hash: "h1", steps: [{ step: 1, seq: 1, token: "abcdef5", tool: HOSTILE, result: "r" }] } });
    textsOnly(await hover(view, ".tok-link"), HOSTILE);
    await clean();
});

test("site: the streak's tool list tip (a site's own tool names) is text", async () => {
    // The tip only appears when the list is CUT OFF, and jsdom has no layout: the widths are stood in for.
    const sw = Object.getOwnPropertyDescriptor(globalThis.HTMLElement.prototype, "scrollWidth");
    const cw = Object.getOwnPropertyDescriptor(globalThis.HTMLElement.prototype, "clientWidth");
    Object.defineProperty(globalThis.HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => 100 });
    Object.defineProperty(globalThis.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 10 });
    try {
        const view = h(streak.StepStreak, { s: { kind: "streak", tool: HOSTILE, tools: [HOSTILE, HOSTILE + "2"], turns: [{ step: 1, tools: [{ tool: HOSTILE }] }], step: 1 }, render: () => h("div", null, "x") });
        const tip = await hover(view, ".astreak-tools", 450);
        textsOnly(tip, HOSTILE);
    } finally {
        if (sw) Object.defineProperty(globalThis.HTMLElement.prototype, "scrollWidth", sw);
        if (cw) Object.defineProperty(globalThis.HTMLElement.prototype, "clientWidth", cw);
    }
    await clean();
});

test("site: the step row's argument warning (the model's own argument key) is text", async () => {
    const view = h(detail.ToolStep, { st: { step: 1, localStep: 1, seq: 1, tool: "exec", arguments: {}, result: "r", approval: "readonly", argIssues: [`unknown property "${HOSTILE}"`] }, hash: "h1" });
    textsOnly(await hover(view, ".arg-warn"), `unknown property "${HOSTILE}"`);
    await clean();
});

test("site: the step-cap divider's tip (the model's answer kept at the seam) is text", async () => {
    textsOnly(await hover(h(detail.CapDivider, { stoppedAt: 12, text: HOSTILE }), ".nav-label"), `It said: ${HOSTILE}`);
    await clean();
});

test("site: an ask fact's tip (the host's manifest words, which quote the model's argv) is text", async () => {
    textsOnly(await hover(h(card.FactList, { lines: [{ label: "Does", value: "x", tip: `pathspec ${JSON.stringify(HOSTILE)} is magic or a glob, not a path` }] }), "dd.has-tip"), HOSTILE);
    await clean();
});

test("site: the ask cards' why tips (a policy label a model wrote) are text", async () => {
    textsOnly(await hover(h(detail.AskWhyLine, { why: { line: "asks", detail: `The policy "${HOSTILE}" is broken.`, cause: "broken-policy" } }), ".appr-askwhy"), HOSTILE);
    await clean();
    const st = { step: 1, seq: 1, asks: [{ id: "a".repeat(24), kind: "put", state: "pending", raisedAt: 0, facts: { What: "x" }, why: { line: "asks", detail: HOSTILE, cause: "archived" } }] };
    textsOnly(await hover(h(card.AskList, { st, live: true }), ".appr-note"), HOSTILE);
    await clean();
});

test("site: the bring-here row's tip (a page's URL) is text", async () => {
    const view = h(bring.BringHereList, { onDone() {}, onBack() {}, rows: [{ hash: "h", title: "t", url: HOSTILE, lastTs: 0, held: false }] });
    textsOnly(await hover(view, ".card-bring-row"), HOSTILE);
    await clean();
});

test("site: the files row's tip (a file's name) is text", async () => {
    const view = h(filesPanel.RowNotes, { entry: { name: HOSTILE, realName: "real.txt", hidden: false, readonly: false, size: 1 } });
    textsOnly(await hover(view, ".fp-sees"), HOSTILE);
    await clean();
});

test("site: a JSON key's schema description (a tool's own, a server's or a site's) is text in its tip", async () => {
    const host = document.getElementById("root");
    await act(() => { render(null, host); render(h(jt.JtKey, { name: '"k"', desc: HOSTILE }), host); });
    const pop = document.querySelector(".jt-key-doc .tt-pop");
    assert.ok(pop, "the description's tip is drawn");
    assert.equal(pop.querySelector(DRAWN), null, `no element drawn: ${pop.innerHTML}`);
    assert.equal(pop.textContent, HOSTILE, "shown as it is");
    await clean();
});

test("site: the fetch-ask tip (the model that answered, a server's name) is text", async () => {
    const view = h(renderPanel.RenderPanel, { d: { type: "action", verb: "fetch", target: "https://e.x", ask: "q", answeredBy: HOSTILE } });
    textsOnly(await hover(view, ".r-action-ask-lbl"), HOSTILE);
    await clean();
});

// --- the code-line gloss (ruling 163): markdown and math, never a link, a bare URL, an address or an image ---

const { mdInline } = await import("../src/sidebar/format.ts");
const gloss = (s) => mdInline(s, undefined, { links: false });

test("gloss: no shape a link regex can be talked out of matching becomes a link, an address or an image", () => {
    for (const s of [
        "[x](https://evil.example)", "nested [a [b](https://evil.example) c](https://evil.example/two)",
        "[x](<https://evil.example>)", "autolink <https://evil.example>", "reference [x][r] and [r]: https://evil.example",
        "bare https://evil.example", "image ![i](https://evil.example/p.png)", "javascript [x](javascript:window.__pwned=1)",
        "protocol-relative [x](//evil.example)", "paren [x](https://evil.example/a(b))", ADDRESSED,
        "html <a href='https://evil.example'>y</a>", "pointer [v](@tool:abc1234)",
    ]) {
        const out = gloss(s);
        assert.doesNotMatch(out, /<a[\s>]|<img[\s>]|md-addr|md-link|class="katex"[\s\S]*href/i, `no live element from ${JSON.stringify(s)}: ${out}`);
        // Every URL in the source is still READABLE — the gloss is allowed to mention one, only never to make it clickable.
        for (const url of s.match(/https?:\/\/[^\s)'"><]+/g) ?? []) assert.ok(out.includes(url), `${url} is readable text in ${out}`);
    }
});

test("gloss: math and emphasis still draw — the ruling keeps the formula and takes only the link", () => {
    const out = gloss("**b** and $x^2$");
    assert.match(out, /<strong>b<\/strong>/, "emphasis draws");
    assert.match(out, /class="katex"/, "the formula typesets");
    assert.doesNotMatch(gloss("$$\\href{https://evil.example}{x}$$"), /<a[\s>]/, "a \\href in math draws KaTeX's error text, never a link");
    assert.doesNotMatch(gloss(ADDRESSED), /md-addr|data-addr/, "an address a code line mentions is not a button");
});

// --- the shapes the call-site guard cannot see ---

/** Every `.ts`/`.tsx` under src/, generated files aside. */
function* sources(dir = path.join(ROOT, "src")) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) yield* sources(p);
        else if (/\.tsx?$/.test(e.name) && !/\.gen\.ts$/.test(e.name)) yield p;
    }
}

/**
 * Parse one source.
 * @param rel its path, for the diagnostics
 * @param text its text
 * @returns the source file
 */
const parse = (rel, text) => ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/**
 * References to a name that are not the callee of a call, an import that keeps the name, an export that keeps it, or
 * its own declaration: each is a place a receiver gets the function itself and calls it with text this scan cannot see.
 * @param text the source
 * @param name the identifier
 * @returns `line text` for each
 */
function handedOn(text, name) {
    const src = parse("x.tsx", text);
    const out = [];
    const visit = (n) => {
        if (ts.isIdentifier(n) && n.text === name) {
            const p = n.parent;
            const ok = (ts.isCallExpression(p) && p.expression === n)
                || ((ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) && !p.propertyName)
                || (ts.isVariableDeclaration(p) && p.name === n)
                || (ts.isFunctionDeclaration(p) && p.name === n)
                || ((ts.isJsxSelfClosingElement(p) || ts.isJsxOpeningElement(p)) && p.tagName === n);
            if (!ok) out.push(`${src.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${p.getText().replace(/\s+/g, " ").slice(0, 80)}`);
        }
        ts.forEachChild(n, visit);
    };
    visit(src);
    return out;
}

test("TipText and mdInline are never handed on as values: their receiver would draw text this scan cannot read", () => {
    const bad = [];
    for (const f of sources()) {
        const rel = path.relative(ROOT, f).split(path.sep).join("/");
        if (rel === "src/sidebar/format.ts") continue;   // mdInline's own declaration
        const text = fs.readFileSync(f, "utf8");
        for (const r of [...handedOn(text, "TipText"), ...handedOn(text, "mdInline")]) bad.push(`${rel}:${r}`);
    }
    assert.deepEqual(bad, [], "hand on a value that renders a NODE (or a plain tip), not the markdown renderer");
    for (const code of ["const T = TipText; <T md={x} />", "import { TipText as T } from './ui-kit'", "<C render={mdInline} />", "const f = mdInline;", "export { mdInline as render }"])
        assert.equal(handedOn(code, code.includes("TipText") ? "TipText" : "mdInline").length >= 1, true, code);
    for (const code of ['<TipText md="**ours**" />', "mdInline(x)", "import { mdInline } from './format'", "function TipText() {}"])
        assert.deepEqual(handedOn(code, code.includes("TipText") ? "TipText" : "mdInline"), [], code);
});

/**
 * Where a tip's own content draws markdown: a JSX node (or a helper returning one) handed to `cursorTipOn` whose
 * subtree uses `TipText`, `mdInline` or `dangerouslySetInnerHTML`, and the body of the helper or component it names.
 * The call-site guard accepts any JSX node as "drawn as text", which is true of children and not of these.
 * @param text a source
 * @returns the tips whose content renders markdown, with the construct
 */
function markdownNodes(text) {
    const src = parse("x.tsx", text);
    const helpers = new Map();   // name -> body node, for functions and components declared in this file
    const visitDecl = (n) => {
        if (ts.isFunctionDeclaration(n) && n.name) helpers.set(n.name.text, n);
        if ((ts.isVariableDeclaration(n) || ts.isFunctionDeclaration(n)) && n.name && ts.isIdentifier(n.name) && n.initializer
            && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer))) helpers.set(n.name.text, n.initializer);
        ts.forEachChild(n, visitDecl);
    };
    visitDecl(src);
    const draws = (n) => {
        let hit = null;
        const walk = (x) => {
            if (hit) return;
            if (ts.isJsxAttribute(x) && x.name.getText() === "dangerouslySetInnerHTML") hit = "dangerouslySetInnerHTML";
            if (ts.isIdentifier(x) && x.text === "mdInline") hit = "mdInline";
            if ((ts.isJsxSelfClosingElement(x) || ts.isJsxOpeningElement(x)) && x.tagName.getText() === "TipText") hit = "TipText";
            ts.forEachChild(x, walk);
        };
        walk(n);
        return hit;
    };
    const out = [];
    const visit = (n) => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "cursorTipOn" && n.arguments[0]) {
            let a = n.arguments[0];
            while (ts.isParenthesizedExpression(a)) a = a.expression;
            const at = src.getLineAndCharacterOfPosition(n.getStart()).line + 1;
            if (ts.isJsxElement(a) || ts.isJsxFragment(a) || ts.isJsxSelfClosingElement(a)) {
                const hit = draws(a);
                if (hit) out.push({ line: at, who: "inline node", hit });
                // Components used inside the node: their own body is in this file or another, reached by name.
                const walk = (x) => {
                    if (ts.isJsxSelfClosingElement(x)) {
                        const b = helpers.get(x.tagName.getText());
                        if (b) { const hh = draws(b); if (hh) out.push({ line: src.getLineAndCharacterOfPosition(x.getStart()).line + 1, who: x.tagName.getText(), hit: hh }); }
                    }
                    ts.forEachChild(x, walk);
                };
                walk(a);
            }
            if (ts.isCallExpression(a) && ts.isIdentifier(a.expression)) {
                const b = helpers.get(a.expression.text);
                if (b) { const hit = draws(b); if (hit) out.push({ line: at, who: a.expression.text, hit }); }
            }
        }
        ts.forEachChild(n, visit);
    };
    visit(src);
    return out;
}

test("a tip's node does not draw markdown inside: the one that does names its guard, and a planted one is caught", () => {
    const found = [];
    for (const f of sources()) {
        const rel = path.relative(ROOT, f).split(path.sep).join("/");
        for (const r of markdownNodes(fs.readFileSync(f, "utf8"))) found.push(`${rel} ${r.who} draws ${r.hit}`);
    }
    // The state pane's member tip is the one node that renders a description as markdown, and only a declaration's own
    // sentence reaches it: a page-realm member's words are drawn as text (state-registry.ts forces the realm).
    const allowed = ["src/sidebar/run-state-view.tsx memberTip draws TipText"];
    assert.deepEqual(found, allowed, "a tip node that renders markdown is a link the guard cannot see; draw the text as a node or name it here with its guard");
    const pane = fs.readFileSync(path.join(ROOT, "src/sidebar/run-state-view.tsx"), "utf8");
    assert.match(pane, /m\.realm === "page" \? <span>\{m\.describe\}<\/span> : <TipText md=\{m\.describe\} \/>/, "the member tip draws a page-realm description as text");
    const planted = markdownNodes('function tip() { return <span dangerouslySetInnerHTML={{ __html: mdInline(x) }} />; }\ncursorTipOn(tip());');
    assert.deepEqual(planted.map((r) => `${r.who} draws ${r.hit}`), ["tip draws dangerouslySetInnerHTML"], "a helper that renders markdown is caught by its name");
    const planted2 = markdownNodes('cursorTipOn(<span><TipText md={x} /></span>);');
    assert.deepEqual(planted2.map((r) => `${r.who} draws ${r.hit}`), ["inline node draws TipText"], "a node that renders markdown inline is caught");
});

test("no tooltip container draws HTML: every dangerouslySetInnerHTML is in a named file, none inside .tt-pop or .rc-tip", () => {
    const SITES = new Map([
        ["src/gallery/gallery.tsx", 2],                  // the component gallery's page, never shipped in a tip
        ["src/sidebar/card/card-showwork.tsx", 2],       // the showwork card's header prose
        ["src/sidebar/card/hud-card.tsx", 1],            // the HUD card's prose
        ["src/sidebar/code-block.tsx", 3],               // highlighted code; the line gloss (links off)
        ["src/sidebar/code-diff.tsx", 2],                // diff highlighting
        ["src/sidebar/transcript/agent-detail.tsx", 4],  // the transcript body: JSON and code previews
        ["src/sidebar/transcript/answer-render.tsx", 4], // the answer body's markdown
        ["src/sidebar/transcript/live-call.tsx", 1],     // a live call's streamed preview
        ["src/sidebar/transcript/prose.tsx", 4],         // the model's prose
        ["src/sidebar/transcript/render-panel.tsx", 2],  // a latex output, a highlighted token
        ["src/sidebar/transcript/reply.tsx", 2],         // the reply body's markdown
        ["src/sidebar/ui-kit.tsx", 2],                   // TipText and the cursor layer's string mode
    ]);
    const found = new Map();
    const insideTip = [];
    for (const f of sources()) {
        const rel = path.relative(ROOT, f).split(path.sep).join("/");
        const src = parse(rel, fs.readFileSync(f, "utf8"));
        let n = 0;
        const visit = (x) => {
            if (ts.isJsxAttribute(x) && x.name.getText() === "dangerouslySetInnerHTML") {
                n++;
                for (let p = x.parent; p; p = p.parent) {
                    if (!ts.isJsxElement(p) && !ts.isJsxOpeningElement(p) && !ts.isJsxSelfClosingElement(p)) continue;
                    const open = ts.isJsxElement(p) ? p.openingElement : p;
                    const cls = open.attributes.properties.find((a) => ts.isJsxAttribute(a) && a.name.getText() === "class");
                    const v = cls && cls.initializer ? cls.initializer.getText() : "";
                    if (/tt-pop|rc-tip|cursor-tip/.test(v)) { insideTip.push(`${rel}|${v.replace(/[{}"]/g, "").trim()}`); break; }
                }
            }
            ts.forEachChild(x, visit);
        };
        visit(src);
        if (n) found.set(rel, n);
    }
    assert.deepEqual(Object.fromEntries(found), Object.fromEntries(SITES), "a new innerHTML site is a tip defect in another place: draw it as text, or name it here with why");
    // The one innerHTML inside a tip container is the layer's STRING MODE, and only a `cursorTipOn` argument reaches it
    // (the shape rule holds every argument to a literal or a node). A tip's node draws children; TipText is the other
    // enumerated path, and a node that uses it is caught by the row above.
    assert.deepEqual(insideTip, ["src/sidebar/ui-kit.tsx|rc-tip cursor-tip"], "a tooltip's own content is children (or TipText's enumerated markdown), never innerHTML");
});

test("a native title carries external text as an attribute, and the browser parses none of it", async () => {
    const host = document.getElementById("root");
    await act(() => { render(null, host); render(h("span", { title: HOSTILE }, "x"), host); });
    const el = document.querySelector("span[title]");
    assert.equal(el.title, HOSTILE, "the attribute is the literal string");
    assert.equal(el.querySelector("*"), null, "nothing is drawn from it");
    await clean();
});

test("the only direct cursorTip writes outside the layer are a node and a plain text", () => {
    const bad = [];
    for (const f of sources()) {
        const rel = path.relative(ROOT, f).split(path.sep).join("/");
        if (rel === "src/sidebar/ui-kit.tsx") continue;   // the layer itself
        const src = parse(rel, fs.readFileSync(f, "utf8"));
        const visit = (n) => {
            if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && n.left.getText() === "cursorTip.value") {
                const r = n.right;
                const ok = r.kind === ts.SyntaxKind.NullKeyword
                    || (ts.isObjectLiteralExpression(r) && r.properties.every((p) => ts.isPropertyAssignment(p))
                        && (r.properties.some((p) => ts.isPropertyAssignment(p) && p.name.getText() === "node")
                            || (r.properties.some((p) => ts.isPropertyAssignment(p) && p.name.getText() === "text")
                                && r.properties.some((p) => ts.isPropertyAssignment(p) && p.name.getText() === "plain" && p.initializer.kind === ts.SyntaxKind.TrueKeyword))));
                if (!ok) bad.push(`${rel}:${src.getLineAndCharacterOfPosition(n.getStart()).line + 1} ${r.getText().replace(/\s+/g, " ").slice(0, 80)}`);
            }
            ts.forEachChild(n, visit);
        };
        visit(src);
    }
    assert.deepEqual(bad, [], "a direct write of text that is not ours draws markdown: write {plain:true} or a node");
});
