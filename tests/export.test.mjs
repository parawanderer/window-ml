"use strict";
// Export: an agent run's composer attachments (the task's pasted image + a follow-up say's image) must
// come out as PNG sidecars in the zip, referenced from run.md — the same treatment as look/step images.
import { test } from "node:test";
import assert from "node:assert";
import "./stub-css.mjs";   // export.ts imports a bundled .css (hljs theme) — stub it (both loader paths) BEFORE the import below
const { serializeSession, sessionToHtml } = await import("../src/sidebar/export/export.ts");

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("agent session: task image + follow-up (say) image export as PNG sidecars referenced from run.md", () => {
    const s = {
        hash: "abc", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2,
        status: "ok", turns: [], steps: [],
        task: "look at this", taskImages: [PNG],
        says: [{ text: "and this?", ts: 3, atStep: 0, images: [PNG] }],
        answers: [{ text: "done", ts: 4, atStep: 0, status: "ok" }],
    };
    const { md, images } = serializeSession(s);
    const names = images.map(i => i.name);
    assert.ok(names.some(n => n.includes("task-img-1")), `expected a task-img sidecar, got ${names.join()}`);
    assert.ok(names.some(n => n.includes("say-0-img-1")), `expected a say-image sidecar, got ${names.join()}`);
    assert.ok(images.every(i => i.bytes && i.bytes.length > 0), "each sidecar carries decoded PNG bytes");
    assert.match(md, /task-img-1\.png/, "run.md references the task image");
    assert.match(md, /say-0-img-1\.png/, "run.md references the follow-up image");
});

test("fetch_url `ask`: the question + who-answered + tokens export in BOTH Markdown and PDF (one walk, two sinks)", () => {
    const s = {
        hash: "ask1", kind: "agent", model: "qwen3", tag: "session", createdTs: 1, lastTs: 2, status: "ok",
        turns: [], task: "check the server", answers: [{ text: "done", ts: 9, atStep: 1, status: "ok" }],
        steps: [{
            step: 1, localStep: 1, tool: "fetch_url",
            arguments: { url: "https://ani.sidestore.io/", ask: "Does it look like a valid anisette token or an error?" },
            result: "Fetched https://ani.sidestore.io/ - HTTP 200.\n\nAnswer:\nIt is not a token.",
            renderIn: { type: "action", verb: "fetch", target: "https://ani.sidestore.io/", ask: "Does it look like a valid anisette token or an error?", answeredBy: "gemma4:e2b", tokens: 572, askBody: '{"error":"unauthorized: invalid client"}', askBodyLang: "json" },
        }],
    };
    const { md } = serializeSession(s);
    // The HTML sink syntax-highlights the In block, so strip tags to compare the TEXT (parity is about content).
    const htmlText = sessionToHtml(s, "run").replace(/<[^>]+>/g, "").replace(/&quot;/g, '"');
    for (const [fmt, out] of [["markdown", md], ["pdf/html", htmlText]]) {
        assert.match(out, /Model asked: “Does it look like a valid anisette token/, `${fmt} shows the full question`);
        assert.match(out, /Answered by gemma4:e2b/, `${fmt} shows who answered`);
        assert.match(out, /572 tokens/, `${fmt} shows the tokens the answer spent`);
        // The in-the-middle step: the raw content the reader saw is exported in BOTH sinks.
        assert.match(out, /content read by the model/, `${fmt} labels the raw content block`);
        assert.match(out, /unauthorized: invalid client/, `${fmt} includes the raw content the reader read`);
    }
});

test("@tool citations in an answer RESOLVE to the cited step's output; unresolved ones show a note; raw kept", async () => {
    const { toolToken } = await import("../src/util.ts");
    const hash = "run12345";
    const id = toolToken(hash, 1);   // the token for step seq 1
    const s = {
        hash, kind: "agent", model: "qwen3", tag: "session", createdTs: 1, lastTs: 2, status: "ok", turns: [], answers: [],
        summary: `The count is ![n](@tool:${id}:out) and a bogus ![x](@tool:beefeec:out).`,
        steps: [{ step: 1, seq: 1, tool: "exec", token: id, arguments: { js: "x" }, result: "9",
            renderOut: { type: "code", text: "COUNT_RESULT_42", lang: "text" } }],
    };
    const { md } = serializeSession(s);
    assert.match(md, /COUNT_RESULT_42/, "the cited step's Out is inlined at the token");
    assert.match(md, /⟨unresolved @tool:beefeec/, "a hallucinated token shows a visible unresolved note");
    assert.match(md, /Answer · raw \(as the model wrote it\)/, "the literal answer stays recoverable");
    assert.match(md, new RegExp(`@tool:${id}:out`), "the raw disclosure keeps the literal link");
});

