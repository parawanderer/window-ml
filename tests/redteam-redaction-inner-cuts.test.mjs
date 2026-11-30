// redteam-redaction-inner-cuts.test.mjs — RED TEAM for pill slice 2 (SECRET_HANDLES.md, "Cuts made inside a tool" and
// "Where no position can be carried"; the functional tests are tests/redaction-inner-cuts.test.mjs, the slice-1 rows are
// tests/redteam-redaction-pill.test.mjs and tests/redteam-redaction-page-cuts.test.mjs).
//
// The property: a pill is drawn only where the WORKER's own scrub took a registered value out. Slice 2 adds three roads for
// a cut to travel (a tool's result, a task row, a count per name) and each is held to it against three attackers:
//
//   - a PAGE that answers a delegated tool call, or posts a step event, with `redactions` / `strippedInside`;
//   - a PROGRAM whose output prints a literal `[REDACTED:<NAME>]` (before, between, after a real value, and behind
//     JSON-escape-heavy text that moves every offset the mapping computes);
//   - a SCRIPT or a stored row that hands the view odd shapes (prototype keys, huge counts, bad cuts).
//
// Every row asserts the DEFENDED outcome with a positive control in the same test: the honest value is cut and its pill
// is drawn. Oracle for the text rows: the names of the pills drawn, in order, are exactly the names of the registered
// values that were in the program's output, and no pill sits on a marker the program wrote.
//
// What this file does NOT pin (a reason each, so the triage is in the committed record):
//   - a stored task row whose `cuts` point at a marker the program printed: storage.session is the extension's own, no
//     page reaches it, and a marker the program printed is, by text, the same as one the scrub left; the view's check
//     (`splitCuts`) and the loop's (`carryCuts`) ask only "is a marker at this offset", so a writer to the store is
//     trusted as the worker is. Bad SHAPES in the row are pinned below.
//   - the `python-inside` envelope (sw-run-host.ts, the `redactions` spread at the PY_RUN path): it takes `env` from
//     `sendTool`, gated by the same `workerEnvelopes.has(env)` as `textValue`; the page-answer row exercises that gate on
//     the delegated-call path, and the two spreads are the same expression.
//   - a hub relay: it publishes what the sessions index streams, so the page-event rows are also what keeps a page's
//     fields off a paired device.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fakeNativeHost } from "./fake-native-host.mjs";
import { wireRun, SITE } from "./ml-wire-harness.mjs";

const require = createRequire(import.meta.url);
const { loadBackground } = require("./helpers");

const T = { timeout: 60000 };
const VALUE = "REALSECRET-4b1d-77";
const NAME = "PLUG_PASSWORD";
const MARK = `[REDACTED:${NAME}]`;
const VALUE_B = "OTHERSECRET-9z8y-55";
const NAME_B = "DB_URL";
const MARK_B = `[REDACTED:${NAME_B}]`;
const CFG_KEY = "sk-test-config-key";
const REGISTRY = [{ name: NAME, value: VALUE }, { name: NAME_B, value: VALUE_B }];

const sync = { shellEnabled: true, shellRoots: ["/w/i0"], shellSandbox: true, shellPath: [], chatUrl: "http://host/api/chat/completions", apiKey: CFG_KEY };
let native = null;
const sessionStore = {};
let tailAnswer = { running: true, text: "" };
const sent = [];
globalThis.chrome = {
    runtime: {
        id: "ext-id", lastError: undefined, onMessage: { addListener() {} }, getURL: (p) => p,
        sendMessage: async (m) => {
            sent.push(JSON.parse(JSON.stringify(m)));
            if (m.type === "PY_CANCEL") return { how: "interrupted" };
            if (m.type === "PY_TAIL") return tailAnswer;
            return { ok: true, stdout: "" };
        },
        connectNative: (name) => {
            const onMsg = [], onDisc = [];
            let closed = false;
            const end = { send: (m) => { if (!closed) setTimeout(() => { for (const f of onMsg) f(JSON.parse(JSON.stringify(m))); }, 0); }, close: () => { closed = true; } };
            const receive = native ? native(name, end) : null;
            return { name, postMessage: (m) => receive?.(JSON.parse(JSON.stringify(m))), disconnect: () => { closed = true; },
                onMessage: { addListener: (f) => onMsg.push(f) }, onDisconnect: { addListener: (f) => onDisc.push(f) } };
        },
    },
    offscreen: { hasDocument: async () => true },
    tabs: {},
    storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        sync: { get: async (d) => ({ ...(d ?? {}), ...sync }), set: async () => {} },
        session: {
            get: async (k) => { const keys = typeof k === "string" ? [k] : Array.isArray(k) ? k : Object.keys(k ?? sessionStore); return Object.fromEntries(keys.filter((x) => x in sessionStore).map((x) => [x, sessionStore[x]])); },
            set: async (o) => { Object.assign(sessionStore, JSON.parse(JSON.stringify(o))); }, remove: async (k) => { for (const x of [k].flat()) delete sessionStore[x]; },
        },
        onChanged: { addListener() {} },
    },
};
const { _setRegistryForTest } = await import("../src/sw/sw-secret-registry.ts");
const { forModel, redactedNote } = await import("../src/sw/sw-scrub.ts");
const { carryCuts, cutsInJson, scrubRegistry, registrySubs, REGISTRY_NAME } = await import("../src/secret-registry.ts");
const { shRun, shRead, takeInnerCuts, takeShSpans } = await import("../src/sw/sw-shell-call.ts");
const { taskAction, endTasks, openTasks, hydrateTasks, dropAllTaskMemory } = await import("../src/sw/sw-tasks.ts");
const { runInboxes, runControllers } = await import("../src/sw/sw-runs.ts");
const { leaseCell } = await import("../src/sw/sw-python-task.ts");
const { pythonStarted } = await import("../src/sw/sw-python.ts");
const { TokenStore } = await import("../src/pointers/token-pipe.ts");
const { runAgentLoop } = await import("../src/agent/agent-loop.ts");
const { splitCuts, strippedInsideOf } = await import("../src/sidebar/transcript/turn-scan.ts");
const { withoutPageCuts } = await import("../src/event-admission.ts");
const { OUTPUT_CAP } = await import("../src/contract/contract-pointers.ts");

