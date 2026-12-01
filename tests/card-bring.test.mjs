// The HUD's "bring a session here" list (src/sidebar/card/card-bring.tsx): a running session is marked, and a queued move
// is told to the person as information while the list stays up. What the worker offers is tested in tests/move-run.test.mjs.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";
const require_ = createRequire(import.meta.url);

let h, render, M, services, doc, ext;
before(async () => {
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { pretendToBeVisual: true, url: "https://extension.test/" });
    const win = dom.window; doc = win.document;
    globalThis.window = win; globalThis.document = doc; globalThis.Node = win.Node;
    globalThis.chrome = { storage: { sync: {}, local: {}, session: {} }, runtime: { sendMessage: (_m, cb) => cb({ error: "no worker in this test" }) } };
    ({ h, render } = require_("preact"));
    services = await import("../src/sidebar/services.ts");
    ext = (await import("../src/sidebar/services-ext.ts")).extensionServices;
    M = await import("../src/sidebar/card/card-bring.tsx");
});
after(() => services.installServices(ext));

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const root = () => doc.getElementById("root");
const ROWS = [
    { hash: "a1", title: "Settled one", url: "https://a.example/x", lastTs: 1000, held: true },
    { hash: "b2", title: "Running one", url: "https://b.example/y", lastTs: 2000, held: true, running: true },
];
async function mountList(answer) {
    services.installServices({ ...ext, bringHere: async () => answer });
    let done = 0;
    render(null, root());
    render(h(M.BringHereList, { rows: ROWS, now: 5000, onBack() {}, onDone() { done++; } }), root());
    await tick();
    return { done: () => done, row: (title) => [...root().querySelectorAll(".card-bring-row")].find((b) => b.textContent.includes(title)) };
}

// --- a running session in the list, and a queued move ---

test("a running row says it is running, a settled one does not", async () => {
    const l = await mountList({ ok: true });
    assert.match(l.row("Running one").textContent, /running/);
    assert.doesNotMatch(l.row("Settled one").textContent, /running/);
});

test("a queued answer shows the worker's sentence, no error, keeps the list open and ends the card after about 2.5 s", async () => {
    const SENTENCE = "The session is running: it moves to this tab when its current step ends.";
    const l = await mountList({ ok: true, queued: SENTENCE });
    // The card's own delay is held and fired by hand, so the test does not wait 2.5 s of real time.
    const realSetTimeout = globalThis.setTimeout;
    const held = [];
    globalThis.setTimeout = (fn, ms, ...rest) => (ms >= 1000 ? (held.push({ fn, ms }), 0) : realSetTimeout(fn, ms, ...rest));
    try {
        l.row("Running one").click();
        await tick();
        assert.ok(root().textContent.includes(SENTENCE), "the sentence is shown");
        assert.equal(root().querySelector(".card-cmp-err"), null, "it is not an error");
        assert.ok(root().querySelector(".card-bring-list"), "the list stays open");
        assert.equal(l.done(), 0, "not done yet");
        assert.deepEqual(held.map((t) => t.ms), [2500], "one delay, long enough to read the sentence");
        held[0].fn();
        assert.equal(l.done(), 1, "done once it runs out");
    } finally {
        globalThis.setTimeout = realSetTimeout;
    }
});

test("Back after a queued answer cancels the delayed close: the composer the person went back to stays open", async () => {
    const SENTENCE = "The session is running: it moves to this tab when its current step ends.";
    services.installServices({ ...ext, bringHere: async () => ({ ok: true, queued: SENTENCE }) });
    let done = 0, back = 0;
    const realSetTimeout = globalThis.setTimeout, realClearTimeout = globalThis.clearTimeout;
    const held = new Map();
    let next = 1000;
    globalThis.setTimeout = (fn, ms, ...rest) => (ms >= 1000 ? (held.set(++next, fn), next) : realSetTimeout(fn, ms, ...rest));
    globalThis.clearTimeout = (id) => { if (!held.delete(id)) realClearTimeout(id); };
    try {
        render(null, root());
        // Back unmounts the list, as the composer does when the person returns to the task input.
        render(h(M.BringHereList, { rows: ROWS, now: 5000, onBack() { back++; render(null, root()); }, onDone() { done++; } }), root());
        await tick();
        [...root().querySelectorAll(".card-bring-row")].find((b) => b.textContent.includes("Running one")).click();
        await tick();
        assert.equal(held.size, 1, "the delayed close is scheduled");
        root().querySelector(".card-bring-back").click();
        await tick();
        assert.equal(back, 1);
        assert.equal(held.size, 0, "and cleared by Back");
        assert.equal(done, 0, "so it never closes the card");
    } finally {
        globalThis.setTimeout = realSetTimeout;
        globalThis.clearTimeout = realClearTimeout;
    }
});

test("an immediate move calls onDone at once; a refusal shows the error and not done", async () => {
    let l = await mountList({ ok: true });
    l.row("Settled one").click(); await tick();
    assert.equal(l.done(), 1);
    l = await mountList({ error: "nope" });
    l.row("Settled one").click(); await tick();
    assert.equal(l.done(), 0);
    assert.equal(root().querySelector(".card-cmp-err").textContent, "nope");
});

// --- the extension's own seam: MOVE_RUN's answer, as the list reads it ---

test("the extension's bringHere passes the worker's queued sentence through, and a plain move or a refusal as before", async () => {
    const answer = (resp) => { globalThis.chrome.runtime.sendMessage = (_m, cb) => cb(resp); return ext.bringHere("a1"); };
    assert.deepEqual(await answer({ data: { queued: "later" } }), { ok: true, queued: "later" });
    assert.deepEqual(await answer({ data: true }), { ok: true });
    assert.deepEqual(await answer({ error: "no" }), { error: "no" });
});

// --- "Detach from this tab" in the run card's menu (src/sidebar/card/card-detach.tsx) ---

test("Detach from this tab sends the run's hash through detachRun and shows a queued sentence; an error shows as an error; absent service draws nothing", async () => {
    const { DetachItem } = await import("../src/sidebar/card/card-detach.tsx");
    const asked = [];
    const mount = async (answer) => {
        services.installServices({ ...ext, detachRun: async (hash) => { asked.push(hash); return answer; } });
        let done = 0;
        render(null, root());
        render(h(DetachItem, { hash: "run9", onDone() { done++; } }), root());
        await tick();
        return { done: () => done, item: () => [...root().querySelectorAll("button")].find((b) => b.textContent === "Detach from this tab") };
    };
    const SENTENCE = "The session is running: it detaches when its current step ends.";
    let m = await mount({ ok: true, queued: SENTENCE });
    m.item().click(); await tick();
    assert.deepEqual(asked, ["run9"]);
    assert.ok(root().textContent.includes(SENTENCE));
    assert.equal(root().querySelector(".card-cmp-err"), null);
    assert.equal(m.done(), 0, "the menu stays up so the sentence can be read");
    m = await mount({ error: "That run is not on this tab." });
    m.item().click(); await tick();
    assert.equal(root().querySelector(".card-cmp-err").textContent, "That run is not on this tab.");
    m = await mount({ ok: true });
    m.item().click(); await tick();
    assert.equal(m.done(), 1);
    services.installServices({ ...ext, detachRun: undefined });
    render(null, root());
    render(h(DetachItem, { hash: "run9", onDone() {} }), root());
    await tick();
    assert.equal(root().querySelector("button"), null);
});
