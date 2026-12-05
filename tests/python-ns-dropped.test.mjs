// python-ns-dropped.test.mjs — the offscreen document's ONE writer of the namespace-drop record, `dropNamespace`, and
// (the service worker's handler for what it posts is tests/python-ns-dropped-sw.test.mjs).

// The offscreen document (src/offscreen.ts) imported for real under a mocked `chrome`, a fake `Worker` and mocked timers
// (the harness of python-reap.test.mjs): every drop, a kill, the idle reap and the release, goes through `dropNamespace`,
// which posts `PY_NS_DROPPED { run, at, reason, names?, total? }`. The rule: docs/spec/ASYNC_CALLS.md, "A run whose
// tab closed: the release", point 6.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { PY_INTERRUPT_KILL_MS } from "../src/python/py-lease.ts";
import { REAP_SETTLED_MS, REAP_LIVE_MS, DEFAULT_REAP_BETWEEN_MS } from "../src/python/py-reap.ts";

mock.timers.enable({ apis: ["setTimeout"] });

// --- a fake chrome and Worker around the real offscreen document ---

const listeners = [];
const sent = [];
const workers = [];
class FakeWorker {
    constructor() { this.posts = []; this.terminated = false; workers.push(this); }
    postMessage(m) { this.posts.push(m); }
    terminate() { this.terminated = true; }
    reply(data) { this.onmessage({ data }); }
}
globalThis.Worker = FakeWorker;
globalThis.chrome = {
    runtime: {
        id: "test",
        getURL: (p) => `chrome-extension://test/${p}`,
        onMessage: { addListener: (fn) => listeners.push(fn) },
        sendMessage: (m) => { sent.push(m); return Promise.resolve(undefined); },
    },
};
const { interruptCell } = await import("../src/offscreen.ts");

const send = (msg, sender = { id: "test" }) => new Promise((resolve) => {
    for (const fn of listeners) { if (fn(msg, sender, resolve) === true) return; }
    resolve(undefined);
});
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const dropsOf = (run) => sent.filter((m) => m.type === "PY_NS_DROPPED" && m.run === run);
const bench = (names) => ({ bench: { id: "b", vars: names.map((name) => ({ name, type: "int" })) } });

/** A PY_RUN on the run's own worker, posted; the worker's reply is the caller's. */
async function post(run, extra = {}) {
    const before = new Map(workers.map((w) => [w, w.posts.length]));
    const answer = send({ type: "PY_RUN", code: "pass", hardened: true, tables: null, principal: `run:${run}`, wire: { client: `c-${run}`, run }, ...extra });
    await settle();
    const w = workers.find((x) => x.posts.length > (before.get(x) ?? 0));
    return { w, answer, id: w.posts.at(-1).id };
}
/** A finished cell of the run that leaves `names` in its namespace. */
async function cellWith(run, names) {
    const { w, answer, id } = await post(run);
    w.reply({ id, ok: true, stdout: "", ...(names ? bench(names) : {}) });
    await answer;
    return w;
}
/** The reap's ask, answered; then the reap finishes. */
async function answerReap(w) {
    const ask = w.posts.at(-1);
    assert.equal(ask?.takeDropped, true);
    w.reply({ id: ask.id, ok: true, stdout: "" });
    await settle();
}
const lossLine = async (run) => {
    const { w, answer, id } = await post(run);
    w.reply({ id, ok: true, stdout: "" });
    return (await answer).nsReset;
};

// --- a kill writes the record, with the names the run held ---

test("a cell past its cap kills the worker, and the run's record carries the reason and its names", async () => {
    await cellWith("k-timeout", ["a", "b"]);
    const { w, id } = await post("k-timeout");
    w.reply({ id, started: true });
    mock.timers.tick(15_000);
    await settle();
    assert.equal(w.terminated, true);
    const [rec, ...more] = dropsOf("k-timeout");
    assert.equal(more.length, 0);
    assert.deepEqual({ reason: rec.reason, names: rec.names, total: rec.total, finite: Number.isFinite(rec.at) }, { reason: "timeout", names: ["a", "b"], total: 2, finite: true });
});

