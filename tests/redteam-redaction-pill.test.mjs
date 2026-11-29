// redteam-redaction-pill.test.mjs — RED TEAM: a pill may be drawn ONLY where the worker's scrub recorded a cut
// (SECRET_HANDLES.md, "Where the scrub cut"; the sibling of tests/redaction-pill.test.mjs, which holds the splitter's
// shapes, the pill itself, the page-event unit and the UPGRADE step). What this file probes is where a `[REDACTED:<NAME>]`
// a person never caused can ride into a rendered step and come out as the extension's own statement that a secret was
// stripped:
//
//   1. a FILE NAME — a string the person did not write and an attachment's name can hold. The dereference tool prints it
//      in its header (`@file:<id> "<name>": attached by the person.`), the step carries a REAL cut from the same result,
//      and the name's marker must draw as text beside it.
//   2. a tool that scrubbed INSIDE itself and carried no cuts up (a result with no `redactions`: python_exec's attached
//      result, a shell manifest; slice 2's carried cuts are tests/redteam-redaction-inner-cuts.test.mjs): the marker the
//      tool's own scrub left is not the loop's cut, so the step has none and the text draws as written. A registered
//      value in the same result is the control: the loop's own pass still records it.
//
// Not a page's route here: a page's `redactions`/`display.cuts` are measured where they are removed
// (tests/redteam-redaction-page-cuts.test.mjs, event-admission.ts and shell.ts `feedDebug`). A hub relay publishes what
// the sessions index streams, so the page-event rows are also what keeps a page's cuts off a hub: a remote runtime's own
// cuts are as trustworthy as the rest of its step text (the view's `splitCuts` gate holds for a relayed frame like any
// other). tests/secret-scrub-crossings.test.mjs holds the step's DONE carrying its cuts at all.
import { test } from "node:test";
import assert from "node:assert/strict";

const T = { timeout: 20000 };
const VALUE = "sekret-RDCT-4b1d";
const NAME = "PLUG_PASSWORD";
const MARK = `[REDACTED:${NAME}]`;

