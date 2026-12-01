// Design A — the background host (agent-host.ts). Drives runBackgroundAgent with a
// scripted model + mocked delegateTool/approve, asserting the assembly: neutral-message building, the
// TRUSTED python auto-approve skipping the gate (and full-mode / external-sheet still asking), a
// non-approval tool delegating straight through, and the gate-before-execute invariant end-to-end.
import { test } from "node:test";
import { setPythonDialectForTest } from "../src/agent/python-dialect.ts";
import assert from "node:assert";
import { runBackgroundAgent } from "../src/agent/agent-host.ts";
import helpers from "./helpers.js";
const { ownRepo } = helpers;

// No real membership predicate exists yet, so stand one in: a cell that starts with `return` is INSIDE the dialect, anything else outside.
setPythonDialectForTest((code) => code.startsWith("return"));

// A model that plays a scripted list of assistant turns (one per step).
const scriptedModel = (turns) => {
    let i = 0;
    return async () => turns[i++] || { content: "done" };
};
const call = (name, args = {}, id = "c1") => ({ content: "", tool_calls: [{ id, name, arguments: args }] });
const answer = (content) => ({ content, tool_calls: [] });

const baseDeps = (over = {}) => {
    const delegated = [];
    const approvals = [];
    return {
        delegated, approvals,
        callModel: over.callModel,
        delegateTool: over.delegateTool || (async (name, args) => { delegated.push({ name, args }); return { result: `ran ${name}` }; }),
        approve: over.approve || (async (req) => { approvals.push(req); return true; }),
        isSheetApproved: over.isSheetApproved,
        fetchIsCurrentPage: over.fetchIsCurrentPage,
        fetchSameOrigin: over.fetchSameOrigin,
        fetchNeedsConsent: over.fetchNeedsConsent,
        fetchPolicy: over.fetchPolicy,
        emit: over.emit,
        signal: over.signal,
    };
};

test("a non-approval tool is delegated straight through — the gate is never consulted", async () => {
    const deps = baseDeps({ callModel: scriptedModel([call("look"), answer("saw it")]) });
    const { result: res } = await runBackgroundAgent(
        { task: "t", systemPrompt: "SYS", tools: [{ name: "look", requiresApproval: false }] }, deps);
    assert.equal(res.summary, "saw it");
    assert.deepEqual(deps.delegated, [{ name: "look", args: {} }]);
    assert.equal(deps.approvals.length, 0, "a non-approval tool must not hit the gate");
    assert.deepEqual(res.transcript, [{ tool: "look", arguments: {}, result: "ran look" }, { assistant: "saw it" }]);
});

test("buildMessages seeds system + user(task); the loop grows history through the injected pushers", async () => {
    let first;
    const deps = baseDeps({
        callModel: async (messages) => {
            if (!first) { first = messages.map(m => ({ role: m.role, content: m.content })); return call("look"); }
            return answer("k");
        },
    });
    await runBackgroundAgent({ task: "hello", systemPrompt: "SYS", tools: [{ name: "look" }] }, deps);
    assert.deepEqual(first, [{ role: "system", content: "SYS" }, { role: "user", content: "hello" }]);
});

test("returns { result, messages }; the final answer is recorded in history (for a RESUME to keep context)", async () => {
    const deps = baseDeps({ callModel: scriptedModel([call("look"), answer("the answer")]) });
    const { result, messages } = await runBackgroundAgent(
        { task: "first task", systemPrompt: "SYS", tools: [{ name: "look" }] }, deps);
    assert.equal(result.summary, "the answer");
    // The mutated history the caller persists for resume: system, task, the tool round-trip, the ANSWER.
    assert.equal(messages[0].content, "SYS");
    assert.equal(messages[1].content, "first task");
    assert.ok(messages.some(m => m.role === "assistant" && m.content === "the answer"), "the final answer is in history");
});

test("resumeMessages seeds the prior history + the new task (no fresh system prompt)", async () => {
    let seen;
    const prior = [
        { role: "system", content: "SYS" },
        { role: "user", content: "first task" },
        { role: "assistant", content: "first answer" },
    ];
    const deps = baseDeps({ callModel: async (messages) => { seen = messages.map(m => ({ role: m.role, content: m.content })); return answer("second answer"); } });
    const { result } = await runBackgroundAgent(
        { task: "second task", systemPrompt: "IGNORED-ON-RESUME", tools: [{ name: "look" }], resumeMessages: prior }, deps);
    assert.equal(result.summary, "second answer");
    // Continues the stored history (keeps the ORIGINAL system) + appends the follow-up as the last user turn.
    assert.deepEqual(seen, [...prior, { role: "user", content: "second task" }]);
});