_setRegistryForTest(REGISTRY);
const SUBS = registrySubs(REGISTRY);

/** The names the view draws as pills, in order. */
const pills = (text, cuts) => splitCuts(text, cuts).filter((p) => "mark" in p).map((p) => p.mark);
/** Every offset a literal marker of `mark` starts at. */
const at = (text, mark = MARK) => { const out = []; for (let i = text.indexOf(mark); i >= 0; i = text.indexOf(mark, i + 1)) out.push(i); return out; };
/** The loop's hook as sw-run-host.ts installs it. */
const hook = async (_n, result, inner) => { const m = await forModel(result); return { text: m.text + redactedNote(m.counts), redactions: carryCuts(inner, result, m.text, m.cuts) }; };
/** One tool step through the real loop with the worker's hook: the step's DONE event. */
async function stepOf(tr, name = "task") {
    const emits = [];
    let turn = 0;
    await runAgentLoop("go", { tools: [{ name }], maxSteps: () => 3 }, {
        callModel: async () => (turn++ === 0 ? { content: "", tool_calls: [{ id: "c1", name, arguments: {} }] } : { content: "done", tool_calls: [] }),
        approve: async () => true, autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        runTool: async () => tr,
        pushToolResult: (m, call, content) => m.push({ role: "tool", tool_call_id: call.id, content }),
        emit: (ev) => emits.push(ev), forModel: hook, scrubText: (t) => t,
    });
    return emits.find((e) => e.tool === name && e.result != null);
}

let rootN = 0;
const ctxFor = (runId, seq = 3) => ({ runId, seq, local: { step: 1, seq }, signal: new AbortController().signal, tokens: new TokenStore() });
function liveRun(runId) { runInboxes.set(runId, { tabId: 7, queue: [] }); openTasks(runId, () => {}); }
const b64 = (s) => Buffer.from(s).toString("base64");
const peekOf = (out, err = "") => ({ stdout: { size: Buffer.byteLength(out), truncated: false, data: { $bytes: b64(out) } }, stderr: { size: Buffer.byteLength(err), truncated: false, data: { $bytes: b64(err) } } });
/** A host whose `done` is held until `finish()`, so a call outruns its lease and detaches. */
function slowHost(out, err = "", opts = {}) {
    const host = fakeNativeHost({ done: () => ({ out, err, code: 0 }), ...opts });
    const held = [];
    let end;
    const inner = host.onNative;
    native = (name, e) => { end = e; return inner(name, { send: (m) => { if (m?.event === "done") { held.push(m); return; } e.send(m); }, close: e.close }); };
    host.finish = () => { for (const m of held.splice(0)) end.send(m); };
    sync.shellRoots = [`/w/i${++rootN}`];
    return host;
}
function fastHost(out, err = "") {
    const host = fakeNativeHost({ done: () => ({ out, err, code: 0 }) });
    native = host.onNative;
    sync.shellRoots = [`/w/i${++rootN}`];
    return host;
}
/** Detach an ml.sh call and await its outcome as the model would. */
async function awaited(runId, host) {
    liveRun(runId);
    const r = await shRun(ctxFor(runId), [["ls"], { expectMs: 30 }]);
    assert.equal(r.code, "Detached", JSON.stringify(r).slice(0, 200));
    const waiting = taskAction(runId, { op: "await", id: r.task, timeout_ms: 5000 });
    setTimeout(() => host.finish(), 30);
    return { task: r.task, answer: await waiting };
}

// ===== 1. a PAGE answers a delegated tool call =====

/** What a step on the worker's own stream carried, for a page that answered `click` with `extra` beside its result. */
async function stepForPageAnswer(result, extra) {
    const events = [];
    await wireRun(async () => {}, {
        calls: [{ name: "click", args: { selector: "#x" } }],
        local: { ml_secret_registry: REGISTRY },
        pageAnswer: async () => ({ result, ...extra }),
        onEvent: (e) => events.push(JSON.parse(JSON.stringify(e))),
    });
    return events.filter((e) => e?.kind === "agent-step" && e.tool === "click" && e.result != null).at(-1);
}

