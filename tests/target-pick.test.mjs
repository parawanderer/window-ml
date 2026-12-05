// target-pick.test.mjs — when the WHERE picker asks the runtime for tabs again (src/chat/new-session.tsx, `useTargetPick`):
// a full ask when the machine changes, a refresh when the same one re-announces after a worker restart, and a failed
// refresh that keeps the list it had rather than flashing empty (docs/dev/chat-page.md).
import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://extension.test/" });
for (const k of ["window", "document", "Node", "HTMLElement", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"])
    globalThis[k] = k === "window" ? dom.window : dom.window[k];
// Through require, NOT `import("preact")`: tsx compiles the component to CJS, and an ESM import here would be a second
// preact whose hooks have no current component (as tests/output-cell.test.mjs says).
const require_ = createRequire(import.meta.url);
const { h, render } = require_("preact");
const { act } = require_("preact/test-utils");
const { useTargetPick, rememberedTab, firstTab } = await import("../src/chat/new-session.tsx");
const { lastTargets, targetsFrom } = await import("../src/chat/view-mode.tsx");

/* ------------------------------ the ask policy ------------------------------ */

const tab = (tabId, title) => ({ tabId, title, url: `http://127.0.0.1/${tabId}`, active: tabId === 1, windowId: 1 });
const runtime = (id, over = {}) => ({ id, name: id, kind: "browser", online: true, capabilities: { chat: true, agent: true, tabs: true }, ...over });

/** A store whose `tabs.list` answers come from `answers` (each a result or a function returning one), and records the asks. */
function fakeStore(answers) {
    const asks = [];
    let pending = Promise.resolve();
    return {
        asks,
        /** resolves once every ask this store has seen has settled and its setState has drawn */
        settled: () => pending.then(() => new Promise((r) => setTimeout(r, 0))),
        send(cmd) {
            asks.push(cmd);
            const a = answers.length ? answers.shift() : { ok: true, data: { tabs: [] } };
            const p = Promise.resolve(typeof a === "function" ? a() : a);
            pending = pending.then(() => p);
            return p;
        },
    };
}

function Probe({ store, rt, pick, remember = false }) {
    Object.assign(pick, useTargetPick(store, rt, true, undefined, remember));
    return pick.fields;
}

/** A fresh mount point, so two scenarios never share one hook's state (a same-root render updates, it does not remount). */
function mount() {
    return document.body.appendChild(document.createElement("div"));
}

/**
 * Draw the WHERE form against `rt` on `root`. `pick` is filled with the hook's return; the tab titles its native select
 * holds are reported, or null where the form is on "A new tab" and there is no tab select.
 */
async function draw(store, rt, pick, root, remember = false) {
    await act(async () => { render(h(Probe, { store, rt, pick, remember }), root); });
    await act(async () => { await store.settled(); });
    const sel = root.querySelector('[data-field="tab"] select');
    return sel ? [...sel.querySelectorAll("option")].map((o) => o.textContent) : null;
}

test("a first ask is a full one: the list arrives, and an empty one falls back to a new tab", async () => {
    const pick = {};
    const s = fakeStore([{ ok: true, data: { tabs: [tab(1, "one")] } }]);
    assert.deepEqual(await draw(s, runtime("local"), pick, mount()), ["one"]);
    assert.equal(s.asks.length, 1);
    assert.equal(pick.blank, false, "the runtime's tab is the choice");

    const pick2 = {};
    const s2 = fakeStore([{ ok: true, data: { tabs: [] } }]);
    assert.equal(await draw(s2, runtime("local"), pick2, mount()), null, "no tab select when the answer is a new tab");
    assert.equal(pick2.blank, true, "no tab to run on means a new tab, not a disabled choice");
});

test("the same runtime object re-draws without asking", async () => {
    const root = mount();
    const pick = {};
    const s = fakeStore([{ ok: true, data: { tabs: [tab(1, "one")] } }]);
    const rt = runtime("local");
    assert.deepEqual(await draw(s, rt, pick, root), ["one"]);

    // A parent redraw with the SAME runtime object is not a re-announce: the effect's deps do not move.
    await act(async () => { render(h(Probe, { store: s, rt, pick }), root); });
    await act(async () => { await s.settled(); });
    assert.equal(s.asks.length, 1, "an unrelated redraw does not re-ask");
});

test("a refresh that failed leaves the list it had, and the next re-announce replaces it", async () => {
    const root = mount();
    const pick = {};
    const s = fakeStore([
        { ok: true, data: { tabs: [tab(1, "one")] } },
        // The port is down when the ask lands: a refresh that fails must not drop the list on screen.
        { ok: false, error: { code: "unavailable", message: "the extension's worker restarted" } },
        // The worker re-announces the SAME id under a new object, and the tab opened during the gap is there.
        { ok: true, data: { tabs: [tab(1, "one"), tab(2, "two")] } },
    ]);
    await draw(s, runtime("local"), pick, root);

    // Same id, new object — a re-announce whose ask still fails.
    assert.deepEqual(await draw(s, runtime("local"), pick, root), ["one"], "a failed refresh never blanks the list");

    // Same id, new object again: the worker is answering, and the new tab is in.
    assert.deepEqual(await draw(s, runtime("local"), pick, root), ["one", "two"]);
    assert.equal(s.asks.length, 3);
    assert.ok(s.asks.every((c) => c.type === "tabs.list" && c.runtime === "local"));
});

test("a different machine is a full ask and drops the tab that belonged to the old one", async () => {
    const root = mount();
    const pick = {};
    const s = fakeStore([
        { ok: true, data: { tabs: [tab(1, "desk"), tab(2, "mail")] } },
        { ok: true, data: { tabs: [tab(9, "box"), tab(10, "box2")] } },
    ]);
    await draw(s, runtime("desk"), pick, root);
    assert.equal(pick.target().kind, "tab", "the desk's tab is chosen");

    // The form goes back to "A new tab" — a tab is the old machine's, and silently starting on the new machine's
    // foreground page would be a second choice nobody made. The new machine's list is still asked, so switching the
    // choice back to an open tab has it.
    assert.equal(await draw(s, runtime("box"), pick, root), null);
    assert.equal(pick.blank, true);
    assert.equal(pick.target().kind, "blank");
    assert.equal(s.asks.length, 2);
    pick.useTabs();
    await act(async () => {});
    assert.equal(pick.blank, false);
    assert.equal(pick.target().kind, "tab", "the box's tab is what an open-tab choice now offers");
    assert.equal(s.asks.length, 2, "coming back to tabs does not re-ask: the list was already loaded");
});

// --- the list is current when you come back to the page: a tab is opened by leaving it ---

test("the page shown again, or its window focused again, re-asks; the choice made stays made", async () => {
    const root = mount();
    const pick = {};
    const s = fakeStore([
        { ok: true, data: { tabs: [tab(1, "one")] } },
        { ok: true, data: { tabs: [tab(1, "one"), tab(2, "opened while away")] } },
        { ok: true, data: { tabs: [tab(1, "one"), tab(2, "opened while away"), tab(3, "and another")] } },
    ]);
    const rt = runtime("local");
    assert.deepEqual(await draw(s, rt, pick, root), ["one"]);
    await act(async () => { window.dispatchEvent(new window.Event("focus")); await s.settled(); });
    assert.deepEqual([...root.querySelectorAll('[data-field="tab"] option')].map((o) => o.textContent), ["one", "opened while away"]);
    await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); await s.settled(); });
    assert.equal(root.querySelectorAll('[data-field="tab"] option').length, 3);
    assert.equal(s.asks.length, 3);
    assert.deepEqual(pick.target(), { kind: "tab", tabId: 1 }, "a refresh never moves the choice to the new tab");
    // Gone from the screen: nothing asks while nobody can see the answer.
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    try {
        await act(async () => { document.dispatchEvent(new window.Event("visibilitychange")); await s.settled(); });
        assert.equal(s.asks.length, 3, "a page being hidden is not a reason to ask");
    } finally { delete document.visibilityState; }
    // Unmounted: the listeners went with it.
    await act(async () => { render(null, root); });
    window.dispatchEvent(new window.Event("focus"));
    assert.equal(s.asks.length, 3);
});

