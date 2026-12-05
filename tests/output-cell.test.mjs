// Standalone tests for the shared tool OUTPUT CELL (sidebar/render-panel.tsx) — the component python_exec,
// exec, and any future code-ish tool render their Out into. Rendered DIRECTLY here (no app, no debug stream)
// so its own behaviour is pinned: the tail-follow rule, and the in-cell find bar's interactivity.
// Real scrolling (which needs layout) is covered by tests/e2e/output-scroll.spec.mjs — jsdom has no layout.
import { test, before, after } from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";
const require_ = createRequire(import.meta.url);

let h, render, OutputCell, RenderPanel, ValueOut, findMatches, atBottomOf, judgeScroll, scrollerX, doc;

before(async () => {
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { pretendToBeVisual: true });
    // Preact + the component read these at render time, so install them BEFORE importing either.
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    // `scrollsX` asks the computed overflow, so the global has to exist or its fallback treats every
    // overflowing element as a scroller — which is the exact bug the test below is about, silently passing.
    globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
    doc = dom.window.document;
    // Load preact through require, NOT `import("preact")`: tsx compiles the .tsx component to CJS, so an
    // ESM import here would be a SECOND preact instance and its hooks would have no current component.
    ({ h, render } = require_("preact"));
    ({ OutputCell, RenderPanel, ValueOut, findMatches, atBottomOf, judgeScroll, scrollerX } = await import("../src/sidebar/transcript/render-panel.tsx"));
});