test("resumeMessages: empty task appends NO user turn; a history without a system gets one prepended", async () => {
    // a.run() with no arg over prior say()s → no empty user turn. And an idle say() before the first run()
    // leaves a system-less history → the system prompt is prepended so the model is still oriented.
    let seen;
    const prior = [{ role: "user", content: "a thought I say()'d before running" }];
    const deps = baseDeps({ callModel: async (m) => { seen = m.map(x => ({ role: x.role, content: x.content })); return answer("done"); } });
    await runBackgroundAgent({ task: "", systemPrompt: "SYS", tools: [{ name: "look" }], resumeMessages: prior }, deps);
    assert.deepEqual(seen, [
        { role: "system", content: "SYS" },   // prepended (prior history had none)
        { role: "user", content: "a thought I say()'d before running" },
        // …and NO trailing empty user turn for the empty task.
    ]);
});

test("python_exec readonly + autoApprovePython → SANDBOX auto-approve, gate skipped, tool delegated", async () => {
    const deps = baseDeps({ callModel: scriptedModel([call("python_exec", { code: "return 1" }), answer("ok")]) });
    const { result: res } = await runBackgroundAgent(
        { task: "t", systemPrompt: "S", autoApprovePython: true, tools: [{ name: "python_exec", requiresApproval: true }] }, deps);
    assert.equal(deps.approvals.length, 0, "readonly python with the flag on must skip the gate");
    assert.deepEqual(deps.delegated, [{ name: "python_exec", args: { code: "return 1" } }]);
    assert.equal(res.summary, "ok");
});

test("python_exec OUTSIDE the dialect always asks the gate, even with the flag on and a stale mode field", async () => {
    const deps = baseDeps({ callModel: scriptedModel([call("python_exec", { code: "x", mode: "full" }), answer("ok")]) });
    await runBackgroundAgent(
        { task: "t", systemPrompt: "S", autoApprovePython: true, tools: [{ name: "python_exec", requiresApproval: true }] }, deps);
    assert.equal(deps.approvals.length, 1, "full-mode network python must be gated regardless of the flag");
});

test("an UN-approved external sheet asks; once isSheetApproved → auto (no gate)", async () => {
    const args = { code: 'return ml.table("https://docs.google.com/spreadsheets/d/ABC/edit")' };
    const asks = baseDeps({ callModel: scriptedModel([call("python_exec", args), answer("ok")]), isSheetApproved: () => false });
    await runBackgroundAgent({ task: "t", systemPrompt: "S", autoApprovePython: true, tools: [{ name: "python_exec", requiresApproval: true }] }, asks);
    assert.equal(asks.approvals.length, 1, "an external sheet not yet consented → ask");

    const auto = baseDeps({ callModel: scriptedModel([call("python_exec", args), answer("ok")]), isSheetApproved: () => true });
    await runBackgroundAgent({ task: "t", systemPrompt: "S", autoApprovePython: true, tools: [{ name: "python_exec", requiresApproval: true }] }, auto);
    assert.equal(auto.approvals.length, 0, "once the spreadsheet is approved this run → auto");
});

test("a REUSED external sheet surfaces a 'reused a grant' note on the step (background parity with the page loop)", async () => {
    const args = { code: 'return ml.table("https://docs.google.com/spreadsheets/d/ABC/edit")' };
    const events = [];
    const deps = baseDeps({
        callModel: scriptedModel([call("python_exec", args), answer("ok")]),
        isSheetApproved: () => true,   // already approved earlier this run → this call REUSES it
        emit: (ev) => events.push(ev),
    });
    await runBackgroundAgent({ task: "t", systemPrompt: "S", autoApprovePython: true, tools: [{ name: "python_exec", requiresApproval: true }] }, deps);
    assert.equal(deps.approvals.length, 0, "reused sheet → auto (no gate)");
    const done = events.find(e => e.tool === "python_exec" && !e.pending);
    assert.equal(done.approval, "sandbox");
    assert.deepEqual(done.reused, [{ kind: "sheet", detail: "ABC" }], "the reused Sheet rides the step (→ the sidebar's reused-grant chip)");
});