test("a worker that never starts is killed as start-timeout, and the record says so", async () => {
    await cellWith("k-start", ["x"]);
    await post("k-start");
    mock.timers.tick(120_000);
    await settle();
    assert.deepEqual(dropsOf("k-start").map((m) => [m.reason, m.names, m.total]), [["start-timeout", ["x"], 1]]);
});

test("a cancel that restarts the sandbox is `stopped`", async () => {
    await cellWith("k-stop", ["s"]);
    const { w, id } = await post("k-stop", { cell: "cell-1" });
    w.reply({ id, started: true });
    void interruptCell("cell-1");
    mock.timers.tick(PY_INTERRUPT_KILL_MS);   // the interrupt did not land (a worker that is not Python), so the sandbox is restarted
    await settle();
    assert.deepEqual(dropsOf("k-stop").map((m) => [m.reason, m.names, m.total]), [["stopped", ["s"], 1]]);
});

test("a fatal interpreter error is `kernel-death`, written by killWorker's dropNamespace and by nothing else", async () => {
    await cellWith("k-fatal", ["f"]);
    const { w, id } = await post("k-fatal");
    w.reply({ id, ok: false, stdout: "", error: "boom", fatal: true });
    await settle();
    assert.deepEqual(dropsOf("k-fatal").map((m) => [m.reason, m.names, m.total]), [["kernel-death", ["f"], 1]]);
    assert.equal(w.terminated, true);
});

test("a worker error is `crashed`, whatever message it carried", async () => {
    const w = await cellWith("k-crash", ["c"]);
    w.onerror({ message: "Uncaught RangeError: something" });
    assert.deepEqual(dropsOf("k-crash").map((m) => [m.reason, m.names]), [["crashed", ["c"]]]);
});

test("removing a library restarts the workers that loaded one: `library-removed`", async () => {
    await cellWith("k-lib", ["l"]);
    const { w, id } = await post("k-lib", { library: { name: "x" } });
    w.reply({ id, ok: true, stdout: "", ...bench(["l"]) });
    await settle();
    await send({ type: "PY_DROP_LIBRARIES" });
    assert.deepEqual(dropsOf("k-lib").map((m) => [m.reason, m.names, m.total]), [["library-removed", ["l"], 1]]);
});

// --- the idle reap ---

test("the idle reap writes `idle` for a live turn and `idle-between-turns` after the turn's end", async () => {
    const w1 = await cellWith("r-live", ["p", "q", "r"]);
    mock.timers.tick(REAP_LIVE_MS);
    await settle();
    await answerReap(w1);
    assert.deepEqual(dropsOf("r-live").map((m) => [m.reason, m.names, m.total]), [["idle", ["p", "q", "r"], 3]]);
    const w2 = await cellWith("r-between", ["z"]);
    await send({ type: "PY_END_TURN", run: "r-between", ms: DEFAULT_REAP_BETWEEN_MS });
    mock.timers.tick(DEFAULT_REAP_BETWEEN_MS);
    await settle();
    await answerReap(w2);
    assert.deepEqual(dropsOf("r-between").map((m) => [m.reason, m.names, m.total]), [["idle-between-turns", ["z"], 1]]);
    assert.ok(REAP_SETTLED_MS > 0);
});

// --- the release ---

/** Release a run: PY_DELETE_RUN, answered by its worker. */
async function release(run, w, reason) {
    const done = send({ type: "PY_DELETE_RUN", run, principal: `run:${run}`, ...(reason ? { reason } : {}) });
    await settle();
    w.reply({ id: w.posts.at(-1).id, ok: true, stdout: "" });
    return done;
}