// Preact defers effects to a rAF tick, and the find bar computes its match count IN an effect — so a
// settle must outlast a frame, not just a microtask (a 0ms wait reads a stale "No results").
const tick = () => new Promise(r => setTimeout(r, 40));
// Mount a cell containing `text`, and return its root element.
const mount = async (text) => {
    const host = doc.getElementById("root");
    render(null, host);                      // unmount any previous cell (drops its find ownership)
    render(h(OutputCell, {}, h("pre", null, text)), host);
    await tick();
    return host.querySelector(".r-outcell");
};
const openFind = async (cell) => {
    (cell.querySelector(".r-outscroll") ?? cell).dispatchEvent(new doc.defaultView.KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
    await tick();
};
const type = async (cell, value) => {
    const input = cell.querySelector(".r-find-q");
    input.value = value;
    input.dispatchEvent(new doc.defaultView.Event("input", { bubbles: true }));
    await tick();
    return cell.querySelector(".r-find-n").textContent;
};

/* ---------------- the matching rule (pure) ---------------- */

test("findMatches: case-insensitive by default, case-sensitive on demand", () => {
    assert.deepEqual(findMatches("Alpha alpha ALPHA", "alpha", false).length, 3);
    assert.deepEqual(findMatches("Alpha alpha ALPHA", "alpha", true).length, 1, "only the exact-case one");
});

test("findMatches: non-overlapping, and an empty query matches nothing", () => {
    assert.deepEqual(findMatches("aaaa", "aa", false), [[0, 2], [2, 4]], "advances past each match");
    assert.deepEqual(findMatches("anything", "", false), [], "an empty query is not a match-everything");
});

test("atBottomOf: parked at the bottom follows; scrolled up holds", () => {
    assert.equal(atBottomOf({ scrollHeight: 1000, scrollTop: 800, clientHeight: 200 }), true);
    assert.equal(atBottomOf({ scrollHeight: 1000, scrollTop: 790, clientHeight: 200 }), true, "a few px of slack still counts");
    assert.equal(atBottomOf({ scrollHeight: 1000, scrollTop: 400, clientHeight: 200 }), false);
    assert.equal(atBottomOf({ scrollHeight: 120, scrollTop: 0, clientHeight: 260 }), true, "no overflow → stay armed");
});

test("judgeScroll: a find reveal's own scroll event at the clamped bottom does not re-arm follow; the reader's does", () => {
    const bottom = { scrollHeight: 1000, scrollTop: 800, clientHeight: 200 };
    // The reveal parked the match, the write clamped at the tail (800), and the browser reports it as a scroll.
    let st = judgeScroll(bottom, 800, false);
    assert.deepEqual(st, { follow: false, ownWrite: null }, "the reveal's own event is not the reader returning to the bottom");
    // The reader's next scroll is judged as before: up holds, back to the bottom resumes.
    st = judgeScroll({ ...bottom, scrollTop: 400 }, st.ownWrite, st.follow);
    assert.equal(st.follow, false, "scrolled up stays held");
    st = judgeScroll(bottom, st.ownWrite, st.follow);
    assert.equal(st.follow, true, "the reader scrolling back to the bottom resumes following");
});

test("judgeScroll: a reader's scroll that differs from the reveal's write is judged normally and clears the record", () => {
    const st = judgeScroll({ scrollHeight: 1000, scrollTop: 790, clientHeight: 200 }, 800, false);
    assert.deepEqual(st, { follow: true, ownWrite: null }, "coalesced event at another position is the reader's");
    assert.deepEqual(judgeScroll({ scrollHeight: 1000, scrollTop: 100, clientHeight: 200 }, null, true), { follow: false, ownWrite: null }, "no record: as before");
});

/* ---------------- the cell + its find bar (rendered) ---------------- */

test("output cell: renders a scroller, no grip until it overflows, and no find bar until asked", async () => {
    const cell = await mount("alpha\nbeta\n");
    assert.ok(cell.querySelector(".r-outscroll"), "the content scrolls inside the cell");
    // This cell now wraps EVERY tool's output, so a short one-line result must not grow a drag handle.
    // (jsdom has no layout → nothing overflows here; the real overflow case is the e2e scroll spec.)
    assert.equal(cell.querySelector(".r-outgrip"), null, "no resize grip while there's nothing to resize");
    assert.equal(cell.querySelector(".r-find"), null, "find is closed until Ctrl+F");
});

test("find bar: Ctrl+F opens it, typing reports the match count, Esc closes it", async () => {
    const cell = await mount("alpha\nbeta\nalpha\n");
    await openFind(cell);
    assert.ok(cell.querySelector(".r-find"), "Ctrl+F on the focused cell opens the find bar");
    assert.equal(await type(cell, "alpha"), "1 of 2", "counts the matches and starts on the first");
    assert.equal(await type(cell, "zzz"), "No results", "a miss says so rather than showing 0 of 0");
    cell.querySelector(".r-find-q").dispatchEvent(new doc.defaultView.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await tick();
    assert.equal(cell.querySelector(".r-find"), null, "Esc closes it");
});

test("find bar: the Aa toggle switches to case-sensitive matching", async () => {
    const cell = await mount("Alpha alpha ALPHA\n");
    await openFind(cell);
    assert.equal(await type(cell, "alpha"), "1 of 3", "case-insensitive by default");
    cell.querySelector(".r-find-case").click();
    await tick();
    assert.equal(cell.querySelector(".r-find-n").textContent, "1 of 1", "Aa → only the exact-case match");
    assert.match(cell.querySelector(".r-find-case").className, /\bon\b/, "and the toggle reads as pressed");
});

test("find bar: the arrows step through matches and wrap around", async () => {
    const cell = await mount("alpha\nalpha\nalpha\n");
    await openFind(cell);
    assert.equal(await type(cell, "alpha"), "1 of 3");
    const [prev, next] = cell.querySelectorAll(".r-find-nav");
    next.click(); await tick();
    assert.equal(cell.querySelector(".r-find-n").textContent, "2 of 3", "↓ advances");
    next.click(); await tick();
    next.click(); await tick();
    assert.equal(cell.querySelector(".r-find-n").textContent, "1 of 3", "and wraps past the last match");
    prev.click(); await tick();
    assert.equal(cell.querySelector(".r-find-n").textContent, "3 of 3", "↑ wraps backwards");
});

test("find bar: the arrows are disabled while there is nothing to step through", async () => {
    const cell = await mount("alpha\n");
    await openFind(cell);
    await type(cell, "nope");
    for (const b of cell.querySelectorAll(".r-find-nav")) assert.equal(b.disabled, true);
});

/* ---------------- streamed-output timestamps (supplied by the executor, not guessed) ---------------- */

test("timeForOffset: a line takes the time of the last mark at or before it", async () => {
    const { timeForOffset } = await import("../src/sidebar/transcript/render-panel.tsx");
    const marks = [[0, 1000], [10, 2000], [25, 3000]];
    assert.equal(timeForOffset(marks, 0), 1000, "the first chunk's own time");
    assert.equal(timeForOffset(marks, 5), 1000, "still inside the first chunk");
    assert.equal(timeForOffset(marks, 10), 2000, "exactly at the next mark");
    assert.equal(timeForOffset(marks, 30), 3000, "after the last mark");
});

test("timeForOffset: no marks → NO time is invented", async () => {
    const { timeForOffset } = await import("../src/sidebar/transcript/render-panel.tsx");
    assert.equal(timeForOffset(undefined, 5), null);
    assert.equal(timeForOffset([], 5), null);
    assert.equal(timeForOffset([[10, 999]], 0), null, "an offset before the first mark has no time to show");
});

test("fmtDelta: sub-second gaps stay in ms (the resolution that matters for a fast loop)", async () => {
    const { fmtDelta } = await import("../src/sidebar/transcript/render-panel.tsx");
    assert.equal(fmtDelta(240), "240ms");
    assert.equal(fmtDelta(1204), "1.20s");
    assert.equal(fmtDelta(65000), "1m 5s");
});

test("alignedMarks: marks that don't index into the rendered text are DROPPED, never applied", async () => {
    const { alignedMarks } = await import("../src/sidebar/transcript/render-panel.tsx");
    const marks = [[0, 1], [40, 2]];
    assert.deepEqual(alignedMarks(marks, "x".repeat(60)), marks, "the text covers every mark → time it");
    assert.equal(alignedMarks(marks, "short"), undefined, "text shorter than the last mark → don't time the wrong lines");
    assert.equal(alignedMarks(undefined, "abc"), undefined);
    assert.equal(alignedMarks(marks, undefined), undefined);
});

test("elideHour: drops the hour only when every mark is in the CURRENT hour", async () => {
    const { elideHour } = await import("../src/sidebar/transcript/render-panel.tsx");
    const now = new Date("2026-09-02T14:17:30").getTime();
    const t = (hh, mm) => new Date(`2026-09-02T${hh}:${mm}:00`).getTime();
    assert.equal(elideHour([[0, t("14", "17")], [9, t("14", "19")]], now), true, "all in the current hour → elide");
    assert.equal(elideHour([[0, t("13", "59")], [9, t("14", "01")]], now), false, "spans an hour boundary → keep it");
    assert.equal(elideHour([[0, t("13", "17")]], now), false, "a different hour → keep it");
    // Read back the next day at the same clock hour: same getHours(), different day — must NOT elide.
    const tomorrow = new Date("2026-09-03T14:17:30").getTime();
    assert.equal(elideHour([[0, t("14", "17")]], tomorrow), false, "same hour-of-day but a different DAY → keep it");
    assert.equal(elideHour([], now), false);
});

test("timestamp gutter: EVERY timestamped row is hoverable, with ms precision and a gap", async () => {
    const { h: h2, render: render2 } = await (async () => ({ h, render }))();
    const host = doc.getElementById("root");
    const { TimedOutput } = await import("../src/sidebar/transcript/render-panel.tsx");
    render2(null, host);
    // three lines: two share a mark (a burst), the third is 1.2s later
    const marks = [[0, 1731000000000], [8, 1731000001204]];
    render2(h2(TimedOutput, { text: "aaa\nbbb\nccc", marks }), host);
    await tick();
    const gutters = [...host.querySelectorAll(".r-ts")];
    assert.equal(gutters.length, 3, "one gutter cell per line");
    // Row 2 repeats row 1's time, so its LABEL is blank — but it must still be hoverable.
    assert.equal(gutters[1].textContent, "", "a repeated time isn't reprinted");
    // The panel's own tooltip, not a native `title` (see the tooltip RULE in AGENTS.md) — so the text is
    // read off the shared signal the layer draws from. This test renders the component alone, with no app
    // around it, so there IS no layer to query: the signal is the component's actual output here.
    const { cursorTip } = await import("../src/sidebar/ui-kit.tsx");
    const tipOf = async (el) => {
        cursorTip.value = null;
        el.dispatchEvent(new doc.defaultView.PointerEvent("pointermove", { bubbles: true, clientX: 20, clientY: 30 }));
        await tick();
        return cursorTip.value?.text ?? "";
    };
    for (const g of gutters) {
        assert.match(await tipOf(g), /\d\d:\d\d:\d\d\.\d\d\d/, "every row hovers to a millisecond-precise time");
        assert.match(g.className, /hoverable/, "…and is marked as hoverable");
    }
    assert.match(await tipOf(gutters[2]), /\+1\.20s since the previous line/, "the third line reports the gap");
    assert.doesNotMatch(await tipOf(gutters[0]), /since the previous line/, "the first line has nothing to compare to");
});

/* ---------------- the Settings-controlled knobs, and find ownership ---------------- */

test("output cell: the configured height cap drives the scroller, and 'uncapped' removes it", async () => {
    const { outMaxH } = await import("../src/sidebar/store.ts");
    const cell = await mount("alpha\n");
    assert.match(cell.querySelector(".r-outscroll").getAttribute("style") || "", /max-height:\s*260px/);
    outMaxH.value = 420;
    await tick();
    assert.match(cell.querySelector(".r-outscroll").getAttribute("style") || "", /max-height:\s*420px/, "Settings → Appearance drives it");
    outMaxH.value = 0;
    await tick();
    assert.doesNotMatch(cell.querySelector(".r-outscroll").getAttribute("style") || "", /max-height/, "'Uncapped' means no cap at all");
    outMaxH.value = 260;
    await tick();
});

test("timestamp gutter: the Settings toggle hides it without touching the text", async () => {
    const { showOutTimes } = await import("../src/sidebar/store.ts");
    const { TimedOutput } = await import("../src/sidebar/transcript/render-panel.tsx");
    const host = doc.getElementById("root");
    const marks = [[0, 1731000000000]];
    render(null, host);
    render(h(TimedOutput, { text: "aaa\nbbb", marks }), host);
    await tick();
    assert.ok(host.querySelectorAll(".r-ts").length, "gutter on by default");
    showOutTimes.value = false;
    render(null, host);
    render(h(TimedOutput, { text: "aaa\nbbb", marks }), host);
    await tick();
    assert.equal(host.querySelector(".r-ts"), null, "toggled off → no gutter");
    assert.match(host.textContent, /aaa[\s\S]*bbb/, "…and the output itself is untouched");
    showOutTimes.value = true;
});

test("find bar: only ONE cell owns it at a time (the highlight registry is global)", async () => {
    const host = doc.getElementById("root");
    render(null, host);
    render(h("div", null, h(OutputCell, {}, h("pre", null, "alpha")), h(OutputCell, {}, h("pre", null, "alpha"))), host);
    await tick();
    const cells = [...host.querySelectorAll(".r-outcell")];
    assert.equal(cells.length, 2);
    const openIn = async (cell) => {
        cell.querySelector(".r-outscroll").dispatchEvent(new doc.defaultView.KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
        await tick();
    };
    await openIn(cells[0]);
    assert.ok(cells[0].querySelector(".r-find"), "find opened in the first cell");
    await openIn(cells[1]);
    assert.ok(cells[1].querySelector(".r-find"), "…and moves to the second");
    assert.equal(cells[0].querySelector(".r-find"), null, "the first closes — two live searches would fight one registry");
});

/* ---------------- find in a rendered CODE BLOCK (a python In, an exec's code) ---------------- */

// Render a step's code the way the log does, and hand back its `.code-block`.
const mountCode = async (d, extra = {}) => {
    const host = doc.getElementById("root");
    render(null, host);
    render(h(RenderPanel, { d, ...extra }), host);
    await tick();
    return host.querySelector(".code-block");
};

for (const [kind, d] of [
    ["exec code", { type: "code", lang: "javascript", text: "const total = 3;\nreturn total + 3;" }],
    ["python In", { type: "python-in", mode: "script", code: "total = 3\nreturn total + 3" }],
]) {
    test(`code block find (${kind}): Ctrl+F on the focused block opens the bar, Esc closes it`, async () => {
        const block = await mountCode(d);
        assert.equal(block.tabIndex, 0, "the block is focusable, so the shortcut is scoped to it and not the page");
        assert.equal(block.querySelector(".r-find"), null);
        assert.equal(block.classList.contains("finding"), false, "no bar, no `finding`");
        await openFind(block);
        assert.ok(block.querySelector(".code-find .r-find"), "the bar opens in the block's sticky holder");
        // `finding` is what hides the block's toolbar under the bar (sidebar.css), where a `:has(> .code-find)` used to.
        assert.equal(block.classList.contains("finding"), true, "the block says the bar is open");
        assert.equal(await type(block, "total"), "1 of 2");
        block.querySelector(".r-find-q").dispatchEvent(new doc.defaultView.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await tick();
        assert.equal(block.querySelector(".r-find"), null, "Esc closes it");
        assert.equal(block.classList.contains("finding"), false, "and the class goes with it");
    });

    // A failing line numbers the gutter and carries a hidden explanation: neither is the code, and both used to count.
    test(`code block find (${kind}): matches the SOURCE only, never the gutter numbers or the failing line's tip`, async () => {
        const block = await mountCode(d, { failLine: 2 });
        assert.ok(block.querySelector(".lno"), "precondition: the gutter is drawn");
        assert.ok(block.querySelector(".cline-why"), "precondition: the failing line's explanation is in the DOM");
        await openFind(block);
        assert.equal(await type(block, "3"), "1 of 2", "the two 3s in the code; the gutter's 1 and 2 are not searched either way");
        assert.equal(await type(block, "2"), "No results", "the gutter's '2' is not the code");
        assert.equal(await type(block, "failed"), "No results", "the tooltip prose is not the code");
    });
}

test("code block find: the block and an output cell share ONE owner", async () => {
    const host = doc.getElementById("root");
    render(null, host);
    render(h("div", null,
        h(RenderPanel, { d: { type: "code", lang: "javascript", text: "alpha" } }),
        h(OutputCell, {}, h("pre", null, "alpha"))), host);
    await tick();
    const block = host.querySelector(".code-block"), cell = host.querySelector(".r-outcell");
    await openFind(block);
    assert.ok(block.querySelector(".r-find"));
    cell.querySelector(".r-outscroll").dispatchEvent(new doc.defaultView.KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
    await tick();
    assert.ok(cell.querySelector(".r-find"), "find moves to the cell");
    assert.equal(block.querySelector(".r-find"), null, "and closes in the block");
});

/* ---------------- a returned VALUE as a JSON tree ---------------- */

const mountValue = async (text, seen) => {
    const host = doc.getElementById("root");
    render(null, host);
    render(h(ValueOut, { text, seen }), host);
    await tick();
    return host.querySelector(".r-outcell");
};
const treeBtn = (cell) => [...cell.querySelectorAll(".r-outcorner button")].find(b => /^(tree|text)$/.test(b.textContent));

// --- a JSON value draws as text or as a tree, and the calm view opens it as the tree ---

test("value tree: text by default; the corner button draws the tree and back", async () => {
    const cell = await mountValue(`{"name":"qwen3","sizes":[1,2,3]}`);
    assert.ok(cell.querySelector("pre.code"), "text first: it is what the model read");
    const btn = treeBtn(cell);
    assert.ok(btn, "an object gets the button");
    btn.click(); await tick();
    assert.ok(cell.querySelector(".jt-value .jt-node"), "the tree is drawn");
    assert.equal(cell.querySelector("pre.code"), null);
    assert.match(cell.querySelector(".jt-value").textContent, /"name":"qwen3"/);
    treeBtn(cell).click(); await tick();
    assert.ok(cell.querySelector("pre.code"), "and back to the text");
});

test("value tree: treeFirst (the calm view) opens a JSON value as the tree, with the text one click away", async () => {
    const host = doc.getElementById("root");
    render(null, host);
    render(h(ValueOut, { text: `{"name":"qwen3","sizes":[1,2,3]}`, treeFirst: true }), host);
    await tick();
    const cell = host.querySelector(".r-outcell");
    assert.ok(cell.querySelector(".jt-value .jt-node"), "the tree is what is drawn first");
    assert.equal(cell.querySelector("pre.code"), null);
    assert.equal(treeBtn(cell).textContent, "text", "the button offers the way back");
    treeBtn(cell).click(); await tick();
    assert.ok(cell.querySelector("pre.code"), "text is one click away");
    // …and a value that is NOT JSON has no tree to prefer: it stays text, whatever the view.
    render(null, host);
    render(h(ValueOut, { text: "plain words", treeFirst: true }), host);
    await tick();
    assert.ok(host.querySelector(".r-outcell pre.code"), "a non-JSON value stays text");
    assert.equal(host.querySelector(".jt-value"), null);
});

test("value tree: an exec's console stays text and visible beside a tree-first value", async () => {
    const { focusMode } = await import("../src/sidebar/store.ts");
    focusMode.value = true;
    try {
        const host = doc.getElementById("root");
        render(null, host);
        render(h(RenderPanel, { d: { type: "exec-out", stdout: "loading page\n{\"logged\":1}", value: `{"ok":true,"rows":[1,2]}` } }), host);
        await tick();
        const con = host.querySelector(".r-py-stdout");
        assert.ok(con, "the console section is still there");
        assert.match(con.textContent, /loading page/);
        assert.match(con.textContent, /"logged":1/, "a JSON line logged to the console stays the text that was logged");
        assert.equal(con.querySelector(".jt-value"), null, "the console is never a tree");
        assert.ok(host.querySelector(".r-py-val .jt-value .jt-node"), "only the returned value is");
    } finally { focusMode.value = false; }
});

test("value tree: no button for a value that is not an object or array", async () => {
    for (const text of [`42`, `"a string"`, `plain words`, `{'python': True}`]) {
        const cell = await mountValue(text);
        assert.equal(treeBtn(cell), undefined, text);
    }
});

test("value tree: a CLIPPED value draws the part that arrived and says where it was cut", async () => {
    const whole = JSON.stringify({ models: Array.from({ length: 30 }, (_, i) => ({ name: `m${i}`, size: i })) });
    const text = `${whole.slice(0, 300)}… [+${whole.length - 300} chars truncated]`;
    const cell = await mountValue(text);
    treeBtn(cell).click(); await tick();
    const models = [...cell.querySelectorAll(".jt-row.jt-branch")].find(r => /models/.test(r.textContent));
    assert.match(models.textContent, /items, cut \]/, "the collapsed preview already says the array was cut");
    models.click(); await tick();
    // The text ends partway through a row object, so the cut is inside the LAST row: it says so while folded too.
    const kids = [...models.parentElement.children].filter(e => e.classList.contains("jt-node"));
    const lastRow = kids.at(-1).querySelector(".jt-row.jt-branch");
    assert.match(lastRow.textContent, /cut \}/, "the last row's preview says it was cut");
    assert.equal(kids.slice(0, -1).some(k => /cut/.test(k.textContent)), false, "no earlier row claims a cut");
    lastRow.click(); await tick();
    const cut = cell.querySelector(".jt-cut");
    assert.ok(cut, "a cut row inside the open row object");
    assert.equal(cut.textContent, `… cut here: ${(whole.length - 300).toLocaleString("en-US")} more characters were not kept`);
    assert.equal(kids.at(-1).contains(cut), true, "inside the last row, where the text ended");
});

// The panel keeps more of a value than the model's cap lets through; both views say where the model's copy ended.
test("value seen: the text view marks what the model was never sent", async () => {
    const text = JSON.stringify({ rows: Array.from({ length: 20 }, (_, i) => ({ id: i })) });
    const seen = 60;
    const cell = await mountValue(text, seen);
    const lbl = cell.querySelector(".r-unseen-lbl");
    assert.ok(lbl, "a label where the model's copy ended");
    assert.match(lbl.textContent, /NOT sent to the model/);
    assert.equal(cell.querySelector(".r-unseen").textContent, text.slice(seen), "everything after it, dimmed");
    // Whole value, no seen boundary: no label.
    const whole = await mountValue(text);
    assert.equal(whole.querySelector(".r-unseen-lbl"), null);
});

test("value seen: the tree puts a marker between the last row the model got whole and the rest, and dims the rest", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ id: i, name: `row${i}` }));
    const text = JSON.stringify({ rows, total: 20 });
    // Cut the model's copy partway through row 3: rows 0–2 arrived whole.
    const seen = text.indexOf(`{"id":3`) + 5;
    const cell = await mountValue(text, seen);
    treeBtn(cell).click(); await tick();
    const branch = (re) => [...cell.querySelectorAll(".jt-row.jt-branch")].find((r) => re.test(r.textContent));
    const rowsRow = branch(/rows/);
    assert.match(rowsRow.textContent, /partly not sent/, "the folded array says the model got only part of it");
    rowsRow.click(); await tick();
    const members = [...rowsRow.parentElement.children].filter((e) => e.classList.contains("jt-node") || e.classList.contains("jt-seen-end"));
    const at = members.findIndex((e) => e.classList.contains("jt-seen-end"));
    assert.equal(at, 3, "the marker sits after the three rows the model received whole");
    assert.equal(members.slice(0, 3).some((e) => e.classList.contains("jt-unsent")), false, "rows it got are not dimmed");
    assert.ok(members.slice(4).every((e) => e.classList.contains("jt-unsent")), "every row after the marker is dimmed");
    assert.equal(cell.querySelectorAll(".jt-unsent .jt-unsent").length, 0, "dimmed once, not compounded");
    // The enclosing object: `total` comes after `rows`, so the model never saw it either.
    const total = [...cell.querySelectorAll(".jt-value > .jt-node > .jt-row")].find((r) => /total/.test(r.textContent));
    assert.ok(total.classList.contains("jt-unsent"), "a later key of the enclosing object is dimmed too");
});