test("gate DENY → the tool is never delegated (the security invariant, through the host)", async () => {
    const deps = baseDeps({
        callModel: scriptedModel([call("danger"), answer("gave up")]),
        approve: async () => false,
    });
    const { result: res } = await runBackgroundAgent({ task: "t", systemPrompt: "S", tools: [{ name: "danger", requiresApproval: true }] }, deps);
    assert.equal(deps.delegated.length, 0, "a denied tool must NOT be delegated to the page");
    assert.match(res.transcript[0].result, /Denied by the user/);
});

test("emit fires a pending START then a DONE with the approval provenance", async () => {
    const events = [];
    const deps = baseDeps({
        callModel: scriptedModel([call("python_exec", { code: "return 1" }), answer("ok")]),
        emit: (ev) => events.push(ev),
    });
    await runBackgroundAgent({ task: "t", systemPrompt: "S", autoApprovePython: true, tools: [{ name: "python_exec", requiresApproval: true }] }, deps);
    const pend = events.find(e => e.pending);
    const done = events.find(e => !e.pending && e.tool === "python_exec" && e.result);
    assert.ok(pend && pend.tool === "python_exec", "a pending START is emitted");
    assert.equal(done.approval, "sandbox", "the DONE carries the auto-approve provenance");
    assert.equal(pend.seq, done.seq, "START and DONE share a seq so the sidebar patches in place");
});

test("inline vision: a native look screenshot reaches the NEXT model turn as a user image", async () => {
    // The design-A parity fix — the background loop injects the delegated tool's screenshot into the
    // model's history (a tool result can't carry an image), so a vision-capable driver sees the pixels.
    const seen = [];
    const deps = baseDeps({
        callModel: async (messages) => {
            seen.push(messages.map(m => ({ role: m.role, images: m.images })));
            return seen.length === 1 ? call("look") : answer("saw it");
        },
        delegateTool: async () => ({ result: "captured", image: "data:image/png;base64,SHOT", imageLabel: "viewport" }),
    });
    await runBackgroundAgent({ task: "t", systemPrompt: "S", tools: [{ name: "look", capabilities: ["vision"] }] }, deps);
    const imgTurn = seen[1].find(m => m.role === "user" && m.images);   // the 2nd call's messages
    assert.ok(imgTurn, "a user turn carrying the screenshot was injected before the next model call");
    assert.deepEqual(imgTurn.images, ["data:image/png;base64,SHOT"]);
});

test("a fetch_url policy is consulted first: a deny refuses with no card even on the page the tab is on, an allow skips the card, and unread policies ask", async () => {
    const here = "https://site.example/inbox?id=3", other = "https://other.example/x", fresh = "https://fresh.example/y";
    const deps = baseDeps({
        callModel: scriptedModel([
            call("fetch_url", { url: here }, "a"),
            call("fetch_url", { url: other }, "b"),
            call("fetch_url", { url: fresh }, "c"),
            call("fetch_url", { url: other, credentials: true }, "d"),
            answer("done"),
        ]),
        fetchIsCurrentPage: (url) => url === here,
        fetchSameOrigin: (url) => url.startsWith("https://site.example/"),
        fetchNeedsConsent: () => true,
        // `here` is denied, `other` allowed, and for `fresh` the worker has not read the saved policies yet.
        fetchPolicy: (url) => url === here ? { decision: "deny", label: "never the inbox" } : url === other ? { decision: "allow", label: "fetch other" } : "unknown",
    });
    await runBackgroundAgent({ task: "t", systemPrompt: "SYS", tools: [{ name: "fetch_url", requiresApproval: true }] }, deps);
    const ran = deps.delegated.map((d) => d.args?.url ?? d.arguments?.url ?? d.payload?.args?.url);
    assert.ok(!ran.includes(here), `the denied fetch never ran: ${JSON.stringify(ran)}`);
    const asked = deps.approvals.map((a) => (a.arguments ?? a.args)?.url);
    assert.deepEqual(asked.sort(), [fresh, other].sort(), "unread policies ask, and an allow never covers an as-you fetch");
});