test("@tool :out of a python SCALAR renders the CLEAN value in the ANSWER, not the model-facing prelude", async () => {
    // The python result string carries a model-facing prelude ("[loaded, reference directly] … df."); the
    // structured descriptor's `value` is the clean "6260". The citation must render the CLEAN value — via the
    // descriptor field, not a regex, and not `step.result`. (The step TRACE keeps the model-facing result per the
    // raw-view rule, so we isolate the ANSWER section.)
    const { toolToken } = await import("../src/util.ts");
    const hash = "pyrun01";
    const id = toolToken(hash, 1);
    const s = {
        hash, kind: "agent", model: "qwen", tag: "session", createdTs: 1, lastTs: 2, status: "ok", turns: [], answers: [],
        summary: `The grand total is ![total](@tool:${id}:out).`,
        steps: [{ step: 1, seq: 1, tool: "python_exec", token: id,
            result: "[loaded, reference directly] a 12×6 DataFrame → `df`.\n\n6260",
            renderOut: { type: "python-out", value: "6260" } }],
    };
    const { md } = serializeSession(s);
    const answerPart = md.slice(md.indexOf("## Answer"));   // the trace (with the model-facing result) is above this
    assert.match(answerPart, /6260/, "the clean value is rendered at the citation");
    assert.doesNotMatch(answerPart, /loaded, reference directly/, "the model-facing prelude is NOT in the citation render");
});

test("a step's model-facing Out (with an @tool token line) stays recoverable in BOTH sinks (raw-view rule)", () => {
    const s = {
        hash: "tt1", kind: "agent", model: "qwen3", tag: "session", createdTs: 1, lastTs: 2, status: "ok",
        turns: [], task: "count elements", answers: [{ text: "9", ts: 9, atStep: 1, status: "ok" }],
        steps: [{
            step: 1, localStep: 1, seq: 1, tool: "exec",
            arguments: { js: "document.querySelectorAll('*').length" },
            result: "9",   // the CLEAN Out (pretty view)
            // what the model ACTUALLY saw — the clean result PLUS the appended token line
            modelResult: "9\n\n[output token @tool:e7ed9fa — cite this exact result …]",
            renderIn: { type: "code", text: "document.querySelectorAll('*').length", lang: "javascript" },
        }],
    };
    const { md } = serializeSession(s);
    const htmlText = sessionToHtml(s, "run").replace(/<[^>]+>/g, "").replace(/&quot;/g, '"');
    for (const [fmt, out] of [["markdown", md], ["pdf/html", htmlText]]) {
        assert.match(out, /Out · raw \(as the model saw it\)/, `${fmt} discloses the model-facing Out`);
        assert.match(out, /@tool:e7ed9fa/, `${fmt} keeps the token line the model saw`);
    }
});