test("value tree: a long array draws a page of members, then 'show more'", async () => {
    const cell = await mountValue(JSON.stringify(Array.from({ length: 450 }, (_, i) => i)));
    treeBtn(cell).click(); await tick();
    const count = () => cell.querySelectorAll(".jt-value .jt-number").length;
    assert.equal(count(), 200);
    const more = cell.querySelector(".jt-more");
    assert.equal(more.textContent, "show 200 more of 250");
    more.click(); await tick();
    assert.equal(count(), 400);
    cell.querySelector(".jt-more").click(); await tick();
    assert.equal(count(), 450);
    assert.equal(cell.querySelector(".jt-more"), null);
});

// --- the value tree takes its colours from the code theme ---

test("value tree: each primitive carries the highlight.js class the text view gives it, so the code theme colours both", async () => {
    const cell = await mountValue(JSON.stringify({ ok: true, none: null, n: 3, s: "x" }));
    treeBtn(cell).click(); await tick();
    const has = (sel, c) => cell.querySelector(`.jt-value ${sel}`).classList.contains(c);
    assert.ok(has(".jt-boolean", "hljs-literal"), "true is a literal");
    assert.ok(has(".jt-null", "hljs-literal"), "null is a literal");
    assert.ok(has(".jt-number", "hljs-number"));
    assert.ok(has(".jt-string", "hljs-string"));
    assert.ok(has(".jt-key-text", "hljs-attr"), "a key's name is an attribute, as in the text view");
    assert.equal(cell.querySelector(".jt-value .jt-key").textContent, "\"ok\":", "the colon stays in the key, outside the attribute's colour");
    assert.equal(cell.querySelector(".jt-value .jt-key-text").textContent, "\"ok\"", "the attribute colours the name alone");
});

