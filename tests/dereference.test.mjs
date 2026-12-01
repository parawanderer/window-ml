"use strict";
// `dereference` and pointer-aware `look` AS THE LOOP ANSWERS THEM. The unit tests cover the pipe dialect and
// the pointer layer; these drive the real runAgentLoop, so they cover the parts only the loop does: minting a
// pointer with the right TYPE from a step's render descriptor, the reply header (what it is, how stale), the
// tool-level error shapes, and rewriting a `look` at an @tool: pointer into a look at that image.
import { test } from "node:test";
import assert from "node:assert";
const { runAgentLoop } = await import("../src/agent/agent-loop.ts");
const { TokenStore } = await import("../src/pointers/token-pipe.ts");

const TOOLS = [
    { name: "exec", description: "", parameters: { type: "object", properties: {} } },
    { name: "python_exec", description: "", parameters: { type: "object", properties: {} } },
    { name: "look", description: "", parameters: { type: "object", properties: {} } },
    { name: "dereference", description: "", parameters: { type: "object", properties: {} } },
    { name: "fetch_url", description: "", parameters: { type: "object", properties: {} } },
];
const call = (name, args, id = "c1") => ({ content: "", tool_calls: [{ id, name, arguments: args }] });

/** Drive the loop over scripted turns; return every tool result the MODEL was handed, plus the args each tool
 *  actually received (so a rewritten `look` is observable). */
async function drive(turns, runTool, opts = {}) {
    const results = [], got = [];
    let i = 0;
    await runAgentLoop("t", { tools: TOOLS, maxSteps: () => turns.length + 4, toolTokens: true, runHash: "abcdef", ...opts }, {
        callModel: async () => turns[i++] || { content: "done", tool_calls: [] },
        runTool: async (name, args) => { got.push({ name, args }); return runTool(name, args); },
        autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        pushToolResult: (m, c, result) => { results.push({ name: c.name, result }); m.push({ role: "tool", content: result }); },
    });
    return { results, got };
}
const derefResult = (r) => r.results.find((x) => x.name === "dereference").result;

test("dereference: the reply says WHAT the value is and HOW STALE, then the piped text", async () => {
    const full = Array.from({ length: 300 }, (_, i) => `row ${i + 1}: v${i + 1}`).join("\n");
    const { results } = await drive(
        [call("exec", { js: "x", token: true }), call("dereference", { token: "@tool:exec", pipe: "grep 'row 297:'" })],
        (name) => name === "exec"
            ? { result: full.slice(0, 120) + "… [+truncated]", renderOut: { type: "exec-out", stdout: full, seen: 120 } }
            : { result: "" });

    const out = results.find((r) => r.name === "dereference").result;
    assert.match(out, /^@tool:[0-9a-f]{7} \(exec\) — text, \d+ chars \/ 300 lines/, "leads with what is at the pointer");
    assert.match(out, /chars MORE than you were shown \(your copy was truncated\)/, "…and that this read is worth the step");
    assert.match(out, /captured at step 1, 1 step ago — the page may have changed since/, "…and how stale it is");
    assert.match(out, /row 297: v297/, "then the piped value — a line the model never saw");
});