test("PDF/HTML sink TYPESETS math (prose $…$/$$…$$ + a | latex / auto-latex citation); .md keeps it raw", async () => {
    const { toolToken } = await import("../src/util.ts");
    const hash = "mathrun1";
    const id = toolToken(hash, 1);
    const s = {
        hash, kind: "agent", model: "gemma", tag: "session", createdTs: 1, lastTs: 2, status: "ok", turns: [], answers: [],
        // prose display + inline math, an explicit `| latex` cite, AND an auto-latex cite (python-out latex flag, no pipe).
        summary: "With root $r = 2$:\n\n$$y_h(x) = C_1 x^2$$\n\nThe derivative is ![d](@tool:" + id + ":out | latex) and also ![a](@tool:" + id + ":out).",
        steps: [{ step: 1, seq: 1, tool: "python_exec", token: id, result: "x^{2} e^{x}",
            renderOut: { type: "python-out", value: "x^{2} e^{x}", latex: true } }],
    };
    const html = sessionToHtml(s, "run");
    // KaTeX ran: rendered spans present, and the raw TeX source is NOT sitting as literal text in the body.
    assert.match(html, /class="katex/, "the PDF/HTML sink renders KaTeX for prose math + latex citations");
    const bodyText = html.slice(html.indexOf('<div class="doc"')).replace(/<[^>]+>/g, "");
    assert.ok(!bodyText.includes("$$y_h(x)"), "the raw $$…$$ prose is typeset, not shown literally");
    // The .md sink keeps the math notation literal (a coding assistant reads raw TeX).
    const { md } = serializeSession(s);
    assert.match(md, /\$\$y_h\(x\) = C_1 x\^2\$\$/, ".md keeps the display-math source literal");
    assert.ok(!md.includes("class=\"katex"), ".md does not run KaTeX");
});

import { config } from "../src/sidebar/store.ts";
import { BUILD_INFO } from "../src/build-info.gen.ts";

test("run export: build hash + system-prompt size tag; tool defs gated on the setting (both sinks)", () => {
    const s = {
        hash: "bh1", kind: "agent", model: "qwen3", tag: "session", createdTs: 1, lastTs: 2, status: "ok",
        turns: [], steps: [], task: "do it", answers: [{ text: "done", ts: 9, atStep: 0, status: "ok" }],
        agentConfig: {
            system: "You are an automation agent.", customSystem: false, maxSteps: 5, think: null, env: true, vision: null,
            tools: [{ name: "click", requiresApproval: true, description: "Click an element.", parameters: { type: "object", properties: { selector: { type: "string" } }, required: ["selector"] } }],
        },
    };
    // The build stamp rides the top-of-run meta in BOTH formats — pinnable to a build when reproducing.
    for (const out of [serializeSession(s).md, sessionToHtml(s, "run")]) {
        assert.ok(out.includes(BUILD_INFO.shortCommit), "the run export carries the build's short commit");
        assert.match(out.replace(/<[^>]+>/g, ""), /System prompt.*chars.*~.*tokens/s, "the system prompt is annotated with its char + token cost");
    }
    // OFF by default → no tool-definitions dump.
    config.value = { ...config.value, exportToolDefs: false };
    assert.doesNotMatch(serializeSession(s).md, /Tool definitions/, "off by default: no tool-defs dump");
    // ON → the full definitions (JSON, with parameters) appear, annotated with their cost.
    config.value = { ...config.value, exportToolDefs: true };
    try {
        const md = serializeSession(s).md;
        assert.match(md, /Tool definitions \(1\).*chars.*~.*tokens/s, "on: the tool-defs section with its size tag");
        assert.match(md, /"Click an element\."/, "the tool description is dumped");
        assert.match(md, /"selector"/, "the parameter schema is dumped");
        assert.match(sessionToHtml(s, "run").replace(/<[^>]+>/g, "").replace(/&quot;/g, '"'), /Tool definitions/, "the PDF/HTML sink includes it too");
    } finally {
        config.value = { ...config.value, exportToolDefs: false };   // don't leak the toggle to other tests
    }
});

test("agent run stats (cumulative tokens + generation rate) export into the run header — md + PDF parity", () => {
    const s = {
        hash: "st", kind: "agent", model: "qwen3", tag: "session", createdTs: 1, lastTs: 2, status: "ok",
        turns: [], task: "compute the totals", answers: [{ text: "done", ts: 9, atStep: 2, status: "ok" }],
        steps: [
            { step: 1, tool: "python_exec", arguments: { code: "1" }, result: "1", usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, evalMs: 1000 } },
            { step: 2, thought: "final", usage: { promptTokens: 140, completionTokens: 40, totalTokens: 180, evalMs: 1000 } },
        ],
    };
    const { md } = serializeSession(s);
    assert.match(md, /Tokens/, "the run header carries a token line");
    assert.match(md, /240 in · 60 out/, "cumulative in/out summed across both calls");
    assert.match(md, /30\.0 tok\/s/, "60 out tokens ÷ 2s eval = 30 tok/s");
    assert.match(md, /Ollama generation time/, "and the rate's provenance/basis is recorded");
    const html = sessionToHtml(s, "run-stats-test");
    assert.match(html, /240 in/, "the PDF/HTML sink carries the same stats (parity)");
});