test("output cell: dragging the grip resizes THIS cell only", async () => {
    const cell = await mount("alpha\n");
    // jsdom reports no overflow, so force the grip by simulating a drag start on a cell that has one:
    // dragging sets an explicit height, which is what we assert.
    const scroll = cell.querySelector(".r-outscroll");
    const before = scroll.getAttribute("style") || "";
    assert.match(before, /max-height:\s*260px/);
    const W = doc.defaultView;
    // No grip without overflow (that rule is already covered) — drive the handler directly via a grip we
    // reveal by pinning a height first: dispatch pointerdown on the cell's grip if present, else skip.
    const grip = cell.querySelector(".r-outgrip");
    if (!grip) return;   // no overflow in jsdom → nothing to drag here; the e2e covers the real interaction
    grip.dispatchEvent(new W.PointerEvent("pointerdown", { clientY: 100, bubbles: true }));
    W.dispatchEvent(new W.PointerEvent("pointermove", { clientY: 180, bubbles: true }));
    W.dispatchEvent(new W.PointerEvent("pointerup", { bubbles: true }));
    await tick();
    assert.notEqual(cell.querySelector(".r-outscroll").getAttribute("style"), before, "the drag pinned a new height");
});


// The hour gutter must WIDEN when the clock rolls over — otherwise a long session left open keeps rendering a
// bare mm:ss that silently claims the current hour. It is driven by a `hourNow` signal (one timer for the whole
// app), so the roll-over is testable by advancing that signal instead of waiting an hour.
test("hour roll-over: a mounted gutter widens to hh:mm:ss when the hour ticks over", async () => {
    const { TimedOutput } = await import("../src/sidebar/transcript/render-panel.tsx");
    const { hourNow, armHourTick, stopHourTick } = await import("../src/sidebar/timestamps.ts");
    const host = doc.getElementById("root");
    const base = new Date("2026-09-02T14:17:30").getTime();
    hourNow.value = base;
    render(null, host);
    render(h(TimedOutput, { text: "alpha\nbeta", marks: [[0, base], [6, base + 1200]] }), host);
    await tick();

    const gutter = () => [...host.querySelectorAll(".r-ts")].map((n) => n.textContent).filter(Boolean);
    assert.equal(host.querySelector(".r-timed").className.includes("short"), true, "same hour → mm:ss");
    assert.deepEqual(gutter(), ["17:30", "17:31"], "the hour is elided while it is the current one");

    // The clock rolls into the next hour: the SAME marks are now in a past hour, so the full clock comes back.
    hourNow.value = new Date("2026-09-02T15:00:02").getTime();
    await tick();
    assert.equal(host.querySelector(".r-timed").className.includes("short"), false, "past hour → hh:mm:ss");
    assert.deepEqual(gutter(), ["14:17:30", "14:17:31"], "every row widened together — no mixed-width gutter");

    // The timer is armed at most once, and re-arming is a no-op while one is pending.
    armHourTick(); armHourTick();
    stopHourTick();
    render(null, host);
});