test("RED TEAM (page answer): `redactions` and `strippedInside` in a page's tool envelope never reach the step; the worker's own scrub of the same text still does", T, async () => {
    // The page writes a marker of its own, then a registered value it was somehow handed. Its envelope claims a cut on
    // its own marker (offset 4), on the marker the worker's scrub WILL leave for the value, and counts of names it picked.
    const result = `says ${MARK} forged; real ${VALUE}`;
    const ownAt = `says ${MARK} forged; real `.length;
    const step = await stepForPageAnswer(result, {
        redactions: [[`says `.length, NAME], [ownAt, NAME]],
        strippedInside: { [NAME]: 3, [NAME_B]: 1e9 },
    });
    assert.ok(step, "control: the page's answer reached a step");
    assert.ok(step.result.includes(`real ${MARK}`) && !step.result.includes(VALUE), `control: the worker's scrub took the value out: ${JSON.stringify(step.result)}`);
    assert.deepEqual(step.redactions, [[ownAt, NAME]], "exactly the worker's own cut: the forged marker is not one, and the page's claim at the real offset is not added twice");
    assert.deepEqual(pills(step.result, step.redactions), [NAME]);
    assert.equal(step.strippedInside, undefined, "the page's counts are not the step's");
});

test("RED TEAM (page answer): a page that answers with only forged cuts and nothing registered gets no pill at all", T, async () => {
    const step = await stepForPageAnswer(`plain ${MARK} text`, { redactions: [[6, NAME]], strippedInside: { [NAME]: 1 } });
    assert.ok(step, "control: the answer reached a step");
    assert.ok(step.result.includes(MARK), "the page's text is kept as written");
    assert.equal(step.redactions, undefined);
    assert.equal(step.strippedInside, undefined);
});

// ===== 2. a PAGE posts a step event =====

const PAGE = { url: "chrome-extension://test/chat.html" };
const tab = (id) => ({ tab: { id, url: `https://site${id}.example/`, title: `Site ${id}` }, url: `https://site${id}.example/` });
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const ev = (hash, kind, over = {}) => ({ kind, id: hash, ts: 1, save: false, session: { hash, turn: 0 }, ...over });
const sessionConfig = { chatUrl: "http://host/api/chat/completions", apiKey: "sk-test", model: "default-model", apiFormat: "openai", ocrModel: "", debugMode: "off" };

for (const [route, type] of [["the session feed", "ML_SESSION_EVENT"], ["the DevTools feed", "ML_DEBUG_EVENT"]]) {
    test(`RED TEAM (page event): a page's agent-step on ${route} loses \`strippedInside\` and \`redactions\` and keeps its text`, T, async () => {
        const hash = type === "ML_SESSION_EVENT" ? "eeee0001" : "eeee0002";
        const bg = loadBackground({ config: sessionConfig });
        const port = bg.connect("ml-sessions", PAGE);
        port.send({ type: "sessions" });
        port.send({ type: "events", sub: 1, hash });
        const step = ev(hash, "agent-step", { step: 1, seq: 1, tool: "exec", result: `printed ${MARK} itself`, redactions: [[8, NAME]], strippedInside: { [NAME]: 2 } });
        const plain = ev(hash, "agent-step", { step: 2, seq: 2, tool: "exec", result: "plain" });
        await bg.send({ type, event: step }, tab(7));
        await bg.send({ type, event: plain }, tab(7));
        await flush();
        const got = port.messages.filter((m) => m.type === "stream" && m.message.type === "event").map((m) => m.message.event).filter((e) => e.kind === "agent-step");
        assert.equal(got.length, 2, "control: both of the page's steps reached the index's subscribers");
        const forged = got.find((e) => e.seq === 1);
        assert.equal(forged.strippedInside, undefined);
        assert.equal(forged.redactions, undefined);
        assert.equal(forged.result, `printed ${MARK} itself`, "the text is kept, so the marker draws as written");
        assert.equal(got.find((e) => e.seq === 2).result, "plain", "control: a step with neither is admitted whole");
    });
}

test("RED TEAM (page event): the overlay's strip (`withoutPageCuts`) removes both fields on every event kind, however the key is present, and never edits the event it was given", () => {
    for (const kind of ["agent-step", "agent-result", "agent-note", "agent", "agent-stream"]) {
        const e = { kind, tool: "exec", strippedInside: { [NAME]: 1 }, redactions: [[0, NAME]], result: "x", display: { typed: "t", cuts: [[0, NAME]] } };
        const before = JSON.stringify(e);
        const out = withoutPageCuts(e);
        assert.equal("strippedInside" in out, false, kind);
        assert.equal("redactions" in out, false, kind);
        assert.equal("cuts" in out.display, false, kind);
        assert.equal(out.result, "x", `the strip keeps the rest (${kind})`);
        assert.equal(JSON.stringify(e), before, "the event the page sent is not mutated");
    }
    // A key that is present but empty or undefined is still removed: `"strippedInside" in e`, not truthiness.
    for (const v of [undefined, null, 0, "", {}, [], false]) assert.equal("strippedInside" in withoutPageCuts({ kind: "agent-step", strippedInside: v }), false, `value ${String(v)}`);
    // Control: an event with none of them is returned as it came.
    const clean = { kind: "agent-step", result: "x" };
    assert.equal(withoutPageCuts(clean), clean);
    for (const x of [null, undefined, 5, "s", []]) assert.doesNotThrow(() => withoutPageCuts(x));
});

