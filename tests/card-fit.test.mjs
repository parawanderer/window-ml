// The HUD card's height fitting (src/sidebar/card/card-fit.ts): what is re-measured when the card's contents change, and
// that a marked inner scroller's clipped part counts. jsdom has no layout, so sizes are stubbed and observers faked.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

let F, doc, win, ros;
before(async () => {
    const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
    win = dom.window; doc = win.document;
    globalThis.window = win; globalThis.document = doc;
    globalThis.getComputedStyle = win.getComputedStyle.bind(win);
    globalThis.MutationObserver = win.MutationObserver;
    globalThis.requestAnimationFrame = (f) => setTimeout(f, 0);
    globalThis.cancelAnimationFrame = (i) => clearTimeout(i);
    ros = [];
    globalThis.ResizeObserver = class { constructor(cb) { this.cb = cb; this.els = new Set(); ros.push(this); } observe(e) { this.els.add(e); } disconnect() { this.els.clear(); } };
    F = await import("../src/sidebar/card/card-fit.ts");
});

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const size = (el, o) => { for (const [k, v] of Object.entries(o)) Object.defineProperty(el, k, { value: v, configurable: true }); };
function card() {
    doc.body.innerHTML = `<div class="card-app"><div class="card-head"></div><div class="card-body" style="padding:0;border:0 solid"><div class="k1" style="margin:0"></div></div></div>`;
    return doc.querySelector(".card-app");
}

// --- the measurement ---

test("a marked scroller adds what it clips, an unmarked one does not", () => {
    const app = card();
    size(app.querySelector(".card-head"), { offsetHeight: 40 });
    const k = app.querySelector(".k1");
    size(k, { scrollHeight: 100 });
    assert.equal(F.cardContentHeight(app), 140);
    const list = doc.createElement("div"); list.style.margin = "0"; k.appendChild(list);
    size(list, { scrollHeight: 300, clientHeight: 120 });
    assert.equal(F.cardContentHeight(app), 140, "unmarked: not counted");
    list.setAttribute(F.FIT_SCROLLER, "");
    assert.equal(F.cardContentHeight(app), 140 + 180);
});

// --- when to measure again ---

test("a child added to the body, or a child resized, asks for a re-measure; coalesced per frame", async () => {
    const app = card(); let n = 0;
    const stop = F.watchCardContent(app, () => n++);
    const body = app.querySelector(".card-body");
    body.appendChild(doc.createElement("div")); body.appendChild(doc.createElement("div"));
    await tick();
    assert.equal(n, 1, "two mutations, one call");
    const ro = ros[ros.length - 1];
    assert.ok(ro.els.size >= 4, "the new children are observed too");
    ro.cb(); await tick();
    assert.equal(n, 2);
    stop();
    body.appendChild(doc.createElement("div")); await tick();
    assert.equal(n, 2, "stopped");
});

test("swapping the body's whole content (the composer to the bring list) re-measures", async () => {
    const app = card(); let n = 0;
    const stop = F.watchCardContent(app, () => n++);
    app.querySelector(".card-body").replaceChildren(doc.createElement("section"));
    await tick();
    assert.equal(n, 1);
    stop();
});