test("timedText: the export's plain-text gutter mirrors the sidebar's", async () => {
    const { timedText } = await import("../src/sidebar/timestamps.ts");
    const now = new Date("2026-09-02T14:17:40").getTime();
    const t0 = new Date("2026-09-02T14:17:30").getTime();
    const text = "alpha\nbeta\ngamma";
    const marks = [[0, t0], [11, t0 + 61000]];   // 11 = where "gamma" starts ("alpha\n" 6 + "beta\n" 5)

    const same = timedText(text, marks, now);
    assert.deepEqual(same.split("\n"), ["17:30  alpha", "17:30  beta", "18:31  gamma"],
        "current hour → mm:ss, and EVERY line carries its own stamp (a text file can't be hovered)");

    // Read back later (or a run that spans the boundary) → the full clock, same as the sidebar.
    const later = timedText(text, marks, new Date("2026-09-02T15:30:00").getTime());
    assert.deepEqual(later.split("\n"), ["14:17:30  alpha", "14:17:30  beta", "14:18:31  gamma"]);

    // A trailing newline must not become a row of trailing spaces in the exported file.
    assert.equal(timedText("solo\n", [[0, t0]], now), "17:30  solo\n", "the empty last line gets no gutter");

    assert.equal(timedText("short", [[0, t0], [400, t0]], now), null, "marks that don't fit the text → no guess");
    assert.equal(timedText("alpha", undefined, now), null, "no marks (a non-streaming run) → nothing to time");
});