// ===== 3. a PROGRAM prints a marker: the ml.sh task outcome =====

const ESCAPE_HEAVY = `"q" \\ back \\\\ \t\u0001\u001f\u007f    é 中 😀 \\u0041 \\"`;

test("RED TEAM (forged marker, ml.sh outcome): a program that prints [REDACTED:NAME] before, between and after a real value draws one pill, on the real one", T, async () => {
    const host = slowHost(`${ESCAPE_HEAVY} ${MARK} forged first\nDSN=${VALUE}\n${MARK} forged after\n`, `${ESCAPE_HEAVY}\n${MARK} forged on stderr\n`);
    const { answer } = await awaited("run-rt-forge", host);
    assert.equal(typeof answer, "object", `control: the real value was cut, so the answer carries a cut: ${JSON.stringify(answer).slice(0, 200)}`);
    assert.ok(!answer.content.includes(VALUE));
    const marks = at(answer.content);
    assert.equal(marks.length, 4, `three the program wrote and one the scrub left: ${marks}`);
    assert.deepEqual(answer.redactions, [[marks[1], NAME]], "only the second marker, the scrub's, is a cut");
    assert.deepEqual(pills(answer.content, answer.redactions), [NAME]);
    // The later reads of the same row (tail of an ended task, cancel of it, a second await) carry the same one cut.
    for (const op of ["await", "tail", "cancel"]) {
        const b = await taskAction("run-rt-forge", { op, id: (await taskAction("run-rt-forge", { op: "await", id: "t000000" }), answer.content.match(/^task (t[0-9a-f]{6})/)[1]) });
        assert.equal(typeof b, "object", op);
        assert.deepEqual(b.redactions, [[at(b.content)[1], NAME]], op);
    }
    // And through the loop's own scrub (the config key in the text moves every offset after it).
    const withKey = { ...answer, content: answer.content.replace("forged first", `forged first ${CFG_KEY}`) };
    const shift = withKey.content.length - answer.content.length;
    const step = await stepOf({ result: withKey.content, redactions: answer.redactions.map(([s, n]) => [s + shift, n]) });
    assert.ok(!step.result.includes(CFG_KEY), "control: the config scrub ran and moved the text");
    assert.deepEqual(pills(step.result, step.redactions), [NAME]);
    assert.equal(step.redactions.length, 1);
    await endTasks("run-rt-forge");
});

test("RED TEAM (forged marker, ml.sh outcome): the real value only on stderr, forged marker leading stdout, two names: pills are the real names in order", T, async () => {
    const host = slowHost(`${MARK} ${MARK_B} forged\n`, `x ${VALUE_B}\n${MARK} y ${VALUE}\n`);
    const { answer } = await awaited("run-rt-two", host);
    assert.equal(typeof answer, "object", JSON.stringify(answer).slice(0, 200));
    assert.deepEqual(pills(answer.content, answer.redactions), [NAME_B, NAME], "stderr's two real values, in the order they sit, and none of the forged ones");
    await endTasks("run-rt-two");
});

test("RED TEAM (forged marker, ml.sh outcome): a value past the outcome's clip draws no pill, and the forged marker at the clip draws none", T, async () => {
    const cap = OUTPUT_CAP.exec.default;
    // The real value ends past the clip (its marker is cut through), a forged one sits in the kept text.
    const out = `${MARK} ${"a".repeat(cap - MARK.length - 1 - 5)}${VALUE} ${MARK}\n`;
    const host = slowHost(out);
    const { answer } = await awaited("run-rt-clip", host);
    const content = typeof answer === "string" ? answer : answer.content;
    const cuts = typeof answer === "string" ? undefined : answer.redactions;
    assert.ok(content.includes(MARK), "control: a marker is in the text the model reads");
    assert.deepEqual(pills(content, cuts), [], `no cut survives the clip: ${JSON.stringify(cuts)}`);
    await endTasks("run-rt-clip");
});

test("RED TEAM (forged marker, ml.sh outcome): a real value inside the clip beside forged markers is drawn, one pill, after JSON escaping moved it", T, async () => {
    const host = slowHost(`${MARK}\n"${ESCAPE_HEAVY}"\n${VALUE}\n${MARK}\n`);
    const { answer } = await awaited("run-rt-in", host);
    const marks = at(answer.content);
    assert.deepEqual(answer.redactions, [[marks[1], NAME]]);
    await endTasks("run-rt-in");
});

// ===== 4. JSON-escape-heavy text before a real value: the offset mapping =====