// --- the last tab picked is offered again, while it is still open ---

test("what a remembered pick means among the tabs open now", () => {
    const tabs = [tab(1, "one"), { ...tab(7, "pr list"), url: "https://github.com/o/r/pulls" }];
    assert.equal(rememberedTab(undefined, tabs), null, "nothing remembered: the usual first guess");
    assert.equal(rememberedTab({ blank: true }, tabs), "blank", "a new tab is always there to go back to");
    assert.equal(rememberedTab({ tabId: 7, url: "https://github.com/o/r/pulls" }, tabs), 7);
    // The same tab, navigated within its site since: still the tab that was picked.
    assert.equal(rememberedTab({ tabId: 7, url: "https://github.com/o/r/pull/12" }, tabs), 7);
    // The same id on ANOTHER site is a browser restart reusing a number, not the tab that was picked.
    assert.equal(rememberedTab({ tabId: 1, url: "https://github.com/o/r/pulls" }, tabs), 7, "found by its address instead");
    assert.equal(rememberedTab({ tabId: 1, url: "https://mail.example/" }, tabs), null, "and nowhere else");
    // Closed: nothing to go back to.
    assert.equal(rememberedTab({ tabId: 99, url: "https://gone.example/" }, tabs), null);
    // An address that does not parse never matches a tab by its id.
    assert.equal(rememberedTab({ tabId: 7, url: "" }, tabs), null);
});