test("PY_DELETE_RUN with `tab-closed` or `person` posts the record, names and total", async () => {
    for (const reason of ["tab-closed", "person"]) {
        const run = `d-${reason}`;
        const w = await cellWith(run, ["m", "n"]);
        await release(run, w, reason);
        assert.deepEqual(dropsOf(run).map((m) => [m.reason, m.names, m.total]), [[reason, ["m", "n"], 2]], reason);
    }
});

test("a drop that held nothing omits names and total: nothing was known", async () => {
    const w = await cellWith("d-none", undefined);
    await release("d-none", w, "tab-closed");
    const [rec] = dropsOf("d-none");
    assert.equal(rec.reason, "tab-closed");
    assert.equal("names" in rec, false);
    assert.equal("total" in rec, false);
});

test("at most 50 names are posted, and the total counts them all: 0, 50, 51 and 80 names", async () => {
    for (const [n, posted] of [[0, 0], [50, 50], [51, 50], [80, 50]]) {
        const run = `d-many-${n}`;
        const names = Array.from({ length: n }, (_, i) => `v${i}`);
        const w = await cellWith(run, names);
        await release(run, w, "person");
        const [rec] = dropsOf(run);
        // 0 is a manifest that listed no names: known-empty, `[]` with 0, never the absent (unknown) form.
        assert.deepEqual([rec.names, rec.total], [names.slice(0, posted), n], `${n} names`);
    }
});

test("a record carries names only: no types, no values", async () => {
    const w = await cellWith("d-shape", ["secret_token"]);
    await release("d-shape", w, "person");
    const [rec] = dropsOf("d-shape");
    assert.deepEqual(Object.keys(rec).sort(), ["at", "names", "reason", "run", "total", "type"]);
    assert.doesNotMatch(JSON.stringify(rec), /"int"/);
});

test("`archived` and `deleted` post nothing and clear the loss note; no reason (a forgotten run) does the same", async () => {
    for (const reason of ["archived", "deleted", undefined]) {
        const run = `s-${reason}`;
        const w = await cellWith(run, ["g"]);
        await release(run, w, reason);
        assert.deepEqual(dropsOf(run), [], String(reason));
        // The run comes back (a fresh worker): no "namespace reset" line, since nothing was noted.
        assert.equal(await lossLine(run), undefined, `${reason}: no loss line`);
    }
});

test("every recorded reason sets the loss note the run's next cell prints", async () => {
    const w = await cellWith("n-1", ["a"]);
    await release("n-1", w, "tab-closed");
    assert.match(await lossLine("n-1"), /^namespace reset at \S+: tab-closed$/);
});

// --- a loss the service worker supplies (`PY_RUN` `loss`, TABLESS_RUN.md "As built, part 6") ---

/** A cell of `run` posted with `extra`, answered by its worker with `reply`; the document's answer. */
async function cellAnswer(run, extra = {}, reply = {}, sender) {
    const before = new Map(workers.map((w) => [w, w.posts.length]));
    const answer = send({ type: "PY_RUN", code: "pass", hardened: true, tables: null, principal: `run:${run}`, wire: { client: `c-${run}`, run }, ...extra }, sender);
    await settle();
    const w = workers.find((x) => x.posts.length > (before.get(x) ?? 0));
    w.reply({ id: w.posts.at(-1).id, ok: true, stdout: "out", ...reply });
    return answer;
}
const LOSS = { at: 1700000000000, reason: "tab-closed" };
const LOSS_LINE = `namespace reset at ${new Date(LOSS.at).toISOString()}: tab-closed`;

test("a worker-supplied loss on the run's own cell, with no namespace held, opens its stdout once and names its time", async () => {
    const first = await cellAnswer("w-1", { loss: LOSS });
    assert.equal(first.nsReset, LOSS_LINE);
    assert.equal(first.nsResetAt, LOSS.at);
    assert.equal(first.stdout, `${LOSS_LINE}\nout`);
    const second = await cellAnswer("w-1");
    assert.equal(second.nsReset, undefined, "the cell after does not repeat it");
    assert.equal(second.nsResetAt, undefined);
});