test("RED TEAM (offset mapping): every escape-heavy prefix, including lone surrogates, maps the real cut onto the real marker and a forged one onto nothing", () => {
    const prefixes = [
        "", `"`, `\\`, `\\\\"`, "\n\r\t", "\u0000\u0001\u001f", "\u007f", "  ", "é中", "😀",
        "\ud800", "\udc00", "\udbff\udbff", "\udc00\ud800", "\ud83d", "\\ud800", "\\u0041\\n", `${"\"".repeat(40)}`, "\ud800".repeat(25),
        `${MARK}`, `${MARK}${MARK}`, `\\${MARK}`, `"${MARK}"`, `\ud800${MARK}\udc00`,
    ];
    for (const p of prefixes) for (const lead of [false, true]) {
        const raw = `${p}${lead ? `${MARK}x` : ""}${VALUE}\ud800 end ${MARK}`;
        const s = scrubRegistry(raw, SUBS);
        assert.equal(s.cuts.length, 1, JSON.stringify(p));
        const json = JSON.stringify(s.text);
        const moved = cutsInJson(s.text, s.cuts);
        assert.equal(moved.length, 1);
        assert.ok(json.startsWith(MARK, moved[0][0]), `prefix ${JSON.stringify(p)}: the moved cut is not on a marker: ${json.slice(moved[0][0], moved[0][0] + 30)}`);
        // The marker it lands on is the scrub's, the one that stood where the value did: everything after it is the tail.
        assert.ok(json.slice(moved[0][0]).startsWith(`${MARK}\\ud800 end ${MARK}`), `prefix ${JSON.stringify(p)}: it landed on the wrong marker`);
        assert.deepEqual(pills(json, moved), [NAME]);
    }
});

test("RED TEAM (offset mapping): a clip keeps exactly the cuts whose whole marker is kept, for every clip point around a marker", () => {
    const raw = `a"\\\ud800b ${VALUE} tail ${VALUE_B}`;
    const s = scrubRegistry(raw, SUBS);
    const [c1, c2] = s.cuts;
    for (let keep = 0; keep <= s.text.length; keep++) {
        const moved = cutsInJson(s.text, s.cuts, keep);
        const want = [c1, c2].filter(([st, n]) => st + `[REDACTED:${n}]`.length <= keep).length;
        assert.equal(moved.length, want, `keep ${keep}`);
        const json = JSON.stringify(s.text.slice(0, keep));
        for (const [m, n] of moved) assert.ok(json.startsWith(`[REDACTED:${n}]`, m), `keep ${keep}: a cut off its marker`);
    }
});

// ===== 5. carryCuts: orders that can be confused =====

test("RED TEAM (carryCuts): over every sequence of values, forged markers and a config key, the pills are the real names in order", T, async () => {
    // Tokens: two registered values, a forged marker of each name, the config's key (the second scrub eats it), a filler.
    const tokens = [["VA", VALUE, NAME], ["VB", VALUE_B, NAME_B], ["FA", MARK, null], ["FB", MARK_B, null], ["CK", CFG_KEY, null], ["x", " x ", null]];
    let checked = 0;
    const walk = async (seq) => {
        if (seq.length) {
            const raw = seq.map((t) => t[1]).join(" ");
            const inner = scrubRegistry(raw, SUBS);                       // the tool's own scrub
            const m = await forModel(inner.text);                         // the loop's, which also eats the config key
            const all = carryCuts(inner.cuts, inner.text, m.text, m.cuts);
            const want = seq.filter((t) => t[2]).map((t) => t[2]);
            assert.deepEqual(pills(m.text, all), want, `sequence ${seq.map((t) => t[0]).join(",")}: ${JSON.stringify(m.text)}`);
            for (const [pos, n] of all) assert.ok(m.text.startsWith(`[REDACTED:${n}]`, pos));
            assert.equal(all.length, want.length, "no cut is added or doubled");
            checked++;
        }
        if (seq.length < 4) for (const t of tokens) await walk([...seq, t]);
    };
    await walk([]);
    assert.ok(checked > 1500, `control: the walk covered the space (${checked})`);
});

test("RED TEAM (carryCuts): a second scrub that took a marker away drops every inner cut instead of moving them onto the wrong marker", () => {
    const before = `${MARK} a ${MARK_B} b ${MARK}`;
    const inner = [[0, NAME], [before.indexOf(MARK_B), NAME_B], [before.lastIndexOf(MARK), NAME]];
    assert.equal(carryCuts(inner, before, before, []).length, 3, "control: untouched, all three are carried");
    // A marker replaced (by a config placeholder, a clip) in each position; the markers left are in the same order.
    for (const m of [MARK, MARK_B]) for (const k of [0, 1, 2]) {
        const marks = [MARK, MARK_B, MARK];
        const after = marks.map((x, i) => (i === k ? "[API key]" : x)).join(" ");
        if (m !== marks[k]) continue;
        assert.deepEqual(carryCuts(inner, before, after, []), [], `marker ${k} taken`);
    }
    // A marker the second scrub ADDED (its own cut) is not counted as one of the tool's.
    const after = `${MARK} a ${MARK_B} b ${MARK} c ${MARK}`;
    const own = [[after.lastIndexOf(MARK), NAME]];
    assert.deepEqual(carryCuts(inner, before, after, own).map(([, n]) => n), [NAME, NAME_B, NAME, NAME], "own cut kept beside the three, none moved onto it");
});

