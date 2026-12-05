// The affordances on a rendered code block (sidebar/render-panel.tsx CodeTools + the margin notes in
// ui-kit's Code). Rendered directly, no app: what is pinned is that the annotation is drawn BESIDE the
// code and never in it, that hiding notes does not throw the call away, and that the button says what it
// can actually do.
import { test, before, after } from "node:test";
import assert from "node:assert";
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";
const require_ = createRequire(import.meta.url);

let h, render, RenderPanel, store, summaries, doc, sent;

before(async () => {
    // A real `url`: localStorage throws on an opaque origin, and the bench button writes to it.
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { pretendToBeVisual: true, url: "https://example.test/" });
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.localStorage = dom.window.localStorage;
    doc = dom.window.document;
    sent = [];
    globalThis.chrome = {
        runtime: { sendMessage: (msg, cb) => { sent.push({ msg, cb }); }, lastError: null },
        storage: { local: { get: () => {}, set: () => {} }, sync: { get: () => {}, set: () => {} } },
    };
    ({ h, render } = require_("preact"));
    // Rendered without the app, so this test is the entry point: it installs the extension frames' services, as
    // app.tsx does, and the explain call reaches the mocked `chrome.runtime` above.
    (await import("../src/sidebar/services.ts")).installServices((await import("../src/sidebar/services-ext.ts")).extensionServices);
    ({ RenderPanel } = await import("../src/sidebar/transcript/render-panel.tsx"));
    store = await import("../src/sidebar/store.ts");
    summaries = await import("../src/sidebar/transcript/summaries.tsx");
});
after(() => { try { globalThis.window?.close(); } catch { /* already gone */ } });

const tick = () => new Promise(r => setTimeout(r, 40));
const KEY = "h1:7";
const ctx = { hash: "h1", seq: 7, result: "42\n" };

// A python-in descriptor with a body worth annotating.
const PY = { type: "python-in", mode: "script", code: "import numpy as np\ntotal = np.arange(10).sum()\nreturn int(total)" };

const mount = async (d, withCtx = true) => {
    const host = doc.getElementById("root");
    render(null, host);
    render(h(RenderPanel, { d, ctx: withCtx ? ctx : undefined }), host);
    await tick();
    return host;
};
const reset = () => {
    summaries.codeNotes.delete(KEY);
    summaries.notesState.delete(KEY);
    summaries.notesHidden.delete(KEY);
    sent.length = 0;
    store.config.value = { ...store.config.value, utilityModel: "qwen3.5:4b" };
};

test("no step context (an export, a preview) → no tools at all", async () => {
    reset();
    const host = await mount(PY, false);
    assert.equal(host.querySelector(".code-tools"), null);
    assert.ok(host.querySelector("pre.code"), "the code itself still renders");
});

test("without a utility model the explain button is present but disabled, and says why", async () => {
    reset();
    store.config.value = { ...store.config.value, utilityModel: "" };
    const host = await mount(PY);
    const btn = host.querySelector(".code-tool");
    assert.ok(btn.disabled);
    assert.match(btn.querySelector(".tt-pop").textContent, /needs a utility model: set one in Settings/);
});

test("explain asks the UTILITY model, over the lines the reader is shown", async () => {
    reset();
    const host = await mount(PY);
    host.querySelector(".code-tool").click();
    await tick();
    assert.equal(sent.length, 1);
    const { payload } = sent[0].msg;
    assert.equal(sent[0].msg.type, "FETCH_LLM");
    assert.equal(payload.extend, "utility");
    assert.ok(payload.schema, "constrained by a schema, not parsed out of prose");
    // Numbered against the DISPLAYED source: the reader sees three lines, so the model is given three.
    assert.match(payload.messages[1].content, /1\|import numpy as np/);
    assert.match(payload.messages[1].content, /3\|return int\(total\)/);
    // Given what it produced, so the gloss can say what a line FOUND.
    assert.match(payload.messages[1].content, /It produced:\n42/);
});

test("a landed note is drawn beside its line, and the SOURCE is untouched", async () => {
    reset();
    const host = await mount(PY);
    host.querySelector(".code-tool").click();
    await tick();
    sent[0].cb({ data: JSON.stringify({ notes: [{ line: 2, note: "sums 0..9 with `numpy`" }] }) });
    await tick();
    const notes = host.querySelectorAll(".lnote");
    assert.equal(notes.length, 1);
    assert.match(notes[0].textContent, /sums 0\.\.9/);
    // Rendered through the markdown renderer (backticks → <code>), per the inline-prose rule.
    assert.ok(notes[0].querySelector("code"), "the note goes through the markdown renderer");
    // The code lines are still exactly the three the model ran — a note is a SIBLING of a line, never
    // inserted into it, which is what keeps py-format's line map (and every traceback) valid.
    const lines = [...host.querySelectorAll(".cline")].map(el => el.querySelector(".lcode").textContent);
    assert.deepEqual(lines, ["import numpy as np", "total = np.arange(10).sum()", "return int(total)"]);
    assert.deepEqual([...host.querySelectorAll(".lno")].map(e => e.textContent), ["1", "2", "3"]);
});