// Per-line PRODUCED-AT timestamps: the sidebar draws them as an unselectable gutter, so the render-in-both
// surfaces rule says the export must carry them too — but NOT folded into the Out block, or a copied log would
// be un-pasteable. They ride a separate collapsed block beside the verbatim output.
test("streamed output: the export carries a timed view BESIDE the verbatim Out (both sinks)", () => {
    const t0 = new Date("2026-09-02T14:17:30").getTime();
    const stdout = "alpha\nbeta\ngamma\n";
    const s = {
        hash: "ts1", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok",
        turns: [], task: "stream some output", answers: [{ text: "done", ts: 9, atStep: 1, status: "ok" }],
        steps: [{
            step: 1, localStep: 1, tool: "python_exec", arguments: { code: "print('alpha')" },
            result: stdout,
            streamMarks: [[0, t0], [6, t0 + 1200], [11, t0 + 3600000]],   // the third line lands an hour later
            renderOut: { type: "python-out", stdout },
        }],
    };
    const { md } = serializeSession(s);
    assert.match(md, /Out · timed \(when each line was produced\)/, "the timed view is present, in its own disclosure");
    // The run spans an hour boundary → the FULL clock, so no line can be misread as the wrong hour.
    assert.match(md, /14:17:30 {2}alpha/, "line 1 carries the executor's stamp");
    assert.match(md, /14:17:31 {2}beta/, "line 2 carries its own (a later mark within the same burst)");
    assert.doesNotMatch(md, /^ +$/m, "no line is left as trailing whitespace (the log's final newline)");
    assert.match(md, /15:17:30 {2}gamma/, "line 3 shows the hour it actually landed in");
    // The verbatim output is still there, untouched — a copy from the Out block yields clean text.
    assert.ok(md.includes("\nalpha\nbeta\ngamma\n"), "the raw Out survives without a gutter baked into it");
    // Same content through the HTML/PDF sink.
    const html = sessionToHtml(s, "ml-agent-ts1");
    assert.match(html, /Out · timed/, "the PDF sink emits it too");
    assert.match(html.replace(/<[^>]+>/g, ""), /14:17:30\s+alpha/);
});

test("non-streaming run: no marks means no timed block (never a guessed timestamp)", () => {
    const s = {
        hash: "ts2", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok",
        turns: [], task: "run once", answers: [{ text: "done", ts: 9, atStep: 1, status: "ok" }],
        steps: [{ step: 1, localStep: 1, tool: "python_exec", arguments: { code: "print(1)" },
                  result: "1\n", renderOut: { type: "python-out", stdout: "1\n" } }],
    };
    const { md } = serializeSession(s);
    assert.doesNotMatch(md, /Out · timed/, "a run that never streamed has nothing to time");
    assert.match(md, /1/, "the output itself still exports");
});