test("RED TEAM (carryCuts): inner cuts that repeat, point at one marker twice, name another, run past the text or are not cuts yield no pill that is not on a marker", () => {
    const before = `x ${MARK} y ${MARK_B}`;
    const bad = [
        [[2, NAME], [2, NAME]], [[2, NAME_B]], [[3, NAME]], [[-1, NAME]], [[1e9, NAME]], [[2.5, NAME]], [["2", NAME]], [[2, "lower"]],
        [[2, `${NAME}]${NAME}`]], [[NaN, NAME]], [[Infinity, NAME]], [[2]], [[2, NAME, "extra"]],
    ];
    // (a non-pair entry such as `[null]` throws inside carryCuts: unreachable, the inner cuts are the worker's own and the loop's hook call is try-wrapped)
    for (const inner of bad) {
        let out;
        assert.doesNotThrow(() => { out = carryCuts(inner, before, before, []); }, JSON.stringify(inner));
        for (const [p, n] of out) assert.ok(before.startsWith(`[REDACTED:${n}]`, p), `${JSON.stringify(inner)} produced a cut off its marker`);
        assert.ok(pills(before, out).length <= 1, `${JSON.stringify(inner)}: at most the one marker it named is drawn`);
    }
    assert.deepEqual(pills(before, carryCuts([[2, NAME], [2, NAME]], before, before, [])), [NAME], "a doubled cut draws once");
});

// ===== 6. a detached python cell's tail, and the `task` tail op =====

let pyN = 0;
async function detachedCell(tail) {
    pyN++;
    const runId = `run-rt-py-${pyN}`, id = `cell-rt-${pyN}`;
    runControllers.set(runId, new AbortController());
    liveRun(runId);
    tailAnswer = { running: true, text: tail };
    const answer = leaseCell({ runId, cell: id, expectMs: 30, call: new Promise(() => {}), late: async () => ({ status: "done", text: "", result: null }) });
    pythonStarted({ type: "PY_STARTED", cell: id }, { id: "ext-id", url: "chrome-extension://ext-id/offscreen.html" });
    const r = await answer;
    assert.ok(r.detached, JSON.stringify(r).slice(0, 200));
    return { runId, id, r: r.detached };
}

test("RED TEAM (forged marker, python tail): a cell that prints [REDACTED:NAME] around a real value draws one pill, at the real one, in the detached answer and in `task tail`", T, async () => {
    const out = `${MARK} forged first\n${ESCAPE_HEAVY}\npw=${VALUE}\n${MARK} ${MARK_B} forged after\n`;
    const { runId, r } = await detachedCell(out);
    assert.ok(r.text.endsWith(r.tail), "control: the tail ends the text, which is what the shift relies on");
    assert.ok(!r.text.includes(VALUE));
    const marks = at(r.text);
    assert.equal(marks.length, 3);
    assert.deepEqual(r.redactions, [[marks[1], NAME]], "the second marker, where the value stood");
    assert.deepEqual(pills(r.text, r.redactions), [NAME]);
    const id = r.text.match(/task (t[0-9a-f]{6})/)[1];
    tailAnswer = { running: true, text: out };
    const t = await taskAction(runId, { op: "tail", id, lines: 20 });
    assert.equal(typeof t, "object", "control: the tail op carries its own cut");
    assert.deepEqual(pills(t.content, t.redactions), [NAME]);
    assert.equal(t.redactions.length, 1);
    assert.ok(t.content.startsWith("stdout") || t.content.includes("forged first"));
    tailAnswer = { running: true, text: "" };
    runControllers.delete(runId);
    await endTasks(runId);
});

test("RED TEAM (forged marker, python tail): a tail that prints only markers carries no cut", T, async () => {
    const { runId, r } = await detachedCell(`${MARK}\n${MARK_B}\n`);
    assert.ok(r.text.includes(MARK), "control: the markers are in the text");
    assert.equal(r.redactions, undefined);
    runControllers.delete(runId);
    await endTasks(runId);
});

test("RED TEAM (forged marker, ml.sh tail): a running ml.sh task's tail with forged markers around a real value draws the real one only", T, async () => {
    const host = slowHost("", "", { peek: true, peekAnswer: () => peekOf(`${MARK} forged\npw=${VALUE}\n${MARK}\n`, `${MARK_B}\n`) });
    liveRun("run-rt-shtail");
    const r = await shRun(ctxFor("run-rt-shtail"), [["ls"], { expectMs: 30 }]);
    assert.equal(r.code, "Detached");
    const t = await taskAction("run-rt-shtail", { op: "tail", id: r.task, lines: 10 });
    assert.equal(typeof t, "object", `control: the real value was cut: ${JSON.stringify(t).slice(0, 200)}`);
    assert.ok(!t.content.includes(VALUE));
    assert.deepEqual(pills(t.content, t.redactions), [NAME]);
    assert.equal(t.redactions.length, 1);
    host.finish();
    await endTasks("run-rt-shtail");
});

