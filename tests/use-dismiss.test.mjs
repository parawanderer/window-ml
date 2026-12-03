// use-dismiss.test.mjs — what a person SEES when a popup closes: the sheet stays drawn for its leaving beat, and no
// painted frame shows neither the sheet nor its leaving copy. The gallery's GearMenu flow resolves locators between
// two animation frames, so a one-frame hole is not cosmetic: it is a window in which "the menu is closed" is true
// after a press has already been read as a dismissal (the 2026-12-02 failure, where the closed menu came back as
// `.leaving` a frame later and a page-wide `.chat-menu-flyout` resolved two). A passive effect leaves exactly that
// hole, because the effect runs after the browser has painted the render the close removed the node from.
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";
import "./stub-css.mjs";

const dom = new JSDOM("<body></body>", { pretendToBeVisual: true });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, MutationObserver: dom.window.MutationObserver });
const { h, render } = createRequire(import.meta.url)("preact");
const { useDismiss, useDismissAt } = await import("../src/sidebar/use-dismiss.ts");

const BEAT_MS = 300; // long enough that the leaving copy spans many frames, so the sample cannot miss it

/** Read the DOM once per ANIMATION FRAME for `ms`, which is what a person (and a Playwright locator) can observe;
 *  a state that never survives to a frame is not observable, a state that does is. */
function frames(read, ms) {
    return new Promise((resolve) => {
        const out = [];
        const t0 = Date.now();
        const tick = () => {
            out.push(read());
            if (Date.now() - t0 >= ms) resolve(out); else dom.window.requestAnimationFrame(tick);
        };
        dom.window.requestAnimationFrame(tick);
    });
}
const mount = (vnode) => { const root = document.createElement("div"); document.body.appendChild(root); render(vnode, root); return root; };

/** The witness both hooks must pass: once the close is rendered, every frame up to and including the first leaving
 *  frame shows SOMETHING — the copy is in the same painted frame the open sheet left, never a frame later. */
function assertNoHole(sampled) {
    const first = sampled.indexOf("leaving");
    assert.ok(first >= 0, `the leaving copy was never painted [${sampled.join(",")}]`);
    assert.ok(sampled.slice(0, first).every((s) => s === "open"), `a painted frame held neither the sheet nor its leaving copy [${sampled.join(",")}]`);
}

function Pop({ open }) {
    const { show, closing } = useDismiss(open, BEAT_MS);
    return show ? h("div", { id: "pop", className: closing ? "leaving" : "open" }) : null;
}

function AtPop({ at }) {
    const { at: shown, closing } = useDismissAt(at, BEAT_MS);
    return shown == null ? null : h("div", { id: "at", className: closing ? "leaving" : "open" });
}

const stateOf = (root, id) => { const el = root.querySelector(`#${id}`); return el ? el.className : "blank"; };

// --- the close paints the leaving copy in the same frame ---

test("useDismiss: closing never paints a frame with neither the sheet nor its leaving copy", async () => {
    const root = mount(h(Pop, { open: true }));
    const before = await frames(() => stateOf(root, "pop"), 80);
    assert.ok(before.includes("open"), `the open sheet was never painted [${before.join(",")}]`);
    render(h(Pop, { open: false }), root);
    const sampled = await frames(() => stateOf(root, "pop"), BEAT_MS + 200);
    assertNoHole(sampled);
    // And the beat ENDS: past the beat the sheet is gone, so the leaving copy is a transition, not a leak.
    assert.equal(sampled.at(-1), "blank", `the sheet outlived its beat [${sampled.join(",")}]`);
});

test("useDismissAt: closing never paints a frame with neither the value nor its leaving copy, and the value it last held stays drawn", async () => {
    const root = mount(h(AtPop, { at: "the-one-that-closed" }));
    const before = await frames(() => stateOf(root, "at"), 80);
    assert.ok(before.includes("open"), `the open sheet was never painted [${before.join(",")}]`);
    render(h(AtPop, { at: null }), root);
    const sampled = await frames(() => stateOf(root, "at"), BEAT_MS + 200);
    assertNoHole(sampled);
    assert.equal(sampled.at(-1), "blank", `the sheet outlived its beat [${sampled.join(",")}]`);
});

test("reopening inside the leaving beat puts the sheet back, and the beat does not later remove it", async () => {
    const root = mount(h(Pop, { open: true }));
    await frames(() => stateOf(root, "pop"), 60);
    render(h(Pop, { open: false }), root);
    await frames(() => stateOf(root, "pop"), 60); // inside the beat: the leaving copy is up
    assert.equal(stateOf(root, "pop"), "leaving");
    render(h(Pop, { open: true }), root);
    const sampled = await frames(() => stateOf(root, "pop"), BEAT_MS + 150);
    assert.equal(sampled.at(-1), "open", `the stale beat removed a sheet that was reopened [${sampled.join(",")}]`);
});