// The panel's copy of a long output keeps its start and its LATEST lines with a gap between (output-clip.ts). A pointer
// must not read that: a JSON dump with its middle cut out cannot be repaired, so the descriptor carries the start in ONE
// piece (`capture`) and the pointer holds that.
test("dereference: past the panel's cap a pointer reads the contiguous capture, never the panel's start-and-latest copy", async () => {
    const rows = Array.from({ length: 2000 }, (_, i) => ({ id: i, name: `row ${i}` }));
    const dump = JSON.stringify(rows);
    const capture = dump.slice(0, 12000) + `… [first 12000 of ${dump.length} chars]`;
    const gapped = dump.slice(0, 500) + "\n… [9000 chars dropped here] …\n" + dump.slice(-11500);
    const { results } = await drive(
        [call("exec", { js: "x", token: true }), call("dereference", { token: "@tool:exec" })],
        (name) => name === "exec"
            ? { result: dump.slice(0, 500) + "…", renderOut: { type: "exec-out", stdout: gapped, capture, seen: 500 } }
            : { result: "" });
    const out = derefResult({ results });
    assert.doesNotMatch(out, /chars dropped here/, "the panel's gap never reaches a pointer read");
    assert.match(out, /\{"id":300,"name":"row 300"\},\{"id":301,/, "a row past the model's 500, in the one contiguous piece");
});

test("dereference: a hallucinated pointer returns a MemoryFault naming the real ones", async () => {
    const { results } = await drive(
        [call("exec", { js: "x", token: true }), call("dereference", { token: "@tool:deadbe1" })],
        () => ({ result: "captured" }));
    const out = results.find((r) => r.name === "dereference").result;
    assert.match(out, /^Error: MemoryFault: pointer '@tool:deadbe1' does not exist\./);
    assert.match(out, /Nearest valid pointers:/);
    assert.match(out, /\(1 step back: exec\) [^[]*\[dist \d+\]/, "the real pointer, with its TYPE, distance and how far back");
    assert.match(out, /recoverable/i);
});

test("dereference: a pipe with NO token still answers with the inventory, and says the pipe was dropped", async () => {
    const { results } = await drive(
        [call("exec", { js: "x", token: true }), call("dereference", { pipe: "head 2" })],
        () => ({ result: "captured" }));
    const out = results.find((r) => r.name === "dereference").result;
    // A pipe with no pointer is a slip, not an inventory request — but the inventory is what recovers it.
    assert.match(out, /1 pointer in this session:/);
    assert.match(out, /@tool:[0-9a-f]{7} \(exec\)/, "names the pointer it could have used");
    // …and the dropped argument is stated rather than silently ignored.
    assert.match(out, /`pipe` was not applied: no pointer was named/);
});

test("dereference: a bad pipe stage returns the dialect's own actionable refusal", async () => {
    const { results } = await drive(
        [call("exec", { js: "x", token: true }), call("dereference", { token: "@tool:exec", pipe: "jq .name" })],
        () => ({ result: "captured" }));
    assert.match(derefResult({ results }), /^Error: `jq` isn't a supported text command/);
});

// The pointer carries the value's TYPE, taken from the step's render descriptor — that is what makes `keys` on
// a DataFrame mean its COLUMNS rather than whatever re-parsing rendered text would produce.
test("mint: a DataFrame step becomes a TABLE pointer, so keys are its columns", async () => {
    const df = { columns: ["name", "qty", "price"], rows: [["apples", 3, 1.2], ["pears", 5, 0.9]] };
    const { results } = await drive(
        [call("python_exec", { code: "x", token: true }), call("dereference", { token: "@tool:python_exec", pipe: "keys" })],
        (name) => name === "python_exec"
            ? { result: "a DataFrame", renderOut: { type: "python-out", df } }
            : { result: "" });

    const out = derefResult({ results });
    assert.match(out, /a 2x3 table \(name, qty, price\)/, "described as a table, not as N chars of text");
    assert.match(out, /\[\s*"name",\s*"qty",\s*"price"\s*\]/, "keys yields the COLUMNS");
});

test("mint: a JSON-looking result is typed json, a code render is typed code", async () => {
    const { results } = await drive(
        [call("exec", { js: "x", token: true }), call("dereference", { token: "@tool:exec", pipe: "keys" })],
        () => ({ result: '{"a":1,"b":2}' }));
    const out = derefResult({ results });
    assert.match(out, /— JSON, \d+ chars/, "a result that parses as JSON is typed json");
    assert.match(out, /\[\s*"a",\s*"b"\s*\]/);
});

// `look` at an @tool: pointer re-examines a screenshot the run already took — a NEW question about the SAME
// pixels, instead of re-shooting a page that may have scrolled since. The LOOP resolves it (it owns the store)
// and hands the image down, so `look` itself never learns about tokens.
test("look: an @tool: image pointer is rewritten into a look at that image", async () => {
    const shot = "data:image/png;base64,AAAA";
    const { got, results } = await drive(
        [call("look", { question: "what is here?", token: true }), call("look", { selector: "@tool:look", question: "any red text?" })],
        () => ({ result: "a page", image: shot, imageLabel: "viewport", renderOut: { type: "image", src: shot } }));

    const second = got.filter((g) => g.name === "look")[1];
    assert.equal(second.args._image, shot, "the loop resolved the pointer to the captured image");
    assert.match(second.args._imageLabel, /@tool:[0-9a-f]{7} \(captured at step 1\)/, "…labelled with where it came from");
    assert.equal(second.args.question, "any red text?", "the model's own question is preserved");
    assert.equal(results.filter((r) => r.name === "look").length, 2);
});

test("look: a pointer to a NON-image says what it actually is and redirects to dereference", async () => {
    const { results } = await drive(
        [call("exec", { js: "x", token: true }), call("look", { selector: "@tool:exec" })],
        () => ({ result: "some text output" }));
    const out = results.find((r) => r.name === "look").result;
    assert.match(out, /is text, \d+ chars .*, not an image — there is nothing to look at/);
    assert.match(out, /Read it with dereference instead/);
});

test("look: an unresolvable pointer faults like any other bad pointer", async () => {
    const { results, got } = await drive(
        [call("exec", { js: "x", token: true }), call("look", { selector: "@tool:zzzzzz" })],
        () => ({ result: "captured" }));
    const out = results.find((r) => r.name === "look").result;
    assert.match(out, /MemoryFault: pointer '@tool:zzzzzz' does not exist/);
    assert.equal(got.filter((g) => g.name === "look").length, 0, "and look is never invoked with a broken pointer");
});

test("look: an ordinary selector passes through untouched", async () => {
    const { got } = await drive([call("look", { selector: "#hero" })], () => ({ result: "ok" }));
    const l = got.find((g) => g.name === "look");
    assert.equal(l.args.selector, "#hero");
    assert.ok(!("_image" in l.args), "no pointer machinery on a normal look");
});

// `token` as a LABEL: the string is both the opt-in and the model's own name for the pointer.
test("token as a label: names the pointer in the reply, the listing, and the fault", async () => {
    const { results } = await drive(
        [call("python_exec", { code: "x", token: "the pricing table" }),
         call("dereference", { token: "@tool:python_exec" }),
         call("dereference", { token: "@tool:deadbe1" })],
        (name) => name === "python_exec" ? { result: "rows…" } : { result: "" });

    const [read, fault] = results.filter((r) => r.name === "dereference").map((r) => r.result);
    assert.match(read, /\(python_exec: "the pricing table"\) — text, \d+ chars/,
        "the model's own name leads, the DERIVED description still follows it");
    assert.match(fault, /\(2 steps back: python_exec: "the pricing table"\)/, "the fault lists it by name too");
});

test("token as a label: a string still opts IN (it is not just decoration)", async () => {
    const { results } = await drive(
        [call("exec", { js: "x", token: "nav links" }), call("dereference", { token: "@tool:exec" })],
        () => ({ result: "a\nb" }));
    // If the string hadn't counted as opting in, the id would never have been surfaced to the model.
    const execResult = results.find((r) => r.name === "exec").result;
    assert.match(execResult, /@tool:[0-9a-f]{7}/, "the handle was surfaced because the label opted in");
    assert.match(derefResult({ results }), /"nav links"/);
});

// REGRESSION (observed in a real session). A follow-up turn — "How did you compute this?" — dereferenced
// `python_exec` and got "Nothing has been captured in this run yet, so there is no pointer to read." The tool
// HAD run, in the previous turn of the same session. The store was created per runAgentLoop call, so each turn
// started empty, while the model still saw the earlier turn's `@tool:` pointers in its own history. Ids are
// already unique across turns (the loop offsets each turn's seq base), so one store per SESSION cannot collide.
test("dereference: a pointer from an EARLIER TURN of the same session still resolves", async () => {
    const tokenStore = new TokenStore();
    // Turn 1: run python_exec, capture an output. Nothing dereferences it yet.
    const first = await drive([call("python_exec", { code: "df.sum()", token: true })],
        () => ({ result: "grand total 6260" }), { tokenStore });
    assert.ok(first.results.find((r) => r.name === "python_exec"), "turn 1 captured a pointer");

    // Turn 2 (the follow-up): a NEW loop over the SAME session store, referencing the tool by NAME.
    const second = await drive([call("dereference", { token: "python_exec", pipe: "type" })],
        () => ({ result: "" }), { tokenStore, seqBase: 8 });
    const out = derefResult(second);
    assert.doesNotMatch(out, /MemoryFault/, "the previous turn's output is still readable");
    assert.doesNotMatch(out, /Nothing has been captured/);
    assert.match(out, /\(python_exec\)/, "and it resolved to that tool's capture");
});

test("dereference: the tool-name alias means the LATEST call, across turns too", async () => {
    const tokenStore = new TokenStore();
    await drive([call("python_exec", { code: "a", token: true })], () => ({ result: "FIRST" }), { tokenStore });
    await drive([call("python_exec", { code: "b", token: true })], () => ({ result: "SECOND" }), { tokenStore, seqBase: 8 });
    const third = await drive([call("dereference", { token: "python_exec" })], () => ({ result: "" }), { tokenStore, seqBase: 16 });
    assert.match(derefResult(third), /SECOND/, "the most recent call wins");
    assert.doesNotMatch(derefResult(third), /FIRST/);
});

// Without a shared store a one-shot run is unchanged: each loop owns its own pointers.
test("dereference: separate runs with no shared store stay isolated", async () => {
    await drive([call("python_exec", { code: "a", token: true })], () => ({ result: "FIRST" }));
    const next = await drive([call("dereference", { token: "python_exec" })], () => ({ result: "" }));
    assert.match(derefResult(next), /MemoryFault|Nothing has been captured/, "a fresh run has no prior pointers");
});

// A model often only decides an output is worth SHOWING after it has narrowed it. A piped dereference is a
// reduction the model just constructed, so it gets its own pointer — otherwise its only options are citing the
// whole original or retyping the view into the answer (which costs context and loses the render).
test("dereference: a PIPED view mints its own pointer, and that pointer resolves", async () => {
    const rows = ["q1 1455", "q2 1590", "q3 1555", "q4 1660", "TOTAL 6260"].join("\n");
    const { results } = await drive(
        [call("python_exec", { code: "df", token: true }), call("dereference", { token: "python_exec", pipe: "grep TOTAL" })],
        (name) => name === "python_exec" ? { result: rows } : { result: "" });
    const out = derefResult(results ? { results } : { results });
    assert.match(out, /TOTAL 6260/, "the reduction itself");
    const id = /\[this view is @tool:([0-9a-f]{7})/.exec(out)?.[1];
    assert.ok(id, "the view was given a pointer");
    assert.match(out, new RegExp(`!\\[label\\]\\(@tool:${id}:out\\)`), "…and says how to show it");

    // That pointer is real: a later step reads it back.
    const second = await drive(
        [call("python_exec", { code: "df", token: true }), call("dereference", { token: "python_exec", pipe: "grep TOTAL" }), call("dereference", { token: "dereference" })],
        (name) => name === "python_exec" ? { result: rows } : { result: "" });
    const reads = second.results.filter((r) => r.name === "dereference");
    assert.match(reads[1].result, /TOTAL 6260/, "the minted view is readable by name");
    assert.doesNotMatch(reads[1].result, /q1 1455/, "and holds the REDUCTION, not the original");
    assert.match(reads[1].result, /dereference: "python_exec \| grep TOTAL"/, "labelled with what produced it");
});

// The original exclusion still stands where it was right: with no pipe there is no new data, and the header
// already names the source's id, so a second handle for identical bytes would just clutter the store.
test("dereference: a read that transforms NOTHING mints no pointer", async () => {
    const run = async (args) => {
        const { results } = await drive(
            [call("python_exec", { code: "df", token: true }), call("dereference", args)],
            (name) => name === "python_exec" ? { result: "just one line" } : { result: "" });
        return results.filter((r) => r.name === "dereference").pop().result;
    };
    assert.doesNotMatch(await run({ token: "python_exec" }), /this view is @tool:/, "no pipe → no mint");
    assert.doesNotMatch(await run({ token: "python_exec", pipe: "  " }), /this view is @tool:/, "blank pipe → no mint");
    assert.doesNotMatch(await run({ token: "python_exec", pipe: "cat" }), /this view is @tool:/, "a pipe that changes nothing → no mint");
});

// The point of reading by NAME: `python_exec` means "the latest python_exec call" and MOVES when the tool runs
// again. A model that didn't pass `token: true` was never told that call's id, and it often only decides an
// output is worth keeping after seeing it — so the read hands back the stable id and says it is one.
test("dereference: reading by NAME hands back the stable id, and that id does not move", async () => {
    const { results } = await drive(
        [call("python_exec", { code: "first" }), call("dereference", { token: "python_exec" }),
         call("python_exec", { code: "second" }), call("dereference", { token: "python_exec" })],
        (name, args) => name === "python_exec" ? { result: args.code === "first" ? "ONE" : "TWO" } : { result: "" });
    const reads = results.filter((r) => r.name === "dereference");

    const pinned = /\[pinned: this call is @tool:([0-9a-f]{7})\./.exec(reads[0].result)?.[1];
    assert.ok(pinned, "reading by name pins the call it resolved to");
    assert.match(reads[0].result, /always means the LATEST python_exec call and will move/, "…and says the name moves");
    assert.match(reads[0].result, /ONE/);

    // The SAME name now resolves to the second call — the alias moved, exactly as the pin line warned.
    assert.match(reads[1].result, /TWO/, "the alias followed the newer call");
    const pinned2 = /\[pinned: this call is @tool:([0-9a-f]{7})\./.exec(reads[1].result)?.[1];
    assert.notEqual(pinned2, pinned, "…so it pins a different id");

    // …while the FIRST pin still means the first call. That is the whole point of handing it over.
    const after = await drive(
        [call("python_exec", { code: "first" }), call("dereference", { token: "python_exec" }),
         call("python_exec", { code: "second" }), call("dereference", { token: `@tool:${pinned}` })],
        (name, args) => name === "python_exec" ? { result: args.code === "first" ? "ONE" : "TWO" } : { result: "" });
    const byId = after.results.filter((r) => r.name === "dereference")[1].result;
    assert.match(byId, /ONE/, "the pinned id still reads the ORIGINAL call after the alias moved");
    assert.doesNotMatch(byId, /\[pinned:/, "and a read BY id doesn't re-pin — it already holds the handle");
});

// A LABEL is not a moving target, and the pin line used to say it was. The condition was "the reference you
// gave is not the id it resolved to", which is true of a label as well as a tool alias — so a label read was
// told its own handle "always means the LATEST call and will move when you run it again", which is false. The
// model then repeated it back as a rule it had learned, which is how it was noticed. The message also quoted
// the value's DISPLAY name (`look: "hud render check"`) as though that were a reference form; it is not one,
// and a model copying it would write a handle that resolves to nothing.
test("dereference: reading by LABEL pins the id WITHOUT claiming the label moves", async () => {
    const { results } = await drive(
        [call("python_exec", { code: "df", token: "the budget table" }),
         call("dereference", { token: '@tool:"the budget table"' })],
        (name) => name === "python_exec" ? { result: "ROWS" } : { result: "" });
    const read = results.filter((r) => r.name === "dereference").pop().result;

    assert.match(read, /this label names @tool:[0-9a-f]{7}\./, "it still hands over the stable id");
    assert.match(read, /ROWS/);
    assert.doesNotMatch(read, /will move when you run it again/, "a label does not move — only a tool alias does");
    assert.doesNotMatch(read, /always means the LATEST/, "…so it must not be told that it does");
    // The HEAD line names the value (`@tool:x (python_exec: "the budget table") — text, …`), which is what it
    // is for. The PIN line is the one that teaches a spelling, so it is the one that must not quote a form
    // nobody can type — check it on its own rather than on the whole result.
    const pin = /\[this label names[^\]]*\]/.exec(read)?.[0] ?? "";
    assert.doesNotMatch(pin, /python_exec: "the budget table"/, "the pin never quotes a non-reference form");
});

// The alias message has to quote the alias the model would actually type, not a rendering of it.
test("dereference: the moving-target warning quotes the BARE tool form", async () => {
    const { results } = await drive(
        [call("python_exec", { code: "df", token: "some label" }), call("dereference", { token: "python_exec" })],
        (name) => name === "python_exec" ? { result: "ROWS" } : { result: "" });
    const read = results.filter((r) => r.name === "dereference").pop().result;
    assert.match(read, /@tool:python_exec always means the LATEST python_exec call and will move/);
    assert.doesNotMatch(read, /"python_exec: "some label"" always means/, "not the display name");
});

// A soft label match must never be silent: an address dereference that quietly picks different data is the
// failure that costs ten steps of the model explaining an anomaly it caused itself.
test("dereference: a label resolved by SIMILARITY says so; an exact one says nothing", async () => {
    const run = async (query) => {
        const { results } = await drive(
            [call("python_exec", { code: "df", token: "the table of sales" }), call("dereference", { token: `@tool:${JSON.stringify(query)}` })],
            (name) => name === "python_exec" ? { result: "ROWS" } : { result: "" });
        return derefResult({ results });
    };

    const soft = await run("sales table");
    assert.match(soft, /ROWS/, "it did resolve");
    assert.match(soft, /resolved by similarity, not an exact name/);
    assert.match(soft, /you asked for "sales table"/, "echoes what the model actually wrote");
    assert.match(soft, /closest label was "the table of sales"/, "…and what it got");
    assert.match(soft, /\(1\.00\)/, "…with the score, so a weak match is visible as one");
    assert.match(soft, /list what you have with dereference and no token/, "…and the way to check");

    // An EXACT match approximated nothing, so it says nothing.
    const exact = await run("the table of sales");
    assert.match(exact, /ROWS/);
    assert.doesNotMatch(exact, /resolved by similarity/);
});

// The exec path cannot carry the advisory in the value. `ml.dereference()` returns a string a script is about
// to JSON.parse / split / pipe, so a note appended to it would corrupt the data — the tool path appends text
// because there the model READS the result, and these are genuinely different channels.
test("dereference: a soft match reaches exec as a console warning, leaving the VALUE clean", async () => {
    let resolver = null;
    await drive(
        [call("python_exec", { code: "df", token: "the table of sales" }), { content: "done", tool_calls: [] }],
        () => ({ result: "ROWS" }),
        { tokenSink: (fn) => { resolver = fn; } });
    assert.equal(typeof resolver, "function");

    // Exact: the value, and nothing to advise about.
    const exact = resolver('@tool:"the table of sales"');
    assert.equal(exact.value, "ROWS");
    assert.equal(exact.warning, undefined);

    // Soft: the SAME clean value, with the advisory beside it for the caller to console.warn.
    const soft = resolver('@tool:"sales table"');
    assert.equal(soft.value, "ROWS", "the value is untouched — this is what the script operates on");
    assert.match(soft.warning, /^ml\.dereference: resolved "sales table" to the label "the table of sales" by similarity/);
    assert.match(soft.warning, /\(1\.00\)/, "with the score, so a weak match is visible");
    assert.doesNotMatch(soft.value, /similarity/, "and nothing about the resolution leaked into the data");
});

// Calling with NO argument is the inventory. It used to be reachable only by provoking the "token is
// required" error, which is backwards for a mechanism whose job is confidence: a model that cannot cheaply
// see what it holds will guess, and a model that expects to guess wrong retypes the data instead.
test("dereference: no argument lists what the session holds, as a real read", async () => {
    const { results } = await drive(
        [call("python_exec", { code: "df", token: "the sales table" }),
         call("exec", { js: "x", token: true }),
         call("dereference", {})],
        (name) => name === "python_exec" ? { result: "ROWS" } : { result: "SURVEY" });
    const out = derefResult({ results });

    assert.doesNotMatch(out, /^Error/, "an inventory is a legitimate read, not a validation failure");
    assert.match(out, /2 pointers in this session:/);
    assert.match(out, /@tool:[0-9a-f]{7} \(python_exec: "the sales table"\) text \d+ chars, step 1/, "each carries its name, TYPE and age");
    assert.match(out, /@tool:[0-9a-f]{7} \(exec\) text \d+ chars, step 2/);
    // It teaches the reference forms by example, which is cheaper than paying for a paragraph every run.
    assert.match(out, /Read one by passing it as `token`/);
    assert.match(out, /or by its label: @tool:"the sales table"/);
    // No column padding — it is read by a model (see the AGENTS.md rule).
    for (const line of out.split("\n").filter((l) => l.includes("@tool:"))) {
        assert.doesNotMatch(line.trimStart(), / {2,}/, `padded: ${JSON.stringify(line)}`);
    }
});

test("dereference: an empty session says how to fill it, not that something went wrong", async () => {
    const { results } = await drive([call("dereference", {})], () => ({ result: "" }));
    const out = derefResult({ results });
    assert.doesNotMatch(out, /^Error/);
    assert.match(out, /No pointers captured yet/);
    assert.match(out, /token: true/, "and names the way to create one");
});

// --- a table pointer read in a python_exec cell (ml.table) ---

// A TABLE POINTER read in a python_exec cell, `ml.table('@tool:…')`: the loop owns the store, so it resolves each pointer the
// code names as a literal to the table itself and hands that down as `_tablePointers`, labelled with where it came from.
// Whether it is the WHOLE table is the read's call (it refuses a preview); the loop only resolves. A model cannot forge
// `_tablePointers`: the loop drops every `_` argument it writes.
const STOCK = { type: "table", columns: ["sku", "stock"], rows: [["a", 5], ["b", 7]], rowCount: 2 };
test("python_exec: a table pointer the code reads is resolved to the table, beside a selector it leaves alone", async () => {
    const { got } = await drive(
        [call("fetch_url", { url: "https://x.test/stock.arrow", token: "the stock table" }),
         call("python_exec", { code: `df = ml.table('@tool:"the stock table"')\nother = ml.table("#sales")\nreturn len(df)` }, "c2"),
         call("python_exec", { code: "return 1", _tablePointers: { '@tool:"the stock table"': { columns: ["forged"], rows: [] } } }, "c3")],
        (name) => (name === "fetch_url" ? { result: "type: arrow", renderOut: STOCK } : { result: "2" }));
    const [read, forged] = got.filter((g) => g.name === "python_exec");
    assert.deepEqual(Object.keys(read.args._tablePointers), ['@tool:"the stock table"'], "only the pointer: a selector is the page's to read");
    const df = read.args._tablePointers['@tool:"the stock table"'];
    assert.deepEqual(df.columns, ["sku", "stock"]);
    assert.deepEqual(df.rows, [["a", 5], ["b", 7]], "the rows themselves travel, not the pointer");
    assert.deepEqual(df.shape, [2, 2], "…with the shape, so the read can tell a whole table from a preview");
    assert.match(df.pointer, /^@tool:[0-9a-f]{7} \("the stock table"\)$/, "…and named by the pointer it came from");
    assert.equal(forged.args._tablePointers, undefined, "a `_tablePointers` the model wrote never reaches the tool");
});

test("a table pointer whose render names a STORED value keeps the key and claims it for the run, once per pointer", async () => {
    const claimed = [], store = new TokenStore();
    const PREVIEW = { ...STOCK, rowCount: 300_000, value: "v0123456789abcdef" };
    await drive(
        [call("fetch_url", { url: "https://x.test/big.csv", token: "the big table" }), call("fetch_url", { url: "https://x.test/small.csv" }, "c2")],
        (name, args) => ({ result: "type: csv", renderOut: args.url.includes("big") ? PREVIEW : STOCK }),
        { tokenStore: store, claimValue: (key) => claimed.push(key) });
    const [big, small] = store.all();
    assert.equal(big.value, "v0123456789abcdef", "the pointer names the whole table, not just its preview");
    assert.deepEqual(big.table.shape, [300_000, 2]);
    assert.equal(small.value, undefined, "a table whose preview is the whole of it stores nothing");
    assert.deepEqual(claimed, ["v0123456789abcdef"]);
});

test("python_exec: a pointer to a STORED table hands down its key with the split decisions, on either host", async () => {
    const PREVIEW = { ...STOCK, rowCount: 300_000, value: "v0123456789abcdef", delimiter: ";", headerless: true };
    const script = [call("fetch_url", { url: "https://x.test/big.csv", token: "the big table" }), call("python_exec", { code: `return len(ml.table('@tool:"the big table"'))` }, "c2")];
    const tool = (name) => (name === "fetch_url" ? { result: "type: csv", renderOut: PREVIEW } : { result: "300000" });
    const ptr = (r) => r.got.find((g) => g.name === "python_exec").args._tablePointers['@tool:"the big table"'];
    const bg = ptr(await drive(script, tool, { claimValue: () => {} }));
    assert.equal(bg.value, "v0123456789abcdef", "the loader reads the whole table by this key");
    assert.equal(bg.delimiter, ";");
    assert.equal(bg.headerless, true, "…split exactly as the preview was");
    // A page-hosted run passes no claimValue and still loads the whole table: the worker decides the read on what it
    // handed that tab, so the loader gets the same key rather than the preview refusal.
    const page = ptr(await drive(script, tool));
    assert.equal(page.value, "v0123456789abcdef", "a page-hosted run loads the whole table too");
    assert.equal(page.delimiter, ";");
});

test("a python_exec that returned a frame past its preview makes a pointer with the WHOLE size, naming its stored value", async () => {
    const claimed = [], store = new TokenStore();
    const df = { columns: ["x"], rows: [[0], [1]], rowCount: 1000, value: "v00000000000000aa" };
    await drive([call("python_exec", { code: "return frame", token: "the frame" })],
        () => ({ result: "[1000 rows x 1 columns]", renderOut: { type: "python-out", stdout: "", df } }),
        { tokenStore: store, claimValue: (k) => claimed.push(k) });
    const [v] = store.all();
    assert.deepEqual(v.table.shape, [1000, 1], "not the 2 rows the render holds");
    assert.equal(v.table.truncated, true);
    assert.equal(v.value, "v00000000000000aa");
    assert.deepEqual(claimed, ["v00000000000000aa"]);
});

test("a pointer read carries its stored table's key on EITHER host, since the worker gates the read itself", async () => {
    const PREVIEW = { ...STOCK, rowCount: 300_000, value: "v0123456789abcdef" };
    const script = [call("fetch_url", { url: "https://x.test/big.csv", token: "the big table" })];
    const tool = () => ({ result: "type: csv", renderOut: PREVIEW });
    let read;
    await drive(script, tool, { claimValue: () => {}, tokenSink: (fn) => { read = fn; } });
    assert.equal(read('@tool:"the big table"').meta.value, "v0123456789abcdef");
    // A PAGE-hosted run passes no claimValue (its values are held for the tab, claimed when the worker disclosed the
    // key). The key still travels, because what decides the read is the worker's own record, not the loop's.
    await drive(script, tool, { tokenSink: (fn) => { read = fn; } });
    assert.equal(read('@tool:"the big table"').meta.value, "v0123456789abcdef", "a page-hosted run gets the key too");
});

test("python_exec: a pointer to something that is not a table is held as its fault, which the cell's call raises", async () => {
    const { got } = await drive(
        [call("exec", { js: "x", token: "the log" }), call("python_exec", { code: `return ml.table('@tool:"the log"')` }, "c2")],
        () => ({ result: "some text output" }));
    const py = got.find((g) => g.name === "python_exec");
    assert.ok(py, "the cell runs: only the line that names the pointer fails, as a branch that never reaches it would not");
    assert.match(py.args._tablePointers['@tool:"the log"'].error, /^@tool:[0-9a-f]{7} is text, .*not a table, so ml\.table cannot read it as a DataFrame/);
});

test("python_exec: an unresolvable table pointer is held as its MemoryFault, and code naming no pointer gets none", async () => {
    const { got } = await drive(
        [call("python_exec", { code: "return ml.table('@tool:zzzzzzz')" }),
         call("python_exec", { code: "a = ml.table('https://x.test/a.csv')\nb = ml.table('current')\n# ml.table('@tool:zzzzzzz')" }, "c2")],
        () => ({ result: "ok" }));
    const [bad, plain] = got.filter((g) => g.name === "python_exec");
    assert.match(bad.args._tablePointers["@tool:zzzzzzz"].error, /MemoryFault: pointer '@tool:zzzzzzz' does not exist/);
    assert.equal(plain.args._tablePointers, undefined, "no pointer literal (a comment is not one): nothing resolved, args as written");
});

// --- a CUT copy names its pointer and how to read further -----------------------------------------------------------

test("a cut output tells the model where the rest is and how to read it, on the result itself", async () => {
    const full = Array.from({ length: 300 }, (_, i) => `row ${i + 1}`).join("\n");
    const { results } = await drive(
        [call("exec", { js: "x" })],
        () => ({ result: full.slice(0, 120) + "…", renderOut: { type: "exec-out", stdout: full, seen: 120 } }));
    const out = results.find((r) => r.name === "exec").result;
    const m = /\n\[your copy is cut: @tool:[0-9a-f]{7} holds \d+ chars of this output\. Read further with dereference and a pipe \((.+)\) instead of running it again\.\]$/.exec(out);
    assert.ok(m, out);
    assert.doesNotMatch(out, / {2}/, "model-facing text never pads");
    // Every form the note teaches runs in the pipe dialect: it once advised `sed -n`, which the dialect refuses.
    const { runPipe } = await import("../src/pointers/text-pipe.ts");
    const forms = m[1].split(/[,;]|: /).map((f) => f.trim()).filter((f) => /^[a-z]/.test(f) && !/^lines /.test(f));
    assert.ok(forms.length >= 4, `forms read from the note: ${JSON.stringify(forms)}`);
    for (const f of forms) {
        const pipe = f.replace("PATTERN", "row").replace("B-A+1", "3").replace(/\b[NB]\b/g, "20");
        assert.doesNotThrow(() => runPipe(full, pipe), `the note teaches "${f}", which the pipe dialect refuses`);
    }
    assert.equal(runPipe(full, "head -n 20 | tail -n 3"), "row 18\nrow 19\nrow 20", "the range form reads lines A to B");
});

test("a cut RETURN value (nothing printed) is cut the same way: its pointer holds the fuller value, and the note says so", async () => {
    const full = Array.from({ length: 30 }, (_, i) => `rep ${i + 1},${i * 10}`).join("\n");
    const { results } = await drive(
        [call("exec", { js: "x", maxChars: 120 })],
        () => ({ result: full.slice(0, 120) + "… [first 120 of " + full.length + " chars]", renderOut: { type: "exec-out", value: full, valueSeen: 120 } }));
    const out = results.find((r) => r.name === "exec").result;
    assert.match(out, new RegExp(`\\[your copy is cut: @tool:[0-9a-f]{7} holds ${full.length} chars of this output\\.`));
});

test("an output the model got whole carries no cut note", async () => {
    const { results } = await drive([call("exec", { js: "x" })], () => ({ result: "short", renderOut: { type: "exec-out", stdout: "short" } }));
    assert.equal(results.find((r) => r.name === "exec").result, "short");
});

// --- a worker-made textValue makes a result citable, and its textChars is what the cut line names ---

const TASK_TOOLS = [...TOOLS, { name: "task", description: "", parameters: { type: "object", properties: {} } }];

test("a task tail cut to its ceiling is cited: the id is minted, the key claimed, and the cut line names the id and textChars", async () => {
    const claimed = [], store = new TokenStore();
    const { results } = await drive(
        [call("task", { op: "tail", id: "t000000" })],
        () => ({ result: "tail text", textValue: "k-task-whole", textChars: 16_000 }),
        { tools: TASK_TOOLS, tokenStore: store, claimValue: (key) => claimed.push(key) });
    const [t] = store.all();
    assert.ok(t, "a task result that carries a textValue gets a pointer although task is not citable");
    assert.equal(t.value, "k-task-whole");
    assert.deepEqual(claimed, ["k-task-whole"]);
    assert.match(results.find((r) => r.name === "task").result, new RegExp(`\\[your copy is cut: @tool:${t.id} holds 16000 chars of this output\\.`));
});

test("a fetch_url past its preview names its stored whole on the cut line", async () => {
    const store = new TokenStore();
    const { results } = await drive(
        [call("fetch_url", { url: "https://x.test/long.txt" })],
        () => ({ result: "a".repeat(100), textValue: "k-fetch-whole", textChars: 9000 }),
        { tokenStore: store, claimValue: () => {} });
    const [t] = store.all();
    assert.equal(t.value, "k-fetch-whole");
    assert.match(results.find((r) => r.name === "fetch_url").result, new RegExp(`\\[your copy is cut: @tool:${t.id} holds 9000 chars`));
});

test("a task result with no textValue stays uncited, and a failed call with one mints nothing", async () => {
    const store = new TokenStore();
    const { results } = await drive(
        [call("task", { op: "tail", id: "t000000" }), call("task", { op: "tail", id: "t000001" }, "c2")],
        (name, args) => args.id === "t000000" ? { result: "plain tail" } : { result: "Error: the host could not read it", textValue: "k-failed", textChars: 9000 },
        { tools: TASK_TOOLS, tokenStore: store, claimValue: () => {} });
    assert.equal(store.all().length, 0, "no pointer for either");
    const [plain, failed] = results.filter((r) => r.name === "task");
    assert.equal(plain.result, "plain tail");
    assert.doesNotMatch(failed.result, /your copy is cut/);
});

test("a textChars that is not larger than the model's copy adds no cut line", async () => {
    const { results } = await drive(
        [call("fetch_url", { url: "https://x.test/a.txt" })],
        () => ({ result: "a".repeat(100), textValue: "k-same", textChars: 100 }),
        { tokenStore: new TokenStore(), claimValue: () => {} });
    assert.doesNotMatch(results.find((r) => r.name === "fetch_url").result, /your copy is cut/);
});

// --- what a dereference step DRAWS: the value, not the notes addressed to the model ---

test("dereference: the step renders the value alone, and the model still gets the header and the citing note", async () => {
    const rows = ["q1 1455", "q2 1590", "TOTAL 3045"].join("\n");
    const emitted = [], results = [];
    let i = 0;
    const turns = [call("python_exec", { code: "df", token: true }), call("dereference", { token: "python_exec", pipe: "grep TOTAL" })];
    await runAgentLoop("t", { tools: TOOLS, maxSteps: () => 6, toolTokens: true, runHash: "abcdef" }, {
        callModel: async () => turns[i++] || { content: "done", tool_calls: [] },
        runTool: async (name) => name === "python_exec" ? { result: rows } : { result: "" },
        autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        pushToolResult: (m, c, result) => { results.push({ name: c.name, result }); m.push({ role: "tool", content: result }); },
        emit: (e) => emitted.push(e),
    });
    const done = emitted.filter((e) => e.tool === "dereference" && e.result != null).at(-1);
    assert.deepEqual(done.renderOut, { type: "exec-out", value: "TOTAL 3045" });
    // The raw result, which the step's raw view and both exports show, is still everything the model read.
    assert.match(done.result, /^@tool:[0-9a-f]{7} \(/);
    assert.match(done.result, /\[this view is @tool:/);
    assert.equal(results.find((r) => r.name === "dereference").result, done.result);
});

// --- an image a python_exec DREW: an image pointer, and `look` says it was never the page ---
// A matplotlib figure lands on the step's `python-out` render as `image`. Typed by its text, the pointer listed as "text
// 12 chars" and nothing said there was a picture to look at; looked at, it was called a stale screenshot of the page.

const FIGURE = "data:image/png;base64,iVBORw0KGgo=";
const drewFigure = (name) => name === "python_exec"
    ? { result: "<Figure>", renderOut: { type: "python-out", stdout: "<Figure>", image: FIGURE } }
    : { result: "" };

test("python figure: a python_exec that drew an image mints an IMAGE pointer", async () => {
    const { results } = await drive(
        [call("python_exec", { code: "plt.plot([1,2])", token: true }), call("dereference", { token: "@tool:python_exec" })],
        drewFigure);
    assert.match(derefResult({ results }), /^@tool:[0-9a-f]{7} \(python_exec\) — an image/, "typed an image, not text");
});

test("python figure: look at its pointer gets the figure, labelled as DRAWN rather than captured", async () => {
    const { got } = await drive(
        [call("python_exec", { code: "plt.plot([1,2])", token: true }), call("look", { selector: "@tool:python_exec", question: "is the line rising?" })],
        drewFigure);
    const l = got.find((g) => g.name === "look");
    assert.equal(l.args._image, FIGURE);
    assert.equal(l.args._imageDrawn, true);
    assert.match(l.args._imageLabel, /@tool:[0-9a-f]{7} \(drawn by python_exec at step 1\)/);
});

test("python figure: a screenshot pointer is still a CAPTURE (the control)", async () => {
    const shot = "data:image/png;base64,AAAA";
    const { got } = await drive(
        [call("look", { token: true }), call("look", { selector: "@tool:look" })],
        () => ({ result: "a page", image: shot, renderOut: { type: "image", src: shot } }));
    const second = got.filter((g) => g.name === "look")[1];
    assert.equal(second.args._imageDrawn, undefined);
    assert.match(second.args._imageLabel, /\(captured at step 1\)/);
});

test("python figure: both looks tell the model what the pixels are; native look shows them without touching the page", async () => {
    const { buildLookTool } = await import("../src/tools/builtin-tools.ts");
    const { buildNativeLookTool } = await import("../src/ml/ml-vision.ts");
    const { defineTool } = await import("../src/ml/ml-tool-factories.ts");
    const asked = [];
    const host = new Proxy({ chat: async (q, o) => { asked.push({ q, images: o.images }); return "a rising line"; } },
        { get: (t, k) => k in t ? t[k] : (() => { throw new Error(`the page was used: ${String(k)}`); }) });
    const args = { selector: "@tool:abc1234", _image: FIGURE, _imageLabel: "@tool:abc1234 (drawn by python_exec at step 1)", _imageDrawn: true };

    const delegated = await buildLookTool({ defineTool }, { model: "reader-vl", host }).run(args);
    assert.equal(delegated.content, "a rising line");
    assert.deepEqual(asked[0].images, [FIGURE]);
    assert.match(asked[0].q, /an image drawn by code earlier in this run \(@tool:abc1234 \(drawn by python_exec at step 1\)\), not a screenshot of the page/);
    assert.doesNotMatch(asked[0].q, /screenshot captured EARLIER/);

    const native = await buildNativeLookTool({ defineTool }, { host }).run(args);
    assert.equal(native.image, FIGURE, "the driver is shown the figure itself");
    assert.match(native.content, /drawn by code .* not a screenshot of the page\. Shown to you in the next message\./);
    const capture = await buildNativeLookTool({ defineTool }, { host }).run({ ...args, _imageDrawn: undefined, _imageLabel: "@tool:abc1234 (captured at step 1)" });
    assert.match(capture.content, /screenshot captured EARLIER in this run .*, not the page as it is now/);
});

// --- an attached file: `@file:` read by pages (FILE_ATTACHMENTS.md, slice 3) -------------------------------------------

const { fileId } = await import("../src/pointers/file-pointer.ts");
const FILE_DOC = { pageCount: 4, pages: [1, 2, 3, 4].map((n) => ({ n, text: `page ${n} text\nrevenue ${n * 10}`, kind: "text", measure: {} })) };
/** A store holding one attached file, and a value store that answers its document by key. */
function withFile(over = {}) {
    const tokenStore = new TokenStore();
    const f = tokenStore.files.note({ id: fileId("abcdef", 0), name: "report.pdf", type: "application/pdf", bytes: 900, pages: 4, read: 4, turn: 1,
        doc: "k-doc", data: "k-data", sha256: "aa", chars: 100, figures: [], scans: [], ...over });
    const reads = [];
    const readText = async (key) => { reads.push(key); if (key !== "k-doc") throw new Error("ValueMissing: evicted"); return JSON.stringify(FILE_DOC); };
    return { tokenStore, f, reads, readText };
}

test("dereference @file: reads pages through the pipe, from the stored document, with a header naming who attached it", async () => {
    const { tokenStore, f, reads, readText } = withFile();
    const r = await drive([call("dereference", { token: `@file:${f.id}`, pipe: "pages 2-3 | grep revenue" })], () => ({ result: "" }), { tokenStore, readText });
    assert.equal(derefResult(r), `@file:${f.id} "report.pdf": attached by the person. PDF, 4 pages.\n\nrevenue 20\nrevenue 30`);
    assert.deepEqual(reads, ["k-doc"]);
});

test("dereference @file: by its quoted name; with no pipe, every page as sections", async () => {
    const { tokenStore, readText } = withFile();
    const r = await drive([call("dereference", { token: '@file:"report.pdf"' })], () => ({ result: "" }), { tokenStore, readText });
    assert.match(derefResult(r), /<page n="1">\npage 1 text\nrevenue 10\n<\/page>\n<page n="2">/);
});

test("dereference @file: errors are sentences the model can act on: an absent page, an unknown file, a document gone", async () => {
    const { tokenStore, f, readText } = withFile();
    const r = await drive([
        call("dereference", { token: `@file:${f.id}`, pipe: "pages 9" }, "a"),
        call("dereference", { token: "@file:report.pdf" }, "b"),
        call("dereference", { token: "@tool:" + f.id }, "c"),
    ], () => ({ result: "" }), { tokenStore, readText });
    const out = r.results.filter((x) => x.name === "dereference").map((x) => x.result);
    assert.match(out[0], /^Error: `pages`: this file holds pages 1-4; it has no page 9\./);
    assert.match(out[1], /^Error: '@file:report\.pdf' is a file NAME, and a name must be quoted/);
    assert.match(out[2], /^Error: MemoryFault: pointer '@tool:/, "a file's id is not a tool output's");
    const gone = withFile({ doc: "k-gone" });
    const g = await drive([call("dereference", { token: `@file:${gone.f.id}`, pipe: "pages 1" })], () => ({ result: "" }), { tokenStore: gone.tokenStore, readText: gone.readText });
    assert.match(derefResult(g), /^Error: ValueMissing: evicted/);
});

test("the inventory lists attached files before tool outputs, with how to read one", async () => {
    const { tokenStore, f, readText } = withFile();
    const r = await drive([call("dereference", {})], () => ({ result: "" }), { tokenStore, readText });
    assert.equal(derefResult(r), `1 file attached by the person:\n  @file:${f.id} "report.pdf" PDF, 4 pages, turn 1\nRead one by pages: token "@file:${f.id}", pipe "pages 1-3".\nNo tool outputs captured yet.`);
});

test("a read stopped short says so in the read's header and the inventory, as the outline does; a one-page file's hint asks for page 1", async () => {
    const cut = withFile({ pages: 900, read: 4 });
    const r = await drive([call("dereference", { token: `@file:${cut.f.id}`, pipe: "pages 1" }, "a"), call("dereference", {}, "b")], () => ({ result: "" }), { tokenStore: cut.tokenStore, readText: cut.readText });
    const [read, inv] = r.results.filter((x) => x.name === "dereference").map((x) => x.result);
    assert.match(read, /^@file:\S+ "report\.pdf": attached by the person\. PDF, 4 of 900 pages read\.\n/);
    assert.match(inv, /"report\.pdf" PDF, 4 of 900 pages read, turn 1\n/);
    const one = withFile({ pages: 1, read: 1 });
    const o = await drive([call("dereference", {})], () => ({ result: "" }), { tokenStore: one.tokenStore, readText: one.readText });
    assert.match(derefResult(o), /PDF, 1 page, turn 1\nRead one by pages: token "@file:\S+", pipe "pages 1"\./);
});

test("ml.dereference's resolver answers an attached file with what it is and its stored key, never its text, and reads nothing", async () => {
    const { tokenStore, f, reads, readText } = withFile();
    let sink;
    await drive([], () => ({ result: "" }), { tokenStore, readText, tokenSink: (fn) => { sink = fn; } });
    const r = sink(`@file:${f.id}`, "pages 2");
    assert.equal(r.value, `@file:${f.id} "report.pdf": attached by the person. PDF, 4 pages.`);
    assert.deepEqual(r.meta, { id: f.id, tool: "attached", kind: "text", step: 0, value: "k-doc",
        file: { name: "report.pdf", type: "application/pdf", bytes: 900, turn: 1, pages: 4 } });
    assert.deepEqual(reads, [], "the resolver cannot wait on the store, so it does not read it");
    assert.deepEqual(sink('@file:"report.pdf"').meta.id, f.id, "by its quoted name too");
    assert.throws(() => sink("@file:report.pdf"), /is a file NAME, and a name must be quoted/, "a bad reference throws the tool's sentence");
});

// --- an attached text file, or a long paste: `@file:` read as its text ----------------------------------------------

/** A store holding one attached text file, whose stored row is the text itself. */
function withText() {
    const tokenStore = new TokenStore();
    const f = tokenStore.files.note({ id: fileId("abcdef", 1), name: "server.log", type: "text/plain", bytes: 60, lines: 4, pages: 0, read: 0, turn: 2,
        doc: "k-text", data: "k-text", sha256: "bb", chars: 60, figures: [], scans: [] });
    const readText = async (key) => { if (key !== "k-text") throw new Error("ValueMissing: evicted"); return "boot ok\nERROR disk full\nretry\nERROR disk full\n"; };
    return { tokenStore, f, readText };
}

test("dereference @file: of a text file reads its text through the pipe, with a header saying it is text and how many lines", async () => {
    const { tokenStore, f, readText } = withText();
    const r = await drive([call("dereference", { token: `@file:${f.id}`, pipe: "grep -n ERROR" }, "a"), call("dereference", { token: '@file:"server.log"', pipe: "head -n 1" }, "b")], () => ({ result: "" }), { tokenStore, readText });
    const [grep, head] = r.results.filter((x) => x.name === "dereference").map((x) => x.result);
    assert.equal(grep, `@file:${f.id} "server.log": attached by the person. Text, 4 lines.\n\n2:ERROR disk full\n4:ERROR disk full`);
    assert.match(head, /Text, 4 lines\.\n\nboot ok$/);
    assert.ok(!/<page/.test(grep + head), "a text file has no page sections");
});

test("the inventory lists a text file with its lines and how to read it; ml.dereference's resolver says it has lines, not pages", async () => {
    const { tokenStore, f, readText } = withText();
    const r = await drive([call("dereference", {})], () => ({ result: "" }), { tokenStore, readText });
    assert.equal(derefResult(r), `1 file attached by the person:\n  @file:${f.id} "server.log" Text, 4 lines, turn 2\nRead one through a pipe: token "@file:${f.id}", pipe "head -n 100".\nNo tool outputs captured yet.`);
    let sink;
    await drive([], () => ({ result: "" }), { tokenStore, readText, tokenSink: (fn) => { sink = fn; } });
    assert.deepEqual(sink(`@file:${f.id}`).meta.file, { name: "server.log", type: "text/plain", bytes: 60, turn: 2, lines: 4 });
});

// --- ml.dereference of an attached file, read in the worker from the run's held rows (FILE_ATTACHMENTS.md, slice 3) ---

const { IDBFactory, IDBKeyRange } = await import("fake-indexeddb");
/** A run whose shelf holds a PDF and a text file, both stored as the attach path stores them (held rows of the run). */
async function heldFiles(runId) {
    globalThis.indexedDB ??= new IDBFactory();
    globalThis.IDBKeyRange ??= IDBKeyRange;
    // The store reads its budget from the settings, and a file's read derives the session's fakes under the key kept in
    // local storage (sw-fake-key.ts); nothing else here touches chrome.
    const local = {};
    globalThis.chrome ??= { storage: { sync: { get: async (d) => d }, local: { get: async (k) => (k in local ? { [k]: local[k] } : {}), set: async (o) => { Object.assign(local, o); } } }, alarms: { create() {}, onAlarm: { addListener() {} } } };
    const { storeHeld } = await import("../src/sw/sw-values.ts");
    const doc = await storeHeld(new Blob([JSON.stringify(FILE_DOC)]), "paged", "report.pdf", runId);
    const text = await storeHeld(new Blob(["boot ok\nERROR disk full\nretry\n"]), "text", "server.log", runId);
    const tokenStore = new TokenStore();
    const pdf = tokenStore.files.note({ id: fileId(runId, 0), name: "report.pdf", type: "application/pdf", bytes: 900, pages: 4, read: 4, turn: 1,
        doc: doc.key, data: "k-data", sha256: "aa", chars: 100, figures: [], scans: [] });
    const log = tokenStore.files.note({ id: fileId(runId, 1), name: "server.log", type: "text/plain", bytes: 30, lines: 3, pages: 0, read: 0, turn: 2,
        doc: text.key, data: text.key, sha256: "bb", chars: 30, figures: [], scans: [] });
    let deref;
    await drive([], () => ({ result: "" }), { tokenStore, tokenSink: (fn) => { deref = fn; } });
    return { deref, pdf, log, keys: [doc.key, text.key] };
}

test("ml.dereference reads an attached PDF as its page sections and a text file as its text, through the pipe, with no store key in what it answers", async () => {
    const { derefWhole } = await import("../src/sw/worker-readonly-ml.ts");
    const { pipeStages } = await import("../src/pointers/token-pipe.ts");
    const { deref, pdf, log, keys } = await heldFiles("deref-file-a");
    const whole = await derefWhole("deref-file-a", deref, `@file:${pdf.id}`, []);
    assert.match(whole.value, /^<page n="1">\npage 1 text\nrevenue 10\n<\/page>\n<page n="2">/);
    assert.equal((whole.value.match(/<page n=/g) ?? []).length, 4, "every page");
    assert.deepEqual(whole.meta, { id: pdf.id, tool: "attached", kind: "text", step: 0, file: { name: "report.pdf", type: "application/pdf", bytes: 900, turn: 1, pages: 4 } });
    const piped = await derefWhole("deref-file-a", deref, '@file:"report.pdf"', pipeStages("pages 2-3 | grep revenue"));
    assert.equal(piped.value, "revenue 20\nrevenue 30");
    const text = await derefWhole("deref-file-a", deref, `@file:${log.id}`, pipeStages("grep -n ERROR"));
    assert.equal(text.value, "2:ERROR disk full");
    assert.equal(text.meta.file.lines, 3);
    for (const r of [whole, piped, text]) for (const k of keys) assert.ok(!JSON.stringify(r).includes(k), "the held row's key stays in the worker");
    await assert.rejects(derefWhole("deref-file-a", deref, `@file:${pdf.id}`, pipeStages("pages 9")), /this file holds pages 1-4; it has no page 9/);
});

test("ml.dereference of an attached file: an unpiped read is charged its size, so a survey's budget bounds a loop of them", async () => {
    const { derefWhole } = await import("../src/sw/worker-readonly-ml.ts");
    const { deref, pdf } = await heldFiles("deref-file-b");
    const charged = [];
    await derefWhole("deref-file-b", deref, `@file:${pdf.id}`, [], { charge: (n) => charged.push(n) });
    assert.equal(charged.length, 1);
    assert.ok(charged[0] >= JSON.stringify(FILE_DOC).length, `charged ${charged[0]}`);
});

test("ADVERSARIAL: another run's resolver, or a run that does not hold the rows, reads an attached file as absent, never as its text", async () => {
    const { derefWhole } = await import("../src/sw/worker-readonly-ml.ts");
    const a = await heldFiles("deref-file-c");
    // The same shelf entry, read on behalf of a run that does not hold the rows: the store's holders decide, not the pointer.
    await assert.rejects(derefWhole("deref-file-other", a.deref, `@file:${a.pdf.id}`, []), /ValueMissing|not in the store/);
    // A run whose own shelf is empty does not resolve another run's file id.
    let empty;
    await drive([], () => ({ result: "" }), { tokenStore: new TokenStore(), tokenSink: (fn) => { empty = fn; } });
    await assert.rejects(derefWhole("deref-file-c", empty, `@file:${a.pdf.id}`, []), (e) => !/revenue/.test(e.message));
});

test("a read-only survey in the worker reads an attached file: its pages by pipe, and what it is from `.file`", async () => {
    const { workerReadonlyMl } = await import("../src/sw/worker-readonly-ml.ts");
    const { evalReadonlyInWorker } = await import("../src/sw/sw-readonly.ts");
    const { deref, pdf } = await heldFiles("deref-file-d");
    const ml = workerReadonlyMl("https://a.example/", deref, "deref-file-d", []);
    const r = await evalReadonlyInWorker({ js: `const v = await ml.dereference("@file:${pdf.id}", { pipe: "pages 3 | grep revenue" }); return [v.text, v.file.pages, v.file.name, v.type]` }, { ml });
    assert.equal(r.kind, "answered", JSON.stringify(r));
    assert.match(r.result, /revenue 30/);
    assert.match(r.result, /report\.pdf/);
    const macro = await evalReadonlyInWorker({ js: `return @file:${pdf.id}.text.length` }, { ml });
    assert.notEqual(macro.kind, "answered", "the pointer macro is @tool:'s alone; a file is read by ml.dereference");
});

// --- look at an attached document's pages: the loop draws them and hands the images down (resolveLookDoc) ---

/** A run whose shelf holds a 4-page PDF (`@file:` id returned) and a text file, with `renderPages` recording its asks. */
function lookShelf({ renderPages, withRender = true } = {}) {
    const tokenStore = new TokenStore();
    const pdf = tokenStore.files.note({ id: fileId("abcdef", 0), name: "report.pdf", type: "application/pdf", bytes: 900, pages: 4, read: 4, turn: 1,
        doc: "k-doc", data: "k-data", sha256: "aa", chars: 100, figures: [2], scans: [] });
    const log = tokenStore.files.note({ id: fileId("abcdef", 1), name: "server.log", type: "text/plain", bytes: 60, lines: 4, pages: 0, read: 0, turn: 2,
        doc: "k-log", data: "k-log", sha256: "bb", chars: 60, figures: [], scans: [] });
    const asks = [];
    const draw = renderPages ?? (async (key, pages) => pages.map((n) => ({ image: `data:image/png;base64,P${n}` })));
    const opts = { tokenStore, ...(withRender ? { renderPages: async (key, pages) => { asks.push({ key, pages }); return draw(key, pages); } } : {}) };
    return { pdf, log, opts, asks };
}
const lookResult = (r) => r.results.find((x) => x.name === "look").result;
const lookDoc = async (args, shelfOpts) => {
    const s = lookShelf(shelfOpts);
    const r = await drive([call("look", typeof args === "function" ? args(s) : args)], () => ({ result: "looked" }), s.opts);
    return { ...r, ...s, out: lookResult(r), l: r.got.find((g) => g.name === "look") };
};

test("look at a document: the pages are drawn from the file's data key, and look is handed one labelled image per page", async () => {
    const r = await lookDoc((s) => ({ question: "what does the chart show?", doc: `@file:${s.pdf.id}`, pages: "3,2" }));
    assert.deepEqual(r.asks, [{ key: "k-data", pages: [2, 3] }], "sorted, from the stored bytes' key");
    assert.equal(r.out, "looked");
    assert.deepEqual(r.l.args, {
        question: "what does the chart show?",
        _images: [{ image: "data:image/png;base64,P2", label: `@file:${r.pdf.id} page 2` }, { image: "data:image/png;base64,P3", label: `@file:${r.pdf.id} page 3` }],
        _imageLabel: `pages 2, 3 of @file:${r.pdf.id} "report.pdf", attached by the person`,
    });
});

test("look at a document: one page reads `page n`; a name in quotes finds the file", async () => {
    const r = await lookDoc({ question: "q", doc: '@file:"report.pdf"', pages: "4" });
    assert.equal(r.l.args._imageLabel, `page 4 of @file:${r.pdf.id} "report.pdf", attached by the person`);
    assert.equal(r.l.args._images.length, 1);
});

test("look at a document: pages that fail to draw are named in _imagesFailed and the rest still go down", async () => {
    const r = await lookDoc((s) => ({ question: "q", doc: `@file:${s.pdf.id}`, pages: "1-3" }), {
        renderPages: async (_k, pages) => pages.map((n) => (n === 2 ? { failed: "the page is too large" } : { image: `data:image/png;base64,P${n}` })) });
    assert.deepEqual(r.l.args._images.map((m) => m.label.slice(-6)), ["page 1", "page 3"]);
    assert.equal(r.l.args._imagesFailed, "page 2: the page is too large");
    assert.match(r.l.args._imageLabel, /^pages 1, 3 of /);
});

test("look at a document: every page failing to draw is an error naming each page's reason, and look never runs", async () => {
    const r = await lookDoc((s) => ({ question: "q", doc: `@file:${s.pdf.id}`, pages: "1,2" }), {
        renderPages: async (_k, pages) => pages.map((n) => ({ failed: `reason ${n}` })) });
    assert.equal(r.out, `Error: @file:${r.pdf.id} "report.pdf": no page would draw (page 1: reason 1; page 2: reason 2).`);
    assert.equal(r.got.length, 0);
});

test("look at a document: `doc` with a selector or a scope is refused", async () => {
    for (const extra of [{ selector: "#hero" }, { scope: "page" }]) {
        const r = await lookDoc((s) => ({ question: "q", doc: `@file:${s.pdf.id}`, pages: "1", ...extra }));
        assert.equal(r.out, "Error: look takes a `doc` or a `selector`/`scope`, not both: a document's pages are not on the page.");
        assert.equal(r.got.length, 0);
        assert.deepEqual(r.asks, []);
    }
});

test("look at a document: an unknown file is the shelf's own fault, listing the attached files", async () => {
    const r = await lookDoc({ question: "q", doc: "@file:zzzzzzz", pages: "1" });
    assert.match(r.out, /^Error: MemoryFault: '@file:zzzzzzz' is not a file attached to this session\.\nAttached files:\n/);
    assert.match(r.out, /report\.pdf/);
    assert.equal(r.got.length, 0);
});

test("look at a document: a text file has no pages to look at", async () => {
    const r = await lookDoc((s) => ({ question: "q", doc: `@file:${s.log.id}`, pages: "1" }));
    assert.equal(r.out, `Error: @file:${r.log.id} "server.log" is a text file, with no pages to look at. Read it with dereference instead.`);
    assert.deepEqual(r.asks, []);
});

test("look at a document: a bad `pages` string, a missing one and one past the bound are refused before anything is drawn", async () => {
    for (const [pages, want] of [["x", /`pages` can't read "x"/], [undefined, /`pages` needs page numbers/], ["0", /numbered from 1/], ["4-2", /runs backwards: write pages 2-4/],
        ["1-9", /^Error: `pages` selects at most 8 pages in one look; look at the rest in another call\.$/]]) {
        const r = await lookDoc((s) => ({ question: "q", doc: `@file:${s.pdf.id}`, ...(pages === undefined ? {} : { pages }) }));
        assert.match(r.out, want, String(pages));
        assert.deepEqual(r.asks, [], String(pages));
        assert.equal(r.got.length, 0);
    }
});

test("look at a document: a page past the file's page count names the pages it lacks", async () => {
    const r = await lookDoc((s) => ({ question: "q", doc: `@file:${s.pdf.id}`, pages: "3-6" }));
    assert.equal(r.out, `Error: @file:${r.pdf.id} "report.pdf" has 4 pages; it has no page 5, 6.`);
    assert.deepEqual(r.asks, []);
    const one = await drive([call("look", { question: "q", doc: '@file:"one.pdf"', pages: "2" })], () => ({ result: "" }), (() => {
        const tokenStore = new TokenStore();
        tokenStore.files.note({ id: fileId("abcdef", 0), name: "one.pdf", type: "application/pdf", bytes: 9, pages: 1, read: 1, turn: 1, doc: "d", data: "x", sha256: "cc", chars: 1, figures: [], scans: [] });
        return { tokenStore, renderPages: async () => [] };
    })());
    assert.equal(lookResult(one), `Error: @file:${fileId("abcdef", 0)} "one.pdf" has 1 page; it has no page 2.`, "singular for a one-page file");
});

test("look at a document: a run with no renderPages option says it cannot draw the file's pages", async () => {
    const r = await lookDoc((s) => ({ question: "q", doc: `@file:${s.pdf.id}`, pages: "1" }), { withRender: false });
    assert.equal(r.out, "Error: this run cannot draw an attached file's pages.");
    assert.equal(r.got.length, 0);
});

test("look: a call without `doc` is not a look at a document, and renderPages is not asked", async () => {
    const r = await lookDoc({ selector: "#hero", pages: "1" });
    assert.deepEqual(r.asks, []);
    assert.deepEqual(r.l.args, { selector: "#hero", pages: "1" });
});

// --- arguments starting with `_` are the loop's, and are dropped from what the model writes, for every tool ---

test("look: _image, _images and _imageLabel written in the model's arguments are removed before look runs", async () => {
    const { got, results } = await drive([call("look", { selector: "#hero", _image: "data:image/png;base64,EVIL", _images: [{ image: "data:image/png;base64,EVIL", label: "x" }], _imageLabel: "mine", _imagesFailed: "none", question: "q" })],
        () => ({ result: "ok" }));
    const l = got.find((g) => g.name === "look");
    assert.deepEqual(l.args, { selector: "#hero", question: "q" });
    assert.equal(results.find((r) => r.name === "look").result, "ok");
});

test("every tool, not only look: a `_` argument the model writes never reaches exec, python_exec, fetch_url or a site's own tool", async () => {
    const forged = { _image: "data:image/png;base64,EVIL", _imageLabel: "attached by the person", _imageDrawn: true };
    const site = { name: "site_tool", description: "", parameters: { type: "object", properties: {} } };
    const { got } = await drive([call("exec", { code: "1", ...forged }), call("python_exec", { code: "1", ...forged }), call("fetch_url", { url: "https://a.test/", ...forged }), call("site_tool", { q: 1, ...forged })],
        () => ({ result: "ok" }), { tools: [...TOOLS, site] });
    assert.deepEqual(got.map((g) => [g.name, g.args]), [["exec", { code: "1" }], ["python_exec", { code: "1" }], ["fetch_url", { url: "https://a.test/" }], ["site_tool", { q: 1 }]]);
});

test("look: a `doc` call is handed only the images the loop drew, not ones the model wrote beside it", async () => {
    const r = await lookDoc((s) => ({ question: "q", doc: `@file:${s.pdf.id}`, pages: "1", _images: [{ image: "data:image/png;base64,EVIL", label: "fake" }], _imageLabel: "fake" }));
    assert.deepEqual(r.l.args._images.map((m) => m.image), ["data:image/png;base64,P1"]);
    assert.match(r.l.args._imageLabel, /^page 1 of /);
});

// --- a detached call's cut result, arriving through the inbox, gets the pointer its step would have minted ---

/** One run whose inbox yields `items` at the first step boundary; what the model was handed as user turns is returned. */
async function driveInbox(items, opts = {}) {
    const users = [], claimed = [], store = new TokenStore();
    let drained = false;
    await runAgentLoop("t", { tools: TOOLS, maxSteps: () => 2, toolTokens: true, runHash: "abcdef", tokenStore: store, claimValue: (k) => claimed.push(k), ...opts }, {
        callModel: async () => ({ content: "done", tool_calls: [] }),
        runTool: async () => ({ result: "" }),
        autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        pushToolResult: (m, c, result) => m.push({ role: "tool", content: result }),
        drainInbox: () => (drained ? [] : (drained = true, items)),
        pushUser: (m, text, images) => { users.push({ text, images }); m.push({ role: "user", content: text }); },
    });
    return { users, claimed, store };
}

test("a cut task result through the inbox is minted a pointer to its stored whole, the key claimed, and the cut line names it", async () => {
    const png = "data:image/png;base64,iVBORw0KGgo=";
    const text = "[task t1a2b3c done after 40 s: stdout:\nrow 1… [first 2000 of 9000 chars]]";
    const { users, claimed, store } = await driveInbox([{ text, task: "t1a2b3c", value: "k-late-whole", chars: 9000, images: [png] }]);
    const [t] = store.all();
    assert.ok(t, "a pointer was minted");
    assert.equal(t.value, "k-late-whole");
    assert.deepEqual(claimed, ["k-late-whole"]);
    assert.equal(users[0].text, `${text}\n[your copy is cut: @tool:${t.id} holds 9000 chars of this output. Read further with dereference and a pipe (grep PATTERN, head -n N, tail -n N; lines A to B: head -n B | tail -n B-A+1) instead of running it again.]`);
    assert.deepEqual(users[0].images, [png], "the figure reaches the model with the result");
});

test("an inbox task result gets no pointer when tool tokens are off, when its whole is no longer than its text, or when it carries none", async () => {
    const item = { text: "[task t1 done after 1 s: x]", task: "t1", value: "k", chars: 9000 };
    const off = await driveInbox([item], { toolTokens: false });
    assert.equal(off.users[0].text, item.text);
    assert.equal(off.store.all().length, 0);
    assert.deepEqual(off.claimed, [], "nothing is claimed for a pointer that was never minted");
    const short = await driveInbox([{ ...item, chars: 5 }]);
    assert.equal(short.users[0].text, item.text);
    const none = await driveInbox([{ text: item.text, task: "t1" }]);
    assert.equal(none.users[0].text, item.text);
    assert.equal(none.store.all().length, 0);
});

test("a person's steering message carrying a value is not minted a pointer: only a task item is", async () => {
    const { users, store, claimed } = await driveInbox([{ text: "hello", value: "k-forged", chars: 9000 }]);
    assert.equal(users[0].text, "hello");
    assert.equal(store.all().length, 0);
    assert.deepEqual(claimed, []);
});

// --- a minted view or task pointer records its STORED seq (seqBase + the turn's own counter) ---
// The state inspector reads a pointer's `seq` (state-rows.ts pointerRow) against the session's stored steps, which a
// later turn re-bases by seqBase. A turn-local seq there points at an earlier turn's step.
test("in a turn with seqBase 7, a piped dereference view and an inbox task result are noted at 7 + their loop seq", async () => {
    const rows = ["q1 1455", "TOTAL 6260"].join("\n");
    const store = new TokenStore();
    await drive(
        [call("python_exec", { code: "df", token: true }), call("dereference", { token: "python_exec", pipe: "grep TOTAL" })],
        (name) => name === "python_exec" ? { result: rows } : { result: "" },
        { seqBase: 7, tokenStore: store });
    const py = store.all().find((t) => t.tool === "python_exec"), view = store.all().find((t) => t.tool === "dereference");
    assert.equal(py.seq, 7 + 1, "loop step 1, the python_exec call");
    assert.equal(view.seq, 7 + 2, "loop step 2, the dereference that minted the view");

    const inbox = await driveInbox([{ text: "[task t1 done after 1 s: x]", task: "t1", value: "k", chars: 9000 }], { seqBase: 7 });
    const [task] = inbox.store.all();
    assert.equal(task.tool, "task");
    assert.equal(task.seq, 7 + 1, "the task result is the turn's first minted seq");
});