test("agent session: a resume is a divider in run.md, and names what it lost", () => {
    // A static export cannot hover, so what the panel puts in the divider's tooltip is written out here: the
    // seam is the moment everything above it stopped describing the page it is on.
    const s = {
        hash: "abc", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 200_000,
        status: "ok", turns: [], task: "read it",
        steps: [{ step: 1, seq: 1, ts: 1000, tool: "findByText", arguments: { text: "hi" }, result: "found" }],
        answers: [{ text: "done", ts: 2000, atStep: 1, status: "ok" }],
        resumes: [{
            id: "abc-r1", ts: 174_800_000, url: "https://new.example/page", fromUrl: "https://old.example/",
            afterMs: 172_800_000, dropped: ["the page's state object", "approval grants"],
        }],
    };
    const { md } = serializeSession(s);
    assert.match(md, /resumed on https:\/\/new\.example\/page \(was https:\/\/old\.example\/\) · after 2d/);
    assert.match(md, /did not survive the resume: the page's state object; approval grants/);
    // After the turn's answer, which is when it happened — not before the run had said anything.
    assert.ok(md.indexOf("done") < md.indexOf("resumed on"), "the seam follows the answer it came after");
});

// --- a resume with no tab: the divider's `url` is absent (TABLESS_RUN.md, "Resuming with no page") ---

test("UPGRADE: run.md writes a resume with no tab (no `url`) as such, beside an old one that names its page", () => {
    const s = {
        hash: "abd", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 200_000,
        status: "ok", turns: [], task: "read it", steps: [],
        answers: [{ text: "done", ts: 2000, status: "ok" }],
        resumes: [
            { id: "abd-r1", ts: 100_000, url: "https://new.example/page", afterMs: 60_000, dropped: ["approval grants"] },
            { id: "abd-r2", ts: 174_800_000, fromUrl: "https://old.example/", afterMs: 172_800_000, dropped: ["approval grants"] },
        ],
    };
    const { md } = serializeSession(s);
    assert.match(md, /resumed on https:\/\/new\.example\/page · after 1m/);
    assert.match(md, /resumed with no tab \(was https:\/\/old\.example\/\) · after 2d/);
    assert.doesNotMatch(md, /undefined/);
});

// --- how an approval decision reads ---

test("every approval decision has its own note, and only a denial reads as one", async () => {
    const { APPROVAL_NOTE, approvalNote } = await import("../src/sidebar/export/export.ts");
    // Enumerated from the contract's union, not sampled: a value missing here is a type error in export.ts.
    const all = ["readonly", "sandbox", "same-origin", "consented", "self-source", "user", "denied", "skipped", "cancelled"];
    assert.deepStrictEqual(Object.keys(APPROVAL_NOTE).sort(), [...all].sort());
    for (const a of all) assert.equal(/denied/.test(approvalNote(a)), a === "denied", `${a}: ${approvalNote(a)}`);
    assert.equal(approvalNote("from-the-future"), "decided: from-the-future", "an unknown value is named, never called a denial");
});

// --- a table held as a prefix of its source ---

// A page's table cut to pageRead's caps (#629), a stored table's preview, a python frame past its preview: `rows` is the
// first part, `rowCount` the source's. Both sinks print the rows they have, so each has to say they are the first part,
// or a reader takes a prefix for the table, as the sidebar's view already refuses to (render-panel.tsx `PyDfTable`).
test("a nested ask exports as a note naming what it would run and how it ended, its facts beside it; every state has a note", async () => {
    const { ASK_NOTE, askNote } = await import("../src/sidebar/export/export.ts");
    const all = ["pending", "allowed", "denied", "cancelled", "timeout", "unattended", "ended", "limit"];
    assert.deepStrictEqual(Object.keys(ASK_NOTE).sort(), [...all].sort());
    const a = { id: "a1", kind: "sh", facts: { argv: ["git", "status"], sandboxed: true }, state: "denied", raisedAt: 1000, answeredAt: 4000, note: "not now" };
    assert.equal(askNote(a), "asked (sh: git status): denied by user after 3 s — “not now”");
    const s = { hash: "abc", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok", turns: [], task: "t",
        steps: [{ step: 1, seq: 1, ts: 1, tool: "exec", arguments: { js: "x" }, result: "0", approval: "user", asks: [a] }], answers: [] };
    const { md } = serializeSession(s);
    assert.match(md, /asked \(sh: git status\): denied by user after 3 s/);
    assert.match(md, /"sandboxed": true/, "the facts it was judged on are in the export");
});

test("a waiting ask's facts are left out of the Markdown export too: the note says it waits, and no registered value is written", () => {
    const a = { id: "a1", kind: "sh", facts: { argv: ["curl", "-H", "Authorization: Bearer tok-9f8e7d6c5b4a3210"] }, state: "pending", raisedAt: 1000 };
    const s = { hash: "abc", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "running", turns: [], task: "t",
        steps: [{ step: 1, seq: 1, ts: 1, tool: "exec", arguments: { js: "x" }, approval: "user", pending: true, asks: [a] }], answers: [] };
    const { md } = serializeSession(s);
    assert.match(md, /asked \(sh/, "positive control: the ask is in the export");
    assert.doesNotMatch(md, /tok-9f8e7d6c5b4a3210/);
    assert.match(md, /its facts are exported once it is answered/);
});

test("an allowed shell ask that ran exports the card's outcome lines: the sandbox applied and what changed during it", () => {
    const outcome = { ran: "host-sandbox", envelope: { write: "today", exec: "any" }, asked: { write: "roots", exec: "program-only" },
        protectedChanged: [{ root: "/w", name: ".git/hooks/pre-commit", change: "created" }] };
    const a = { id: "a1", kind: "sh", facts: { argv: ["npm", "install"] }, state: "allowed", raisedAt: 1000, answeredAt: 2000, outcome };
    const s = { hash: "abc", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok", turns: [], task: "t",
        steps: [{ step: 1, seq: 1, ts: 1, tool: "exec", arguments: { js: "x" }, result: "0", approval: "user", asks: [a] }], answers: [] };
    const { md } = serializeSession(s);
    assert.match(md, /Sandbox applied: write today, exec any \(not the write roots, exec program-only that was asked for\)/);
    assert.match(md, /Protected names: changed during this call in \/w: \.git\/hooks\/pre-commit created/);
    const denied = serializeSession({ ...s, steps: [{ ...s.steps[0], asks: [{ ...a, state: "denied" }] }] }).md;
    assert.doesNotMatch(denied, /Protected names/, "a call that never ran reports nothing");
});

test("an ml.sh call that ran without asking exports a note with the argv the host got, who allowed it and the card's outcome lines", () => {
    const outcome = { ran: "host-sandbox", envelope: { write: "none", exec: "program-only" }, asked: { write: "none", exec: "program-only" }, protectedChanged: [] };
    const shCalls = [{ program: "ls", durationMs: 4 }, { program: "rg", durationMs: 9, unasked: { by: "policy", policy: "search freely", argv: ["rg", "-n", "a b"], outcome } }];
    const s = { hash: "abc", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok", turns: [], task: "t",
        steps: [{ step: 1, seq: 1, ts: 1, tool: "exec", arguments: { js: "x" }, result: "0", approval: "user", shCalls }], answers: [] };
    const { md } = serializeSession(s);
    assert.match(md, /ran without asking \(sh\): \["rg","-n","a b"\]/, "the raw argv, its quoting intact");
    assert.match(md, /Allowed by: the policy "search freely"/);
    assert.match(md, /Sandbox applied: write none, exec program-only/);
    assert.match(md, /Protected names: none changed during this call/);
    assert.equal(md.match(/ran without asking/g).length, 1, "a span with no unasked record is not a line");
});

test("an ml.sh call that ran without asking exports a Held line for each file the sandbox held unreadable", () => {
    const shCalls = [{ program: "ls", durationMs: 4, unasked: { by: "default", argv: ["ls"], hiddenSecrets: ["/w/.env", "/w/.netrc"], outcome: { ran: "host-sandbox", envelope: null, protectedChanged: [] } } }];
    const s = { hash: "abc", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok", turns: [], task: "t",
        steps: [{ step: 1, seq: 1, ts: 1, tool: "exec", arguments: { js: "x" }, result: "0", approval: "user", shCalls }], answers: [] };
    const { md } = serializeSession(s);
    assert.match(md, /Held: \/w\/\.env \(unreadable to this call\)/);
    assert.match(md, /Held: \/w\/\.netrc \(unreadable to this call\)/);
});

test("a cited table, a returned frame and a loaded frame held as a prefix say the source's row count in both sinks", async () => {
    const { toolToken } = await import("../src/util.ts");
    const hash = "prefix01";
    const [t1, t2] = [toolToken(hash, 1), toolToken(hash, 2)];
    const s = {
        hash, kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok", turns: [], answers: [],
        summary: `Here: ![t](@tool:${t1}:out) and ![d](@tool:${t2}:out).`,
        steps: [
            { step: 1, seq: 1, tool: "probe", token: t1, arguments: {}, result: "a table",
                renderOut: { type: "table", columns: ["a"], rows: [[1], [2]], rowCount: 300000, truncated: true } },
            { step: 2, seq: 2, tool: "python_exec", token: t2, arguments: { code: "df" }, result: "a frame",
                renderIn: { type: "python-in", mode: "script", code: "df", tables: [{ name: "df", source: { kind: "dom", label: "#t" }, columns: ["a"], rows: [[1], [2], [3]], rowCount: 50000 }] },
                renderOut: { type: "python-out", df: { columns: ["a"], rows: [[1]], rowCount: 7000 } } },
        ],
    };
    const { md } = serializeSession(s);
    const html = sessionToHtml(s, "run").replace(/<[^>]+>/g, "");
    for (const [fmt, out] of [["markdown", md], ["pdf/html", html]]) {
        assert.match(out, /the first 2 of 300,000 rows/, `${fmt}: the cited table`);
        assert.match(out, /the first 1 of 7,000 rows/, `${fmt}: the returned frame`);
        assert.match(out, /input table → df \(50,000 × 1\)/, `${fmt}: the loaded frame's label counts the source`);
        assert.match(out, /the first 3 of 50,000 rows/, `${fmt}: the loaded frame`);
    }
});

test("control: a whole table says nothing about a prefix", () => {
    const s = { hash: "whole01", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok", turns: [], answers: [], summary: "done",
        steps: [{ step: 1, seq: 1, tool: "python_exec", arguments: { code: "df" }, result: "a frame", renderOut: { type: "python-out", df: { columns: ["a"], rows: [[1], [2]], rowCount: 2 } } }] };
    assert.doesNotMatch(serializeSession(s).md, /the first \d+ of/);
});

// --- a step's `cell` (docs/spec/CELL_FACTS.md) ---

test("a step carrying `cell` exports one `cell:` line in the Markdown", () => {
    const cell = { lang: "js", ran: "inside", realm: "worker", steps: { used: 12, budget: 1000 } };
    const s = { hash: "abc", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok", turns: [], task: "t",
        steps: [{ step: 1, seq: 1, ts: 1, tool: "exec", arguments: { js: "x" }, result: "0", approval: "readonly", cell }], answers: [] };
    const { md } = serializeSession(s);
    assert.equal(md.match(/cell: /g).length, 1);
    assert.match(md, /cell: js · inside · worker · steps 12\/1000/);
});

test("UPGRADE: a step stored before `cell` existed prints no cell line (absent is unknown, never inside or outside)", () => {
    const s = { hash: "abc", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok", turns: [], task: "t",
        steps: [{ step: 1, seq: 1, ts: 1, tool: "exec", arguments: { js: "x" }, result: "0", approval: "user" }], answers: [] };
    const { md } = serializeSession(s);
    assert.doesNotMatch(md, /cell:|inside|outside/);
});

// --- a step stored before every approval recorded its tool time ---
test("UPGRADE: a stored step with no toolMs exports without a durationMs, and one with it carries the number", async () => {
    const { sessionToJson } = await import("../src/sidebar/export/export-json.ts");
    const base = { step: 1, seq: 1, ts: 1000, tool: "exec", arguments: { js: "x" }, result: "0", approval: "readonly" };
    const s = { hash: "abc", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok", turns: [], task: "t",
        steps: [base, { ...base, step: 2, seq: 2, toolMs: 7 }], answers: [] };
    const steps = sessionToJson(s).session.steps;
    assert.equal("durationMs" in steps[0], false, "an old step has no duration, and nothing throws");
    assert.equal(steps[1].durationMs, 7);
});

// --- a chat turn's tool calls (read_pages): under their turn, in and out as the model had them ---

test("a chat's Markdown export writes each step's in and out blocks under its own turn, between the question and the answer", () => {
    const s = {
        hash: "chat1", kind: undefined, model: "m", tag: "session", createdTs: 1, lastTs: 9, status: "ok", config: { save: true },
        turns: [
            { id: "chat1-1", ts: 2, user: "QUESTION-ONE", assistant: "ANSWER-ONE", status: "ok", model: "m" },
            { id: "chat1-2", ts: 5, user: "QUESTION-TWO", assistant: "ANSWER-TWO", status: "ok", model: "m" },
        ],
        steps: [{ step: 1, seq: 1, turn: "chat1-2", tool: "read_pages", arguments: { file: "a.pdf", pages: "3" }, result: "PAGE-THREE-AS-READ" }],
    };
    const { md } = serializeSession(s);
    assert.match(md, /read_pages · in/);
    assert.match(md, /read_pages · out \(as the model read it\)/);
    assert.equal(md.match(/read_pages · in/g).length, 1, "one step, one pair of blocks");
    assert.ok(md.includes('"file": "a.pdf"') && md.includes("PAGE-THREE-AS-READ"));
    const at = (t) => md.indexOf(t);
    assert.ok(at("QUESTION-TWO") < at("read_pages · in") && at("read_pages · in") < at("read_pages · out") && at("read_pages · out") < at("ANSWER-TWO"), "inside turn 2");
    assert.ok(at("ANSWER-ONE") < at("read_pages · in"), "nothing under turn 1");
    assert.ok(at("QUESTION-ONE") < at("ANSWER-ONE") && at("ANSWER-ONE") < at("QUESTION-TWO"));
});

test("a chat step still running exports as such, and one with no `turn` is not written into any turn", () => {
    const base = { hash: "chat2", model: "m", tag: "session", createdTs: 1, lastTs: 9, status: "ok", config: { save: true },
        turns: [{ id: "chat2-1", ts: 2, user: "Q", assistant: "A", status: "ok", model: "m" }] };
    const running = serializeSession({ ...base, steps: [{ step: 1, seq: 1, turn: "chat2-1", tool: "read_pages", arguments: {}, pending: true }] }).md;
    assert.match(running, /read_pages · out \(as the model read it\)[\s\S]*\(still running\)/);
    const old = serializeSession({ ...base, steps: [{ step: 1, seq: 1, tool: "read_pages", arguments: {}, result: "R" }] }).md;
    assert.doesNotMatch(old, /read_pages · in/);
});

// --- a call the run was stopped on, and the calls of its reply that never started ---

const cutSession = (steps) => ({ hash: "abc", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok", turns: [], task: "t", steps, answers: [] });
const CUT_LINE = "The run was stopped while this call ran, so there is no result. It may or may not have taken effect.";

test("the Markdown export says the result is the resume's, and lists the calls that never started as literal text", () => {
    const { md } = serializeSession(cutSession([
        { step: 1, seq: 1, ts: 1, tool: "exec", arguments: { js: "1" }, result: CUT_LINE, resumeResult: true, neverStarted: ["fetch_url", "<img src=x onerror=1>**bold**"] },
    ]));
    assert.match(md, /> _No result: the run stopped while this call ran, and the resume told the model so\. It may or may not have taken effect\._/);
    assert.ok(md.includes(CUT_LINE), "the result stays as the model saw it");
    assert.match(md, /\*\*Never started — not sent to the model after the resume:\*\*\n\n```\nfetch_url\n<img src=x onerror=1>\*\*bold\*\*\n```/);
});

test("the HTML (PDF) export escapes a hostile tool name", () => {
    const html = sessionToHtml(cutSession([
        { step: 1, seq: 1, ts: 1, tool: "exec", arguments: { js: "1" }, result: CUT_LINE, resumeResult: true, neverStarted: ["<img src=x onerror=1>"] },
    ]), "run");
    assert.doesNotMatch(html, /<img src=x onerror=1>/);
    assert.match(html, /&lt;<span[^>]*>img/, "the name is escaped text (the highlighter may wrap it in spans)");
    assert.match(html, /No result: the run stopped while this call ran/);
});

test("a step of its own with neverStarted prints the block and no thought header", () => {
    const { md } = serializeSession(cutSession([{ step: 2, ts: 1, neverStarted: ["exec"] }]));
    assert.match(md, /Never started — not sent to the model after the resume/);
    assert.doesNotMatch(md, /thought|Step 2/);
});

test("UPGRADE: a step from before these fields prints neither line", () => {
    const { md } = serializeSession(cutSession([{ step: 1, seq: 1, ts: 1, tool: "exec", arguments: { js: "1" }, result: "ok" }]));
    assert.doesNotMatch(md, /Never started|No result:/);
});