test("fetch_url of the page the tab is ON is free in every mode, as-you included; the rest of the origin still asks", async () => {
    // The page already holds it and can fetch its own URL with its own cookies, so no mode of it is worth a
    // prompt. The credentials rule is about the REST of the origin, and still applies there.
    const here = "https://site.example/inbox?id=3";
    const deps = baseDeps({
        callModel: scriptedModel([
            call("fetch_url", { url: here, credentials: true }, "a"),
            call("fetch_url", { url: here, credentials: true, rendered: true }, "b"),
            call("fetch_url", { url: here, format: "html" }, "c"),
            call("fetch_url", { url: "https://site.example/inbox?id=4", credentials: true }, "d"),
            answer("done"),
        ]),
        fetchIsCurrentPage: (url) => url === here,
        fetchSameOrigin: (url) => url.startsWith("https://site.example/"),
        fetchNeedsConsent: () => true,
    });
    await runBackgroundAgent({ task: "t", systemPrompt: "SYS", tools: [{ name: "fetch_url", requiresApproval: true }] }, deps);
    assert.equal(deps.delegated.length, 4, "every call ran");
    assert.equal(deps.approvals.length, 1, "only the as-you read of ANOTHER page asked");
    assert.equal(deps.approvals[0].arguments?.url ?? deps.approvals[0].args?.url, "https://site.example/inbox?id=4");
});

// --- an `ask` policy on a fetch_url call: no free tier answers, and a denial is final ---

test("a fetch_url an ask policy matched asks, past every free tier: the page you are on, same origin, an approved URL, a self-source read", async () => {
    const here = "https://site.example/inbox?id=3", same = "https://site.example/other", seen = "https://seen.example/a", cred = "https://site.example/c";
    const own = `https://raw.githubusercontent.com/${ownRepo()}/main/src/util.ts`;
    const urls = [here, same, seen, cred, own];
    const deps = baseDeps({
        callModel: scriptedModel([
            ...urls.map((url, i) => call("fetch_url", { url, ...(url === cred ? { credentials: true } : {}) }, `c${i}`)),
            answer("done"),
        ]),
        fetchIsCurrentPage: (url) => url === here,
        fetchSameOrigin: (url) => url.startsWith("https://site.example/"),
        fetchNeedsConsent: () => false,   // every URL was approved before: the remembered tier would run it
        fetchPolicy: (url) => ({ decision: "ask", label: "ask about everything" }),
    });
    await runBackgroundAgent({ task: "t", systemPrompt: "SYS", tools: [{ name: "fetch_url", requiresApproval: true }], autoApproveSameOriginAuth: true, autoApproveSelfSource: true }, deps);
    assert.deepEqual(deps.approvals.map((a) => (a.arguments ?? a.args)?.url), urls, "each one went to the person");
});

test("the control: the same calls with no ask run without asking, which is what the ask overrode", async () => {
    const here = "https://site.example/inbox?id=3", same = "https://site.example/other", seen = "https://seen.example/a";
    const own = `https://raw.githubusercontent.com/${ownRepo()}/main/src/util.ts`;
    const deps = baseDeps({
        callModel: scriptedModel([...[here, same, seen, own].map((url, i) => call("fetch_url", { url }, `c${i}`)), answer("done")]),
        fetchIsCurrentPage: (url) => url === here,
        fetchSameOrigin: (url) => url.startsWith("https://site.example/"),
        fetchNeedsConsent: () => false,
        fetchPolicy: () => undefined,
    });
    await runBackgroundAgent({ task: "t", systemPrompt: "SYS", tools: [{ name: "fetch_url", requiresApproval: true }], autoApproveSelfSource: true }, deps);
    assert.equal(deps.approvals.length, 0);
    assert.equal(deps.delegated.length, 4);
});

test("an ask policy over an allow policy: the call asks; when the person denies it, nothing runs (an ask never runs a call by itself)", async () => {
    const url = "https://seen.example/a";
    const deps = baseDeps({
        callModel: scriptedModel([call("fetch_url", { url }), answer("done")]),
        fetchNeedsConsent: () => false,
        fetchPolicy: () => ({ decision: "ask", label: "ask about seen.example" }),
        approve: async (req) => { deps.approvals.push(req); return false; },
    });
    const { result } = await runBackgroundAgent({ task: "t", systemPrompt: "SYS", tools: [{ name: "fetch_url", requiresApproval: true }] }, deps);
    assert.equal(deps.approvals.length, 1);
    assert.equal(deps.delegated.length, 0, "denied at the card: the fetch never ran");
    assert.match(result.transcript[0].result, /Denied by the user/);
});