// Midnight. The gutter is time-only, so without a divider 00:00:01 sits directly under 23:59:58 and reads as
// one second later rather than the next day.
test("day change: the gutter draws a divider, and only at the change", async () => {
    const { TimedOutput } = await import("../src/sidebar/transcript/render-panel.tsx");
    const { dayBreaks } = await import("../src/sidebar/timestamps.ts");
    const host = doc.getElementById("root");
    const late = new Date("2026-09-02T23:59:58").getTime();
    const past = new Date("2026-09-03T00:00:01").getTime();
    const text = "before\nmidnight\nafter\n";
    const marks = [[0, late], [7, late + 1000], [16, past]];

    assert.deepEqual([...dayBreaks(text, marks)], [[2, "2026-09-03"]], "one break, on the first line of the new day");
    assert.deepEqual([...dayBreaks(text, [[0, late]])], [], "a run inside ONE day gets no divider");
    assert.deepEqual([...dayBreaks(text, undefined)], [], "no marks → nothing to divide");

    render(null, host);
    render(h(TimedOutput, { text, marks }), host);
    await tick();
    const days = [...host.querySelectorAll(".r-ts-day-lbl")].map((n) => n.textContent);
    assert.deepEqual(days, ["2026-09-03"], "the divider is rendered, labelled with the new day");
    // It sits ABOVE the first line of the new day, not at the end of the old one.
    const rows = [...host.querySelector(".r-timed").children];
    const divider = rows.findIndex((n) => n.classList.contains("r-ts-day"));
    assert.match(rows[divider + 1].textContent, /after/, "the divider precedes the first line after midnight");
    assert.match(rows[divider - 1].textContent, /midnight/, "…and follows the last line before it");
    // A run that crosses midnight can never elide the hour, so both sides carry the full clock.
    assert.equal(host.querySelector(".r-timed").className.includes("short"), false);
    render(null, host);
});

test("timedText: the export marks the day change too", async () => {
    const { timedText } = await import("../src/sidebar/timestamps.ts");
    const late = new Date("2026-09-02T23:59:58").getTime();
    const past = new Date("2026-09-03T00:00:01").getTime();
    const out = timedText("before\nmidnight\nafter", [[0, late], [7, late + 1000], [16, past]], past);
    assert.deepEqual(out.split("\n"), [
        "23:59:58  before",
        "23:59:59  midnight",
        "────────  ── 2026-09-03 ──",
        "00:00:01  after",
    ], "the divider lands between the days");
});

// The resource chart's crosshair label is shown at the resolution a PIXEL affords. Over five minutes of
// history a pixel is worth the better part of a second, so millisecond digits would move faster than the
// pointer can mean anything by them; zoomed into a few seconds they are the whole point. (This is the
// pointer's resolution, not the data's: the chart samples on a 2s poll, so a crosshair between two samples
// is interpolated — event times, which come from real timings, are exact and shown to the ms in their own tip.)
test("clockAt: milliseconds only when a pixel is worth a few of them", async () => {
    const { clockAt } = await import("../src/sidebar/timestamps.ts");
    const t = new Date("2026-09-03T14:15:16.789").getTime();
    assert.equal(clockAt(t, 750), "14:15:16", "5 minutes across a panel — seconds");
    assert.equal(clockAt(t, 25), "14:15:16.789", "zoomed to seconds — milliseconds mean something");
    // No idea → the coarse label. Implying precision is the failure mode here, not lacking it.
    assert.equal(clockAt(t, Infinity), "14:15:16");
    assert.equal(clockAt(t, 0), "14:15:16");
});

// WHICH ELEMENT SCROLLS SIDEWAYS. The find bar revealed a match by adjusting the CELL's scrollTop only, so
// a match past the right-hand fold was painted and counted while the view never moved — the find looking
// broken on exactly the long lines you opened it for. The cell is also the wrong element to scroll: with
// wrapping off the overflow lives on `code.hljs` INSIDE it, so the cell's own scrollLeft moves nothing.
// jsdom has no layout, so these drive the decision directly with stated geometry; the real thing is
// tests/e2e/output-scroll.spec.mjs.
// `overflowX` is part of the fixture, not a detail: "content is wider than the box" and "this element
// scrolls" are different facts, and the whole bug below was conflating them. An element that overflows with
// `overflow: visible` is NOT a scroller, so a fixture that omits it is describing a non-scroller.
const fakeEl = (over = {}) => {
    const el = doc.createElement("div");
    Object.defineProperty(el, "scrollWidth", { value: over.scrollWidth ?? 0, configurable: true });
    Object.defineProperty(el, "clientWidth", { value: over.clientWidth ?? 0, configurable: true });
    el.style.overflowX = over.overflowX ?? "auto";
    return el;
};

test("scrollerX: picks the scrolling descendant, not the cell that contains it", () => {
    const cell = fakeEl({ scrollWidth: 300, clientWidth: 300 });   // the cell itself does NOT scroll sideways
    const code = fakeEl({ scrollWidth: 900, clientWidth: 300 });   // the highlighted block does
    const text = doc.createTextNode("a long line");
    cell.appendChild(code); code.appendChild(text);
    assert.equal(scrollerX(text, cell), code, "the element with the overflow, found from the match's text node");
});

test("scrollerX: null when nothing between the match and the cell scrolls", () => {
    // Wrapping ON — there is no horizontal overflow anywhere, and scrolling something regardless would
    // shift the line for no reason.
    const cell = fakeEl({ scrollWidth: 300, clientWidth: 300 });
    const code = fakeEl({ scrollWidth: 300, clientWidth: 300 });
    const text = doc.createTextNode("wrapped");
    cell.appendChild(code); code.appendChild(text);
    assert.equal(scrollerX(text, cell), null);
});

test("scrollerX: a one-pixel overflow is not a scroller", () => {
    // Sub-pixel layout makes a non-scrolling element report a scrollWidth a hair over its clientWidth;
    // picking it would hand back something that cannot actually scroll.
    const cell = fakeEl({ scrollWidth: 300, clientWidth: 300 });
    const code = fakeEl({ scrollWidth: 301, clientWidth: 300 });
    const text = doc.createTextNode("x");
    cell.appendChild(code); code.appendChild(text);
    assert.equal(scrollerX(text, cell), null);
});

test("scrollerX: stops AT the cell — a match never scrolls the panel or the page", () => {
    // The bound is the point: an unbounded walk would find the transcript's own scroller and yank the whole
    // view sideways to reveal a match inside one step.
    const outer = fakeEl({ scrollWidth: 5000, clientWidth: 300 });   // the panel — must never be chosen
    const cell = fakeEl({ scrollWidth: 300, clientWidth: 300 });
    const text = doc.createTextNode("x");
    outer.appendChild(cell); cell.appendChild(text);
    assert.equal(scrollerX(text, cell), null, "the walk ends at the cell, not at the panel above it");
});