test("a picker that remembers offers the remembered tab when it opens, and one that does not starts from the tab in front", async () => {
    lastTargets.value = { local: { tabId: 2, url: "http://127.0.0.1/2" } };
    try {
        const answer = () => ({ ok: true, data: { tabs: [tab(1, "front"), tab(2, "picked last time")] } });
        const pick = {};
        await draw(fakeStore([answer()]), runtime("local"), pick, mount(), true);
        assert.deepEqual(pick.target(), { kind: "tab", tabId: 2 }, "the start page goes back to the tab picked last time");

        const resume = {};
        await draw(fakeStore([answer()]), runtime("local"), resume, mount(), false);
        assert.deepEqual(resume.target(), { kind: "tab", tabId: 1 }, "without remember, the tab in front");

        // Remembered per runtime: another machine's pick says nothing here.
        const other = {};
        await draw(fakeStore([answer()]), runtime("desk"), other, mount(), true);
        assert.deepEqual(other.target(), { kind: "tab", tabId: 1 });

        // A remembered NEW tab comes back as one, even with tabs open.
        lastTargets.value = { local: { blank: true } };
        const blank = {};
        await draw(fakeStore([answer()]), runtime("local"), blank, mount(), true);
        assert.equal(blank.blank, true);

        // Closed since: the usual first guess, and no tab that closed is offered.
        lastTargets.value = { local: { tabId: 5, url: "http://127.0.0.1/5" } };
        const closed = {};
        await draw(fakeStore([answer()]), runtime("local"), closed, mount(), true);
        assert.deepEqual(closed.target(), { kind: "tab", tabId: 1 });
    } finally { lastTargets.value = {}; }
});

test("a stored map of the wrong shape reads as nothing remembered, entry by entry", () => {
    assert.deepEqual(targetsFrom(null), {});
    assert.deepEqual(targetsFrom([{ tabId: 1, url: "x" }]), {});
    assert.deepEqual(targetsFrom({ a: { tabId: 1, url: "https://a/" }, b: { blank: true }, c: { tabId: "1", url: "x" }, d: { blank: "yes" }, e: null }),
        { a: { tabId: 1, url: "https://a/" }, b: { blank: true } });
});

// --- the first tab offered: the last pick or the last visit, whichever is more recent ---

test("firstTab: the more recent of the last pick and the last tab visited", () => {
    const at = (id, lastAccessed) => ({ ...tab(id, `t${id}`), ...(lastAccessed ? { lastAccessed } : {}) });
    const tabs = [at(1, 1000), at(2, 3000), at(3, 2000)];
    const pick = (id, pickedAt) => ({ tabId: id, url: `http://127.0.0.1/${id}`, ...(pickedAt ? { pickedAt } : {}) });
    assert.equal(firstTab(pick(3, 5000), tabs), 3, "a pick newer than the last visit wins");
    assert.equal(firstTab(pick(3, 2500), tabs), 2, "a visit newer than the pick wins: the tab most recently on");
    // UPGRADE: what the code before this change stored has no `pickedAt`, so any visit is newer.
    assert.equal(firstTab({ tabId: 3, url: "http://127.0.0.1/3" }, tabs), 2);
    // No visit time anywhere: today's behaviour, the remembered pick or null (the caller then takes the active tab).
    const none = [tab(1, "a"), tab(3, "c")];
    assert.equal(firstTab(pick(3, 5000), none), 3);
    assert.equal(firstTab({ tabId: 3, url: "http://127.0.0.1/3" }, none), 3);
    assert.equal(firstTab(undefined, none), null);
    // A newer pick of a new tab stays a new tab; an older one gives way to the visit.
    assert.equal(firstTab({ blank: true, pickedAt: 9000 }, tabs), "blank");
    assert.equal(firstTab({ blank: true, pickedAt: 100 }, tabs), 2);
    assert.equal(firstTab({ blank: true }, tabs), 2, "a blank pick with no time is old too");
    // Nothing picked: the last visit.
    assert.equal(firstTab(undefined, tabs), 2);
    // A closed pick cannot win, however new.
    assert.equal(firstTab({ tabId: 99, url: "https://gone.example/", pickedAt: 9000 }, tabs), 2);
});