test("a worker-supplied loss is ignored when the run's namespace is held", async () => {
    await cellWith("w-held", ["a"]);
    const r = await cellAnswer("w-held", { loss: LOSS });
    assert.equal(r.nsReset, undefined);
    assert.equal(r.stdout, "out");
    assert.equal((await cellAnswer("w-held")).nsReset, undefined, "and it was not kept for the next cell");
});

test("the document's own loss wins over a worker-supplied one: one line, the document's time", async () => {
    const w = await cellWith("w-both", ["a"]);
    await release("w-both", w, "person");
    const own = dropsOf("w-both")[0];
    const r = await cellAnswer("w-both", { loss: LOSS });
    assert.equal(r.nsResetAt, own.at);
    assert.equal(r.nsReset, `namespace reset at ${new Date(own.at).toISOString()}: stopped by the person`);
    assert.equal(r.stdout.split("namespace reset at").length - 1, 1, "exactly one line");
    assert.equal((await cellAnswer("w-both")).nsReset, undefined, "the supplied one was not queued behind it");
});

test("a worker-supplied loss is taken from the run's own cell sent by the service worker only", async () => {
    // A sender with a tab.
    assert.equal((await cellAnswer("w-tab", { loss: LOSS }, {}, { id: "test", tab: { id: 3 } }))?.nsReset, undefined, "a tab sender");
    assert.equal((await cellAnswer("w-tab")).nsReset, undefined, "and nothing was kept for the next cell");
    // A principal that is not `run:<id>` of the stamped run.
    for (const principal of ["own", "run:someone-else", "full"]) {
        const run = `w-pr-${principal}`;
        assert.equal((await cellAnswer(run, { loss: LOSS, principal })).nsReset, undefined, principal);
        assert.equal((await cellAnswer(run)).nsReset, undefined, `${principal}: nothing kept`);
    }
});

test("a malformed worker-supplied loss is ignored", async () => {
    for (const [i, loss] of [{ at: "x", reason: "idle" }, { at: NaN, reason: "idle" }, { at: 1 }, { at: 1, reason: 5 }, { at: 1, reason: "x".repeat(65) }].entries()) {
        assert.equal((await cellAnswer(`w-bad-${i}`, { loss })).nsReset, undefined, JSON.stringify(loss));
    }
});

test("a cell refused as outside the dialect does not use up the worker-supplied loss", async () => {
    const refused = await cellAnswer("w-nid", { loss: LOSS }, { ok: false, notInDialect: "not in the dialect", stdout: "" });
    assert.equal(refused.nsReset, undefined, "the refusal carries no line");
    const next = await cellAnswer("w-nid");
    assert.equal(next.nsReset, LOSS_LINE, "the next cell prints it");
    assert.equal(next.nsResetAt, LOSS.at);
});

// --- PY_HAS_RUN: held, and how many names ---

test("PY_HAS_RUN answers the count of the names the last cell reported, and {held:false} with none when not held", async () => {
    const has = (run) => send({ type: "PY_HAS_RUN", run });
    assert.deepEqual(await has("h-none"), { held: false });
    await cellWith("h-two", ["a", "b"]);
    assert.deepEqual(await has("h-two"), { held: true, count: 2 });
    await cellWith("h-three", ["a", "b", "c"]);
    await cellWith("h-three", ["a"]);
    assert.deepEqual(await has("h-three"), { held: true, count: 1 }, "the last cell's report");
    await cellWith("h-nocount", undefined);
    assert.deepEqual(await has("h-nocount"), { held: true }, "held, no cell reported names: no count");
    const w = await cellWith("h-gone", ["x"]);
    await release("h-gone", w, "person");
    assert.deepEqual(await has("h-gone"), { held: false });
    assert.deepEqual(await send({ type: "PY_HAS_RUN", run: "h-two" }, { id: "test", tab: { id: 1 } }), undefined, "a tab sender is not answered");
});