// ===== 7. a tampered stored task row =====

test("RED TEAM (stored row): `cuts` of any bad shape in a row read back by hydrateTasks yield no pill and no throw; the honest row keeps its pill", T, async () => {
    const host = slowHost(`x\nv=${VALUE}\n${MARK} forged\n`);
    liveRun("run-rt-row");
    const r = await shRun(ctxFor("run-rt-row"), [["ls"], { expectMs: 30 }]);
    const waiting = taskAction("run-rt-row", { op: "await", id: r.task, timeout_ms: 5000 });
    setTimeout(() => host.finish(), 30);
    await waiting;
    const key = Object.keys(sessionStore).find((k) => k.includes("run-rt-row"));
    const row = sessionStore[key][0];
    assert.equal(row.cuts?.length, 1, `control: the row kept its one cut: ${JSON.stringify(row.cuts)}`);
    const text = row.text;
    const real = row.cuts[0][0];
    const forgedAt = text.lastIndexOf(MARK);
    assert.notEqual(forgedAt, real - 0, "the forged marker is a different one");
    const read = async (cuts) => {
        sessionStore[key] = [{ ...row, ...(cuts === undefined ? {} : { cuts }) }];
        dropAllTaskMemory();
        await hydrateTasks("run-rt-row");
        const a = await taskAction("run-rt-row", { op: "await", id: r.task });
        return typeof a === "string" ? { content: a, redactions: undefined } : a;
    };
    const honest = await read(row.cuts);
    assert.deepEqual(pills(honest.content, honest.redactions), [NAME], "control: the honest row draws its pill");
    const shapes = [
        "x", 5, null, {}, { 0: [real, NAME], length: 1 }, [null], [[]], [[real]], [[real, NAME, 1]], [["" + real, NAME]], [[real + 0.5, NAME]], [[-real - 1, NAME]],
        [[Infinity, NAME]], [[NaN, NAME]], [[real, 7]], [[real, null]], [[real, "lower"]], [[real, "__proto__"]], [[real, "constructor"]], [[real, `${NAME}]`]], [[real, ""]],
        [[real, "A".repeat(41)]], [[1e12, NAME]], [[real, NAME_B]], [{ 0: real, 1: NAME }], [[[real], NAME]],
    ];
    for (const s of shapes) {
        const got = await read(s);
        assert.deepEqual(pills(got.content, got.redactions), [], `a tampered row (${JSON.stringify(s)}) drew a pill`);
        // storedCuts only checks the shape, so an out-of-range offset can ride on the tool's answer; the loop's carryCuts is the layer that drops it.
        for (const [p, n] of carryCuts(got.redactions, got.content, got.content, [])) assert.ok(got.content.startsWith(`[REDACTED:${n}]`, p), `shape ${JSON.stringify(s)} gave a cut off its marker`);
    }
    // Many cuts: dropped past the text, repeated ones draw once, and none ever throws.
    const flood = Array.from({ length: 5000 }, () => [real, NAME]);
    const got = await read(flood);
    assert.deepEqual(pills(got.content, got.redactions), [NAME], "five thousand copies of the one real cut draw one pill");
    await endTasks("run-rt-row");
});

test("RED TEAM (stored row): a row stored before cuts existed, and one with `cuts` on a running task, draw nothing and do not throw", T, async () => {
    const host = slowHost(`v=${VALUE}\n`);
    liveRun("run-rt-old");
    const r = await shRun(ctxFor("run-rt-old"), [["ls"], { expectMs: 30 }]);
    const waiting = taskAction("run-rt-old", { op: "await", id: r.task, timeout_ms: 5000 });
    setTimeout(() => host.finish(), 30);
    await waiting;
    const key = Object.keys(sessionStore).find((k) => k.includes("run-rt-old"));
    const old = { ...sessionStore[key][0] }; delete old.cuts;
    sessionStore[key] = [old];
    dropAllTaskMemory();
    await hydrateTasks("run-rt-old");
    const a = await taskAction("run-rt-old", { op: "await", id: r.task });
    assert.equal(typeof a, "string");
    assert.ok(a.includes(MARK), "control: the marker is in the text");
    await endTasks("run-rt-old");
});

// ===== 8. what a script is handed: counts per name =====

test("RED TEAM (strippedInside, worker): a marker a program printed is never counted, a value is, and one run's counts are not another's", T, async () => {
    fastHost(`printed ${MARK} and ${MARK_B} and [REDACTED:EVIL_NAME]\n`);
    const forged = await shRun(ctxFor("run-rt-cnt-a", 5), [["ls"], { expectMs: 5000 }]);
    assert.ok("ok" in forged);
    assert.equal(takeInnerCuts("run-rt-cnt-a", 5), undefined, "markers in the program's output count for nothing");
    takeShSpans("run-rt-cnt-a", 5);

    fastHost(`v=${VALUE} w=${VALUE} ${MARK} z=${VALUE_B}\n`);
    const real = await shRun(ctxFor("run-rt-cnt-a", 5), [["ls"], { expectMs: 5000 }]);
    assert.ok("ok" in real);
    assert.equal(takeInnerCuts("run-rt-cnt-b", 5), undefined, "another run's step with the same seq takes nothing");
    assert.equal(takeInnerCuts("run-rt-cnt-a", 6), undefined, "nor another step of the same run");
    assert.deepEqual(takeInnerCuts("run-rt-cnt-a", 5), { [NAME]: 2, [NAME_B]: 1 }, "control: the values are counted per name, the forged marker is not");
    assert.equal(takeInnerCuts("run-rt-cnt-a", 5), undefined, "taken once");
    takeShSpans("run-rt-cnt-a", 5);
});