test("a note's links and images draw as text, and its formula still draws (ruling 163: the Explain model reads tool output)", async () => {
    // The annotator's prompt carries 600 characters of the step's output, which a page can write, so a link in a note is
    // the one actionable thing a hostile output could put beside the code. Links and images are off in a note; math is on.
    reset();
    const host = await mount(PY);
    host.querySelector(".code-tool").click();
    await tick();
    const notes = [
        { line: 1, note: "see [the docs](https://evil.example/login) or https://evil.example/raw" },
        { line: 2, note: "open [settings](window-ml:settings/server) ![x](https://evil.example/p.png)" },
        { line: 3, note: "sums $\\sum_i x_i$ over the range" },
    ];
    sent[0].cb({ data: JSON.stringify({ notes }) });
    await tick();
    const drawn = [...host.querySelectorAll(".lnote")];
    assert.equal(drawn.length, 3);
    for (const el of drawn) {
        assert.equal(el.querySelector("a, img, button, .md-link, .md-addr"), null, el.innerHTML);
    }
    assert.match(drawn[0].textContent, /\[the docs\]\(https:\/\/evil\.example\/login\)/, "a link reads as its text");
    assert.match(drawn[0].textContent, /https:\/\/evil\.example\/raw/, "a bare URL reads as text");
    assert.match(drawn[1].textContent, /\[settings\]\(window-ml:settings\/server\)/);
    assert.match(drawn[1].textContent, /!\[x\]\(https:\/\/evil\.example\/p\.png\)/, "an image reads as its text");
    assert.ok(drawn[2].querySelector(".katex"), "a formula still draws");
});

test("notes hide and come back WITHOUT a second call", async () => {
    reset();
    summaries.codeNotes.set(KEY, [{ line: 1, note: "imports numpy" }]);
    const host = await mount(PY);
    assert.equal(host.querySelectorAll(".lnote").length, 1);
    const toggle = host.querySelector(".code-tool");
    assert.match(toggle.textContent, /notes/);
    toggle.click(); await tick();
    assert.equal(host.querySelectorAll(".lnote").length, 0, "hidden");
    assert.equal(sent.length, 0, "hiding does not re-ask");
    host.querySelector(".code-tool").click(); await tick();
    assert.equal(host.querySelectorAll(".lnote").length, 1, "back, from the same call");
    assert.equal(sent.length, 0);
});

test("a reply with nothing usable becomes a retry, not a silently dead button", async () => {
    reset();
    const host = await mount(PY);
    host.querySelector(".code-tool").click();
    await tick();
    sent[0].cb({ data: "sorry, I can't do that" });
    await tick();
    assert.equal(host.querySelectorAll(".lnote").length, 0);
    const btn = host.querySelector(".code-tool");
    assert.match(btn.textContent, /retry/);
    assert.ok(!btn.disabled);
});

test("python offers the bench, javascript offers a copy", async () => {
    reset();
    const py = await mount(PY);
    assert.match(py.querySelector(".code-tools").textContent, /bench/);
    reset();
    const js = await mount({ type: "code", text: "const x = 1;\nreturn x;", lang: "javascript" });
    // By its accessible NAME: the copy is an icon (the same glyph the raw view uses), so its label is the thing
    // to assert — what a screen reader and a keyboard user get, rather than whatever the glyph renders as.
    assert.ok(js.querySelector('.code-tool[aria-label="Copy this code"]'), "the JS path offers a copy");
    assert.doesNotMatch(js.querySelector(".code-tools").textContent, /bench/);
});

test("the bench button hands over the script and opens the DRAWER, keeping you where you are", async () => {
    // NOT the full page. You press this FROM a step, to compare against that step — sending you to a view
    // that replaces the transcript is exactly the trip the drawer exists to stop, and it is what this did
    // before `openBench` became the one opener. The dock is a remembered preference, so the full-page case
    // is the next test rather than a special case here.
    reset();
    store.benchDock.value = "drawer";
    store.benchOpen.value = false;
    store.view.value = { name: "detail", hash: "h1" };
    const host = await mount(PY);
    [...host.querySelectorAll(".code-tool")].find(b => /bench/.test(b.textContent)).click();
    await tick();
    assert.equal(localStorage.getItem(store.BENCH_CODE_KEY), PY.code, "the script is handed over");
    assert.equal(store.benchOpen.value, true, "…the bench opens");
    assert.equal(store.view.value.name, "detail", "…and you are still reading the step you pressed it from");
    store.view.value = { name: "list" };
});

test("…and it honours the dock: with full-page remembered, it goes there and remembers the way back", async () => {
    reset();
    store.benchDock.value = "full";
    store.benchOpen.value = false;
    store.view.value = { name: "detail", hash: "h1" };
    const host = await mount(PY);
    [...host.querySelectorAll(".code-tool")].find(b => /bench/.test(b.textContent)).click();
    await tick();
    assert.equal(store.view.value.name, "bench");
    assert.deepEqual(store.viewReturn.value, { name: "detail", hash: "h1" }, "…so `back` is a return");
    store.benchDock.value = "drawer"; store.view.value = { name: "list" };
});

test("the HOST decides: a host with no side calls and no bench disables explain and offers copy, whatever this browser's config says", async () => {
    reset();   // a utility model IS configured here
    const services = await import("../src/sidebar/services.ts");
    const ext = (await import("../src/sidebar/services-ext.ts")).extensionServices;
    // A chat page over a runtime without `sideCalls` answers the seam's questions for that session, not for this browser.
    services.installServices({ ...ext, sideCalls: () => false, bench: false });
    try {
        const host = await mount(PY);
        const [explain, second] = host.querySelectorAll(".code-tool");
        assert.ok(explain.disabled, "no side calls on the session's runtime");
        assert.equal(second.getAttribute("aria-label"), "Copy this code", "no bench to hand the script to, so the second button copies");
        explain.click();
        await tick();
        assert.equal(sent.length, 0, "nothing reached the extension's utility model");
    } finally {
        services.installServices(ext);
    }
});
