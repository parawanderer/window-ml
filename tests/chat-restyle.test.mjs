// chat-restyle.test.mjs — no stylesheet anchors a `:has()` on an element whose subtree is the page, the transcript or a
// code block. Such a rule is re-matched on every insert, remove and class write under its anchor and restyles all of it;
// on the calm chat page that was most of the style recalc while a run streamed (notebooks/ui/chat-restyle.ipynb). The
// components set a class instead (`start-field`, `has-corner`, `has-corner-files`, `has-waiting`, `finding`).
"use strict";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/** The anchors a `:has()` must not sit on: the page root, the main pane, a code block. */
const LARGE = /\.(chat|chat-main|code-block)(?![\w-])/;

/** Every selector compound that carries a `:has(` directly, with comments removed. A compound runs back from `:has(` to
 *  the nearest whitespace, combinator, comma or brace, so `.chat.calm .msg:has(…)` yields `.msg`, not `.chat.calm`. */
function hasAnchors(css) {
    const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
    return [...text.matchAll(/([^\s>+~,{}]*):has\(/g)].map((m) => m[1]);
}
const largeAnchors = (css) => hasAnchors(css).filter((c) => LARGE.test(c));

// --- the check finds what it is for ---

test("restyle: the check flags a :has() on .chat, .chat-main or .code-block and passes one inside them", () => {
    assert.deepEqual(largeAnchors(".chat:has(.chat-start-field) .chat-list { z-index: 1; }"), [".chat"]);
    assert.deepEqual(largeAnchors(".chat-main:has(> .chat-waiting) > .chat-more-corner { top: 2px; }"), [".chat-main"]);
    assert.deepEqual(largeAnchors(".a, .chat.calm:has(.x) .b {}"), [".chat.calm"]);
    assert.deepEqual(largeAnchors(".code-block:has(> .code-find) > .code-tools { display: none; }"), [".code-block"]);
    assert.deepEqual(largeAnchors(".chat.calm .msg.asst.capped:has(.asst-body > .md:empty) .who-toggle {}"), []);
    assert.deepEqual(largeAnchors(".chat-main-x:has(.y) {} .chat-row-wrap:has(.z) {}"), []);
    assert.deepEqual(largeAnchors("/* .chat:has(.x) in a comment */ .b {}"), []);
});

// --- the stylesheets ---

test("restyle: no :has() in chat.css or sidebar.css is anchored on .chat, .chat-main or .code-block", () => {
    for (const f of ["src/chat/chat.css", "src/sidebar/sidebar.css"]) {
        const css = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
        assert.ok(hasAnchors(css).length > 0, `${f} still has :has() rules, so the scan reads it`);
        assert.deepEqual(largeAnchors(css), [], `${f}: set a class from the component instead (docs/dev/chat-page.md, Traps)`);
    }
});

// --- the start field's class: a count of mounted fields, not a flag ---

test("restyle: start-field stays on while any StartField is mounted: two mount, one unmounts, then the other", async () => {
    const { markStartField, startFieldShown } = await import("../src/chat/start-page.tsx");
    assert.equal(startFieldShown.value, false);
    const a = markStartField(), b = markStartField();
    assert.equal(startFieldShown.value, true);
    a();
    assert.equal(startFieldShown.value, true, "the second field is still mounted");
    a();
    assert.equal(startFieldShown.value, true, "a release called twice counts out once");
    b();
    assert.equal(startFieldShown.value, false, "none mounted");
    const c = markStartField();   // mounted after another unmounted
    assert.equal(startFieldShown.value, true);
    c();
    assert.equal(startFieldShown.value, false);
});