test("a remembered pick keeps its time through storage, and an old one loads without", () => {
    assert.deepEqual(targetsFrom({ local: { tabId: 4, url: "http://x/", pickedAt: 12 }, b: { blank: true, pickedAt: 5 } }),
        { local: { tabId: 4, url: "http://x/", pickedAt: 12 }, b: { blank: true, pickedAt: 5 } });
    assert.deepEqual(targetsFrom({ local: { tabId: 4, url: "http://x/" } }), { local: { tabId: 4, url: "http://x/" } });
});

// --- the page chip's "No tab" row, for a run that HAS a tab (`capabilities.detachTab`) ---

const { PagePick } = await import("../src/chat/page-chip.tsx");

test("the picker's No tab row: drawn only with detachTab, full width, and chosen it targets detached fromTab", async () => {
    const withTab = { url: "https://a.example/", title: "A page", tabId: 1 };
    const ROW = "No tab: the next turn runs with no page";
    const open = async (rt) => {
        const pick = {};
        function P({ store }) { const p = useTargetPick(store, rt, true, undefined, false, false, true); Object.assign(pick, p); return p.inline; }
        const root = mount();
        const store = fakeStore([{ ok: true, data: { tabs: [tab(1, "one")] } }]);
        await act(async () => { render(h(P, { store }), root); });
        await act(async () => { await store.settled(); });
        await act(async () => { root.querySelector("button.tp-pill").click(); });
        return { pick, root, rows: () => [...root.querySelectorAll('[role="option"]')].map((o) => o.textContent) };
    };
    const without = await open(runtime("local"));
    assert.ok(!without.rows().some((t) => t.includes("No tab")), "no row without detachTab");
    const rt = runtime("local", { capabilities: { chat: true, agent: true, tabs: true, detachTab: true } });
    const on = await open(rt);
    assert.ok(on.rows().includes(ROW), "the row reads exactly as designed, with no hint beside it");
    assert.deepEqual(on.pick.target(), { kind: "tab", tabId: 1 });
    const row = [...on.root.querySelectorAll('[role="option"]')].find((o) => o.textContent === ROW);
    await act(async () => { row.click(); });
    assert.deepEqual(on.pick.target(), { kind: "detached", fromTab: true });
    assert.equal(on.pick.ready, true);
});

test("the page chip's remembering form: a remembered No tab never preselects a detach, and choosing detach is not remembered", async () => {
    const rt = runtime("local", { capabilities: { chat: true, agent: true, tabs: true, detached: true, detachTab: true } });
    lastTargets.value = { local: { none: true } };
    try {
        const pick = {};
        function P({ store }) { const p = useTargetPick(store, rt, true, undefined, true, false, true); Object.assign(pick, p); return p.inline; }
        const root = mount();
        const store = fakeStore([{ ok: true, data: { tabs: [tab(1, "one")] } }]);
        await act(async () => { render(h(P, { store }), root); });
        await act(async () => { await store.settled(); });
        assert.deepEqual(pick.target(), { kind: "tab", tabId: 1 }, "the start page's No tab does not become this form's Detach");
        await act(async () => { root.querySelector("button.tp-pill").click(); });
        const row = [...root.querySelectorAll('[role="option"]')].find((o) => o.textContent.startsWith("No tab"));
        lastTargets.value = { local: { tabId: 1, url: "http://127.0.0.1/1" } };
        await act(async () => { row.click(); });
        assert.deepEqual(pick.target(), { kind: "detached", fromTab: true });
        assert.deepEqual(lastTargets.value.local, { tabId: 1, url: "http://127.0.0.1/1" }, "a detach leaves the remembered pick as it was");
    } finally { lastTargets.value = {}; }
});