test("a deny still refuses with no card while an ask exists: the fetchPolicy answer is one, and deny is the stricter", async () => {
    const url = "https://seen.example/a";
    const deps = baseDeps({
        callModel: scriptedModel([call("fetch_url", { url }), answer("done")]),
        fetchPolicy: () => ({ decision: "deny", label: "never seen.example" }),
    });
    await runBackgroundAgent({ task: "t", systemPrompt: "SYS", tools: [{ name: "fetch_url", requiresApproval: true }] }, deps);
    assert.equal(deps.approvals.length, 0);
    assert.equal(deps.delegated.length, 0);
});

// --- the first user turn: the page context, once, built the same by both loops ---

test("both loops build the same first user turn from the same task and page context, and neither puts it in the system prompt", async () => {
    const { createRequire } = await import("node:module");
    const { loadPageWorld } = createRequire(import.meta.url)("./helpers");
    const { firstUserTurn } = await import("../src/agent/run-assembly.ts");
    const { PAGE_CONTEXT_HEAD } = await import("../src/agent/output-clip.ts");
    // The page's own loop (ml-agent-run.ts) reads its context from its document.
    const world = loadPageWorld({ onRuntimeMessage: (m) => (m.type === "GET_CONFIG" || m.type === "MODEL_CAPS" ? undefined : { data: { content: "done", tool_calls: [] } }) });
    await world.ml.agent("summarise this page", { system: "S" });
    const pageMsgs = world.runtimeCalls.find((c) => c.payload?.messages).payload.messages;
    const pageTurn = pageMsgs.find((m) => m.role === "user").content;
    assert.ok(pageTurn.startsWith(PAGE_CONTEXT_HEAD + "\n"), `control: the page loop sent a page context: ${pageTurn.slice(0, 200)}`);
    const ctx = pageTurn.slice(PAGE_CONTEXT_HEAD.length + 1, pageTurn.lastIndexOf("\n\nTask:\n"));
    // The worker's loop (agent-host.ts), handed that same context.
    let workerMsgs;
    await runBackgroundAgent({ task: "summarise this page", systemPrompt: "S", pageContext: ctx, tools: [] },
        baseDeps({ callModel: async (messages) => { workerMsgs ??= messages.map((m) => ({ role: m.role, content: m.content })); return answer("done"); } }));
    const expected = firstUserTurn("summarise this page", ctx);
    assert.equal(pageTurn, expected, "the page loop's first turn");
    assert.deepEqual(workerMsgs, [{ role: "system", content: "S" }, { role: "user", content: expected }], "the worker loop's: the same text, and the system prompt alone");
    assert.equal(pageMsgs.find((m) => m.role === "system").content, "S");
});

test("a resumed worker run adds no page context: the history's first turn already has it", async () => {
    let seen;
    const prior = [{ role: "system", content: "S" }, { role: "user", content: "first" }, { role: "assistant", content: "ok" }];
    await runBackgroundAgent({ task: "and then", systemPrompt: "S", pageContext: "URL: https://site.example/", tools: [], resumeMessages: prior },
        baseDeps({ callModel: async (messages) => { seen ??= messages.map((m) => m.content); return answer("done"); } }));
    assert.deepEqual(seen, ["S", "first", "ok", "and then"]);
});

test("firstUserTurn: no context is the task alone; context with no task is the context alone", async () => {
    const { firstUserTurn } = await import("../src/agent/run-assembly.ts");
    const { PAGE_CONTEXT_HEAD } = await import("../src/agent/output-clip.ts");
    assert.equal(firstUserTurn("do it", undefined), "do it");
    assert.equal(firstUserTurn("do it", ""), "do it");
    assert.equal(firstUserTurn("", "URL: u"), `${PAGE_CONTEXT_HEAD}\nURL: u`);
    assert.equal(firstUserTurn("do it", "URL: u"), `${PAGE_CONTEXT_HEAD}\nURL: u\n\nTask:\ndo it`);
});