// The worker's chrome, as much as sw-secret-registry.ts and sw-scrub.ts read at import.
globalThis.chrome ??= {
    storage: { sync: { get: async (d) => d }, local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
    runtime: { getURL: (p) => `chrome-extension://test/${p}`, sendMessage: async () => {}, onMessage: { addListener() {} } },
};

const { _setRegistryForTest } = await import("../src/sw/sw-secret-registry.ts");
const { forModel, redactedNote } = await import("../src/sw/sw-scrub.ts");
const { splitCuts } = await import("../src/sidebar/transcript/turn-scan.ts");
const { runAgentLoop } = await import("../src/agent/agent-loop.ts");
const { TokenStore } = await import("../src/pointers/token-pipe.ts");
const { fileId } = await import("../src/pointers/file-pointer.ts");

_setRegistryForTest([{ name: NAME, value: VALUE }]);

/** The worker's hook as sw-run-host.ts installs it: the scrubbed text with its count line, and where it cut beside it. */
const hook = async (_name, result) => {
    const m = await forModel(result);
    return { text: m.text + redactedNote(m.counts), redactions: m.cuts };
};

/** The step's DONE for one tool call whose tool returns `out`; `deref` reads the file `attached` instead. */
async function stepOf({ name = "python_exec", out = "", attached } = {}) {
    const emits = [];
    let turn = 0;
    const tokenStore = new TokenStore();
    if (attached) name = "dereference";
    const opts = { tools: [{ name, description: "", parameters: { type: "object", properties: {} } }], maxSteps: () => 3, toolTokens: true, runHash: "abcdef" };
    if (attached) {
        tokenStore.files.note({ id: fileId("redteam-pill", 1), name: attached.name, type: "text/plain", bytes: attached.text.length,
            lines: attached.text.split("\n").length, pages: 0, read: 0, turn: 2, doc: "k-text", data: "k-text", sha256: "bb",
            chars: attached.text.length, figures: [], scans: [] });
        opts.tokenStore = tokenStore;
        opts.readText = async (key) => { if (key !== "k-text") throw new Error("ValueMissing: evicted"); return attached.text; };
    }
    await runAgentLoop("go", opts, {
        callModel: async () => (turn++ === 0 ? { content: "", tool_calls: [{ id: "c1", name, arguments: name === "dereference" ? { token: `@file:${fileId("redteam-pill", 1)}` } : {} }] } : { content: "done", tool_calls: [] }),
        approve: async () => true, autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        runTool: async () => ({ result: out }),
        pushToolResult: (m, call, content) => m.push({ role: "tool", tool_call_id: call.id, content }),
        emit: (ev) => emits.push(ev),
        forModel: hook,
        scrubText: (t) => t,
    });
    return emits.find((e) => e.result != null && (e.tool === name || e.tool === "dereference"));
}

/** The parts the view would draw: the mark names in order, and the runs of text around them. */
const drawn = (text, cuts) => splitCuts(text, cuts);
const marks = (parts) => parts.filter((p) => "mark" in p).map((p) => p.mark);

// --- 1: a file's name is not a cut ---

test("RED TEAM (file name): a file whose STORED name holds [REDACTED:<NAME>] draws that name as text while the step's real cut draws a pill", T, async () => {
    const step = await stepOf({ attached: { name: `${MARK} notes.txt`, text: `boot ok\n${VALUE} in the body\nretry\n` } });
    const at = step.result.indexOf(`${MARK} in the body`);
    assert.ok(at > 0, `control: the body's value was cut and its marker sits in the result: ${JSON.stringify(step.result)}`);
    assert.deepEqual(step.redactions, [[at, NAME]], "the only cut is the body's value; the header's marker is not one");
    const parts = drawn(step.result, step.redactions);
    assert.deepEqual(marks(parts), [NAME], "one pill, at the body");
    const header = parts.filter((p) => "text" in p).map((p) => p.text).join("");
    assert.ok(header.includes(`"${MARK} notes.txt"`), `the name draws as written: ${JSON.stringify(header.slice(0, 80))}`);
    assert.ok(header.includes(`@file:`), "the header is the dereference tool's, so this is the carrier the attach path prints");
});

test("control: the same file with a plain name draws its header as itself, and the body's cut the same one pill", T, async () => {
    const step = await stepOf({ attached: { name: "server.log", text: `boot ok\n${VALUE} in the body\nretry\n` } });
    const parts = drawn(step.result, step.redactions);
    assert.deepEqual(marks(parts), [NAME]);
    assert.ok(parts.some((p) => "text" in p && p.text.includes(`"server.log"`)));
});

// --- 2: a tool's own scrub, with no cuts carried up, is not the loop's cut ---

test("RED TEAM (slice 1): a python_exec result the tool already masked carries NO cut at the loop, so its marker draws as text", T, async () => {
    const step = await stepOf({ name: "python_exec", out: `cell printed ${MARK}\n` });
    assert.equal(step.redactions, undefined, "slice 1: the tool's own scrub records nothing at the loop's crossing");
    assert.deepEqual(marks(drawn(step.result, step.redactions)), []);
    assert.ok(step.result.includes(MARK), "the marker is in the text, as the model reads it");
});

test("RED TEAM (slice 1): a shell manifest's result is the same — a marker it printed itself is text, and a registered value beside it is still cut", T, async () => {
    const forged = await stepOf({ name: "sh", out: `$ env | grep KEY\nKEY=${MARK}\n` });
    assert.equal(forged.redactions, undefined, "no cut for text the tool's scrub produced");
    const real = await stepOf({ name: "sh", out: `$ echo $KEY\n${VALUE}\n` });
    assert.equal(real.redactions?.length, 1, "control: the loop's own pass still records the value it replaced");
    assert.deepEqual(marks(drawn(real.result, real.redactions)), [NAME]);
    assert.ok(real.result.includes(MARK));
});