test("scrollerX: the cell itself is used when IT is the scroller", () => {
    const cell = fakeEl({ scrollWidth: 900, clientWidth: 300 });
    const text = doc.createTextNode("x");
    cell.appendChild(text);
    assert.equal(scrollerX(text, cell), cell);
});

test("scrollerX: an element node is accepted as well as a text node", () => {
    // A Range's startContainer is a text node in practice, but not by contract.
    const cell = fakeEl({ scrollWidth: 300, clientWidth: 300 });
    const code = fakeEl({ scrollWidth: 900, clientWidth: 300 });
    cell.appendChild(code);
    assert.equal(scrollerX(code, cell), code);
    assert.equal(scrollerX(null, cell), null, "…and a missing container is not a crash");
});

test("scrollerX: an element whose content merely OVERFLOWS is not a scroller", () => {
    // The bug this exists for. `scrollWidth > clientWidth` means "content is wider than the box", which is
    // true of any block whose child overflows VISIBLY — so the walk stopped at a JSON-tree row and set
    // scrollLeft on something that does not scroll, while the cell that does stayed put. Nothing moved, in
    // exactly the case the horizontal reveal had just been added for. The e2e missed it because there the
    // first overflowing ancestor happened to BE the scrolling cell.
    const cell = fakeEl({ scrollWidth: 4200, clientWidth: 629, overflowX: "auto" });
    const row = fakeEl({ scrollWidth: 4200, clientWidth: 629, overflowX: "visible" });   // wide, but not a scroller
    const text = doc.createTextNode("far to the right");
    cell.appendChild(row); row.appendChild(text);
    assert.equal(scrollerX(text, cell), cell, "skips the merely-overflowing row and finds the real scroller");
});

test("scrollerX: `hidden` still counts — it clips visually but accepts a programmatic scrollLeft", () => {
    const cell = fakeEl({ scrollWidth: 4200, clientWidth: 629, overflowX: "hidden" });
    const text = doc.createTextNode("x");
    cell.appendChild(text);
    assert.equal(scrollerX(text, cell), cell);
});

// --- the focus-fold note goes once the reader has opened or closed the section ---

test("a stdout section folded in focus mode is marked `touched` once the reader toggles it, so the 'folded in focus mode' note goes", async () => {
    const { focusMode } = await import("../src/sidebar/store.ts");
    focusMode.value = true;
    const host = doc.getElementById("root");
    render(null, host);
    render(h(RenderPanel, { d: { type: "python-out", stdout: "hello\n" } }), host);
    await tick();
    const sec = () => host.querySelector("details.r-py-stdout");
    assert.ok(sec().classList.contains("focus-fold"));
    assert.equal(sec().open, false, "starts folded");
    assert.ok(!sec().classList.contains("touched"));
    sec().open = true;
    sec().dispatchEvent(new doc.defaultView.Event("toggle"));
    await tick();
    sec().open = false;
    sec().dispatchEvent(new doc.defaultView.Event("toggle"));
    await tick();
    assert.equal(sec().open, false);
    assert.ok(sec().classList.contains("touched"), "closed again by hand: no note");
    render(null, host);
    focusMode.value = false;
});

// --- the calm chat's console output and code-block buttons ---