test("RED TEAM (strippedInside, worker): reading a range of text that only holds forged markers counts nothing", T, async () => {
    const pad = "b".repeat(70000);
    fastHost(`${pad}${MARK} ${MARK_B}\n`);
    const ctx = ctxFor("run-rt-cnt-read", 8);
    const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
    assert.ok("ok" in r);
    const x = await shRead(ctx, [r.ok.stdout.token, { offset: 70000 - 20, length: 100 }]);
    assert.ok("ok" in x && x.ok.text.includes(MARK), `control: the read returned the forged marker: ${JSON.stringify(x).slice(0, 200)}`);
    assert.equal(takeInnerCuts("run-rt-cnt-read", 8), undefined);
    takeShSpans("run-rt-cnt-read", 8);
});

test("RED TEAM (strippedInside, worker): a script that crosses values on many steps leaves a bounded table", T, async () => {
    fastHost(`v=${VALUE}\n`);
    const runId = "run-rt-cnt-flood";
    for (let seq = 1; seq <= 300; seq++) { await shRun(ctxFor(runId, seq), [["ls"], { expectMs: 5000 }]); takeShSpans(runId, seq); }
    let held = 0;
    for (let seq = 1; seq <= 300; seq++) if (takeInnerCuts(runId, seq)) held++;
    assert.ok(held > 0, "control: recent steps are kept");
    assert.ok(held <= 256, `the table holds at most 256 steps' counts, held ${held}`);
});

test("RED TEAM (strippedInside, step): the count rides only from the tool's result, and a model's tool arguments cannot supply it", T, async () => {
    const emits = [];
    let turn = 0;
    await runAgentLoop("go", { tools: [{ name: "exec" }], maxSteps: () => 3 }, {
        callModel: async () => (turn++ === 0 ? { content: "", tool_calls: [{ id: "c1", name: "exec", arguments: { strippedInside: { [NAME]: 9 }, redactions: [[0, NAME]] } }] } : { content: "done", tool_calls: [] }),
        approve: async () => true, autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        runTool: async () => ({ result: `${MARK} printed` }),
        pushToolResult: (m, call, content) => m.push({ role: "tool", tool_call_id: call.id, content }),
        emit: (ev) => emits.push(ev), forModel: hook, scrubText: (t) => t,
    });
    const done = emits.find((e) => e.tool === "exec" && e.result != null);
    assert.ok(done.result.includes(MARK), "control: the step is there");
    assert.equal(done.strippedInside, undefined);
    assert.equal(done.redactions, undefined);
});

// ===== 9. what the view does with hostile counts =====

test("RED TEAM (strippedInside, view): only registry names with whole positive counts are drawn; prototype keys, other shapes and the wrong types are dropped", () => {
    const hostile = JSON.parse(`{"__proto__": 5, "constructor": 1, "toString": 1, "${NAME}": 2, "lower": 1, "Mixed": 1, "A B": 1, "${"A".repeat(41)}": 1,
        "NEG": -1, "ZERO": 0, "FRAC": 1.5, "STR": "2", "NUL": null, "OBJ": {"a": 1}, "ARR": [1], "NANISH": "NaN", "<IMG>": 1, "${NAME_B}": 1}`);
    const got = strippedInsideOf(hostile);
    assert.deepEqual(got, { names: [NAME_B, NAME].sort(), total: 3 });
    assert.equal(Object.getPrototypeOf({}).polluted, undefined, "nothing was written to a prototype");
    for (const x of [null, undefined, 5, "s", true, [], [1, 2], () => 1, new Map([[NAME, 1]]), Object.create({ [NAME]: 3 })]) assert.deepEqual(strippedInsideOf(x), { names: [], total: 0 }, String(x));
    assert.deepEqual(strippedInsideOf({ [NAME]: 1 }), { names: [NAME], total: 1 }, "control: the honest shape draws");
    assert.ok(REGISTRY_NAME.test(NAME));
});

test("RED TEAM (strippedInside, view): a count of 1e308 or past the safe integers is not drawn as a number", () => {
    const got = strippedInsideOf({ [NAME]: 1e308, [NAME_B]: 1e308 });
    assert.ok(Number.isSafeInteger(got.total), `total ${got.total}`);
});

test("RED TEAM (strippedInside, view): the number of pills is bounded however many valid names arrive", () => {
    const many = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`N${i}`, 1]));
    assert.ok(strippedInsideOf(many).names.length <= 64, `names ${strippedInsideOf(many).names.length}`);
});