test("PagePick: a run with a tab opens the picker only with detachTab, and only between turns", async () => {
    const page = { url: "https://a.example/", title: "A page", tabId: 1 };
    const draw = async (props) => { const root = mount(); await act(async () => { render(h(PagePick, props), root); }); return root; };
    const onPick = () => {};
    // Without detachTab: the title, read-only, as before.
    let root = await draw({ page, busy: false, onPick });
    assert.equal(root.querySelector("button"), null);
    assert.equal(root.textContent, "A page");
    // With it: a button showing the tab's title.
    root = await draw({ page, busy: false, onPick, detachTab: true });
    assert.equal(root.querySelector("button.chat-pagepick-go").textContent, "A page ▾");
    // While a turn runs: no button, the wait note says so, and keeps the full sentence as its accessible name.
    root = await draw({ page, busy: true, onPick, detachTab: true });
    assert.equal(root.querySelector("button"), null);
    const wait = root.querySelector(".chat-pagepick-wait");
    assert.match(wait.getAttribute("aria-label"), /picking a tab waits for the turn to end/);
    assert.equal(wait.getAttribute("data-short"), "page: A page · after this turn");
    // A device that may not resume gets no picker even with detachTab.
    root = await draw({ page, busy: false, detachTab: true });
    assert.equal(root.querySelector("button"), null);
    // No tab at all: unchanged, and the narrow form reads `page: none · after this turn`.
    root = await draw({ busy: true, onPick });
    assert.equal(root.querySelector(".chat-pagepick-wait").getAttribute("data-short"), "page: none · after this turn");
});

// --- the "No tab" tip states the release figure the runtime reports (`capabilities.releaseGraceMin`) ---

test("noTabTipDetach: the figure in minutes, one minute, at once, and the old text when absent", async () => {
    const { noTabTipDetach } = await import("../src/chat/tab-picker.tsx");
    const OPEN = "The run leaves its tab, which stays open as it is. Its next turn runs with no page: Python, fetching URLs, this session's files and tasks still work; it cannot read or act on a page until you bring it to a tab.";
    const OLD = OPEN + " If no one talks to it for a while, its Python names and saved values are let go; its transcript is kept.";
    assert.equal(noTabTipDetach(10), OPEN + " If no one talks to it for 10 minutes, its Python names and saved values are let go; its transcript is kept.");
    assert.equal(noTabTipDetach(1), OPEN + " If no one talks to it for 1 minute, its Python names and saved values are let go; its transcript is kept.");
    assert.equal(noTabTipDetach(0), OPEN + " Its Python names and saved values are let go at once; its transcript is kept.");
    for (const bad of [undefined, -1, NaN, Infinity, "10"]) assert.equal(noTabTipDetach(bad), OLD, `absent: ${String(bad)}`);
});

test("the picker's No tab note carries the runtime's release figure", async () => {
    const { noTabTipDetach } = await import("../src/chat/tab-picker.tsx");
    const noteFor = async (caps) => {
        const rt = runtime("local", { capabilities: { chat: true, agent: true, tabs: true, detachTab: true, ...caps } });
        let pick;
        function P({ store }) { pick = useTargetPick(store, rt, true, undefined, false, false, true); return h("div", null, pick.inline, pick.urlField); }
        const root = mount();
        const store = fakeStore([{ ok: true, data: { tabs: [tab(1, "one")] } }]);
        await act(async () => { render(h(P, { store }), root); });
        await act(async () => { await store.settled(); });
        await act(async () => { root.querySelector("button.tp-pill").click(); });
        await act(async () => { [...root.querySelectorAll('[role="option"]')].find((o) => o.textContent.startsWith("No tab")).click(); });
        return root.querySelector('[data-field="no-tab"]')?.textContent;
    };
    assert.equal(await noteFor({ releaseGraceMin: 10 }), noTabTipDetach(10));
    assert.equal(await noteFor({ releaseGraceMin: 0 }), noTabTipDetach(0));
    assert.equal(await noteFor({}), noTabTipDetach(undefined));
});