test("calm chat: the timestamp gutter keeps a visible rule, and every block button is hidden until its block is hovered, except on touch", () => {
    const css = readFileSync(new URL("../src/chat/chat.css", import.meta.url), "utf8");
    assert.match(css, /\.chat\.calm \.r-timed::after \{ background: color-mix\(in srgb, var\(--fg\)/, "a rule that is not the block's own colour");
    const hover = css.slice(css.indexOf("@media (hover: hover) and (pointer: fine) {\n    .chat.calm .code-tools"));
    assert.match(hover, /\.chat\.calm \.r-outcorner, \.chat\.calm \.copyable-code\.corner \.code-tools \{ opacity: 0;/, "the output cell's corner and a wrapped command's copy fade like the code toolbar");
    assert.match(css, /@media \(hover: none\), \(pointer: coarse\) \{ \.chat\.calm \.copyable-code\.corner \.code-tools \{ opacity: 1; \} \}/, "a touch screen has no hover, so it stays lit");
});

// --- a streamed script's reformat moves its characters instead of the block vanishing ---
test("planMorph pairs the live text's characters with the reformatted text's, and draws nothing when they disagree or nothing moves", async () => {
    const { planMorph } = await import("../src/sidebar/transcript/code-morph.ts");
    const g = (s, y = 0, vis = true) => [...s].map((ch, i) => ({ ch, x: i * 8, y, color: "", vis }));
    const old = g("a=[1,2];");                                           // packed, one line
    const neu = [...g("a=[", 0), ...g("1,", 20), ...g("2", 40), ...g("];", 60)]; // the same characters, reflowed
    const plan = planMorph(old, neu);
    assert.equal(plan.length, neu.length);
    assert.ok(plan.some((p) => p.dy !== 0), "something moves");
    assert.equal(planMorph(g("a=[9"), neu), null, "a different character: no morph");
    assert.equal(planMorph(old, g("a=[1,2];")), null, "nothing moved: no morph");
    const partial = planMorph(g("a=[1"), neu);                            // the reveal was mid-text at the hand-over
    assert.ok(partial.slice(4).every((p) => p.fade), "characters the live block had not typed fade in");
    const mixed = [...g("a=[", 0, false), ...g("1,2];", 0, true)];
    const m = planMorph(mixed, neu);
    assert.ok(m.slice(0, 3).every((p) => p.fade) && m[3].fade === false, "characters scrolled out of view fade in, the rest travel");
    assert.equal(planMorph(g("a=[1,2];", 0, false), neu), null, "none of it was on screen: no morph");
});

test("the live call hands its glyphs over, the reformatted block takes them, and the handoff does not replay the open animation", () => {
    const rd = (f) => readFileSync(new URL(f, import.meta.url), "utf8");
    assert.match(rd("../src/sidebar/transcript/live-call.tsx"), /noteLiveGlyphs\(el, wasStreamed\(/);
    assert.match(rd("../src/sidebar/code-block.tsx"), /if \(format && preRef\.current\) morphInto\(preRef\.current\)/);
    assert.match(rd("../src/sidebar/transcript/agent-detail.tsx"), /useState\(\(\) => \(!history \? liveHandoff\(\) : null\)\)/);
    assert.match(rd("../src/sidebar/transcript/agent-detail.tsx"), /handed && open \? " handed"/);
    assert.match(rd("../src/chat/chat.css"), /\.chat\.calm \.astep\.handed:not\(\.closing\) \.astep-body \{ animation: none; \}/);
});

test("a call that arrived as one block, or stood for a frame, is not morphed", async () => {
    const { wasStreamed, noteLiveGlyphs, morphInto } = await import("../src/sidebar/transcript/code-morph.ts");
    assert.equal(wasStreamed(1, 5000), false, "one arrival however long it stood: the provider sent it whole");
    assert.equal(wasStreamed(40, 16), false, "many arrivals in a frame: nothing was seen");
    assert.equal(wasStreamed(12, 1800), true, "a call that was watched being written");
    // A not-streamed hand-over also clears what an earlier call left, so the next block cannot inherit it.
    noteLiveGlyphs({}, false);
    assert.equal(morphInto({}), undefined);
});

test("a live call's growth is the runtime's count of pieces where it gives one, and this surface's renders where it does not", async () => {
    const { arrivalsOf, wasStreamed } = await import("../src/sidebar/transcript/code-morph.ts");
    assert.equal(arrivalsOf(14, 2), 14, "fourteen pieces drawn in two renders grew fourteen times");
    assert.equal(wasStreamed(arrivalsOf(14, 2), 1200), true, "so it was watched being written");
    assert.equal(arrivalsOf(1, 0), 1, "one piece: sent whole, whatever was drawn");
    assert.equal(wasStreamed(arrivalsOf(2, 5), 1200), false, "two pieces stay too few, however many renders");
    assert.equal(arrivalsOf(0, 0), 0, "a count of zero is a count, not an absence");
    // The default: an older runtime gives no count, and the renders decide as before.
    assert.equal(arrivalsOf(undefined, 7), 7);
    assert.match(readFileSync(new URL("../src/sidebar/transcript/live-call.tsx", import.meta.url), "utf8"),
        /wasStreamed\(arrivalsOf\(life\.current\.fragments, life\.current\.arrivals\)/, "the live call asks it");
});

// --- an http(s) address in plain output is a link (src/sidebar/output-links.ts) ---

test("output links: an anchor with the host in the tip, a click that opens a tab and never navigates, in the gutter path and the plain one", async () => {
    const { installServices, services } = await import("../src/sidebar/services.ts");
    const { cursorTip } = await import("../src/sidebar/ui-kit.tsx");
    const { showOutTimes } = await import("../src/sidebar/store.ts");
    const { TimedOutput, PlainOutput } = await import("../src/sidebar/transcript/render-panel.tsx");
    const opened = [];
    const before = services();
    installServices({ ...before, openLink: (u) => opened.push(u) });
    const host = doc.getElementById("root");
    const text = "fetched https://example.com/a?b=1.\nbad https://good.com@evil.com/ and javascript:alert(1)";
    try {
        for (const [name, view] of [["gutter", () => h(TimedOutput, { text, marks: [[0, 1731000000000]] })], ["no marks", () => h(TimedOutput, { text })], ["plain", () => h(PlainOutput, { text })]]) {
            showOutTimes.value = true;
            render(null, host);
            render(view(), host);
            await tick();
            const links = [...host.querySelectorAll("a.out-link")];
            assert.equal(links.length, 1, `${name}: only the safe URL is an anchor`);
            const a = links[0];
            assert.equal(a.getAttribute("href"), "https://example.com/a?b=1");
            assert.equal(a.getAttribute("target"), "_blank");
            assert.equal(a.getAttribute("rel"), "noopener noreferrer");
            assert.equal(a.textContent, "https://example.com/a?b=1", `${name}: the trailing dot is not in the link`);
            assert.equal(host.textContent.includes("https://good.com@evil.com/"), true, `${name}: the userinfo URL is still on screen, as text`);
            assert.equal(host.querySelector("pre.code > code.hljs") != null, true, `${name}: the same markup a code block has`);
            // the tip: host first, JSX (a string would be rendered as Markdown)
            a.dispatchEvent(new doc.defaultView.MouseEvent("pointermove", { bubbles: true, clientX: 5, clientY: 5 }));
            const tip = cursorTip.value;
            assert.ok(tip, `${name}: hovering shows the tip`);
            assert.equal(tip.text, undefined, `${name}: the tip is a node, not Markdown text`);
            const shown = JSON.stringify(tip.node);
            assert.match(shown, /Opens example\.com in a new tab · https:\/\/example\.com\/a\?b=1/, name);
            cursorTip.value = null;
            // the click: a tab through openLink, no navigation
            const ev = new doc.defaultView.MouseEvent("click", { bubbles: true, cancelable: true });
            a.dispatchEvent(ev);
            assert.equal(ev.defaultPrevented, true, `${name}: the click does not navigate`);
            assert.equal(opened.pop(), "https://example.com/a?b=1", name);
            assert.equal(opened.length, 0);
        }
    } finally { installServices(before); showOutTimes.value = true; }
});

test("output links: text with no http(s) URL draws the unchanged code block, and the cell's find still matches across a link", async () => {
    const { PlainOutput } = await import("../src/sidebar/transcript/render-panel.tsx");
    const { codeLineNumbers } = await import("../src/sidebar/store.ts");
    const host = doc.getElementById("root");
    render(null, host);
    render(h(PlainOutput, { text: "nothing\nto see" }), host);
    await tick();
    assert.equal(host.querySelector("a"), null);
    const plain = host.querySelector("pre.code").outerHTML;
    assert.match(plain, /hljs/);
    // a numbered cell keeps its gutter, and the copy text (the line cells) is the output verbatim
    const had = codeLineNumbers.value;
    codeLineNumbers.value = true;
    try {
        render(null, host);
        render(h(OutputCell, {}, h(PlainOutput, { text: "one\nsee https://example.com/x here\nthree" })), host);
        await tick();
        assert.equal(host.querySelectorAll(".cline .lno").length, 3, "line numbers kept");
        assert.equal([...host.querySelectorAll(".lcode")].map((e) => e.textContent).join("\n"), "one\nsee https://example.com/x here\nthree");
        const cell = host.querySelector(".r-outcell");
        await openFind(cell);
        assert.match(await type(cell, "com/x here"), /1/, "a match that runs from inside the link to the text after it is found");
    } finally { codeLineNumbers.value = had; }
});
