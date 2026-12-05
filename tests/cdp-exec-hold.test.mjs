"use strict";
// A CDP exec holds its tab's debugger attachment: the idle timer (20 s) must not detach under a pending Runtime.evaluate
// (a detach rejects it at once while the page's script runs on), and the main-world exec is awaited at most 120 s.
// Exercises sw-cdp.ts directly against a mocked chrome.debugger and node:test's mock timers.
import { test, mock, afterEach } from "node:test";
import assert from "node:assert";

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };
const WRAPPED = { result: { value: { __mlWrapped: true, v: "42", logs: [] } } };

/** A chrome.debugger mock recording detaches and attaches. Each Runtime.evaluate returns a promise the test resolves
 *  through `evals` or rejects through `fails` (or never settles, if it does neither). */
function mockChrome(tabId) {
    const detaches = [];
    const attaches = [];
    const evals = [];
    const fails = [];
    const listeners = new Set();
    globalThis.chrome = {
        storage: { local: { get: async () => ({}), set: async () => {} } },   // no privacy mode stored (sw-privacy.ts reads it; absent is off)
        permissions: { contains: async () => true },
        webNavigation: { getFrame: async () => ({ documentId: "doc-7", frameId: 0 }) },
        debugger: {
            attach: async (t) => { attaches.push(t.tabId); },
            detach: async (t) => { detaches.push(t.tabId); },
            onDetach: { addListener: () => {} },
            onEvent: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) },
            sendCommand: async (target, method) => {
                if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1" } } };
                if (method === "Page.createIsolatedWorld") return { executionContextId: 11 };
                if (method === "Runtime.enable") { [...listeners].forEach(fn => fn({ tabId }, "Runtime.executionContextCreated", { context: { id: 1, auxData: { isDefault: true, frameId: "F1" } } })); return undefined; }
                if (method !== "Runtime.evaluate") return undefined;
                return new Promise((resolve, reject) => { evals.push(resolve); fails.push(reject); });
            },
        },
    };
    return { detaches, attaches, evals, fails };
}

let tabs = [];
afterEach(async () => {
    const { releaseDebugger } = await import("../src/sw/sw-cdp.ts");
    tabs.forEach(releaseDebugger);
    tabs = [];
    mock.timers.reset();
});
const setup = async (tabId) => {
    tabs.push(tabId);
    mock.timers.enable({ apis: ["setTimeout"] });
    return { ...mockChrome(tabId), ...(await import("../src/sw/sw-cdp.ts")), runInCdpWorld: (await import("../src/sw/sw-isolated-exec.ts")).runInCdpWorld };
};
const tick = async (ms) => { mock.timers.tick(ms); await flush(); };

// --- the idle detach still fires after a standalone CDP op ---

test("a standalone CDP op's idle detach fires at 20 s, not before", async () => {
    const { detaches, ensureDebuggerAttached, touchDebugger } = await setup(101);
    await ensureDebuggerAttached(101);
    touchDebugger(101);   // what cdpClick ends with (it needs setClickHide, so the touch is driven directly)
    await tick(19_900);
    assert.equal(detaches.length, 0);
    await tick(100);
    assert.deepEqual(detaches, [101]);
});

// --- a pending exec is not detached under ---

test("a cdpEval pending 25 s after an earlier op armed the idle timer is not detached and returns its value", async () => {
    const { detaches, evals, touchDebugger, cdpEval } = await setup(102);
    touchDebugger(102);   // an earlier exec's end armed the idle timer
    const p = cdpEval(102, "doc-7", "1+1");
    await flush();
    assert.equal(evals.length, 1, "the evaluate is pending");
    await tick(25_000);
    assert.equal(detaches.length, 0, "the hold stopped the idle timer");
    evals[0](WRAPPED);
    const r = await p;
    assert.ok("ok" in r);
    assert.equal(r.value, "42");
    await tick(20_000);
    assert.equal(detaches.length, 1, "the touch after the release re-armed the idle timer");
});

// --- the cap ends a call that never settles ---

test("a cdpEval that never settles ends at the 120 s cap, saying it is no longer awaited, and the idle detach follows", async () => {
    const { detaches, cdpEval, CDP_EXEC_CAPPED_TEXT, CDP_EXEC_CAP_MS } = await setup(103);
    assert.equal(CDP_EXEC_CAP_MS, 120_000);
    let settled;
    const p = cdpEval(103, "doc-7", "while(true){}").then(r => (settled = r));
    await flush();
    await tick(119_900);
    assert.equal(settled, undefined, "still pending just before the cap");
    assert.equal(detaches.length, 0, "no idle detach under the hold");
    await tick(100);
    await p;
    assert.deepEqual(settled, { error: CDP_EXEC_CAPPED_TEXT });
    assert.match(CDP_EXEC_CAPPED_TEXT, /no longer awaited/);
    assert.match(CDP_EXEC_CAPPED_TEXT, /may still be running/);
    assert.doesNotMatch(CDP_EXEC_CAPPED_TEXT, /stopped/);
    assert.equal(detaches.length, 0, "the idle timer starts at the cap");
    await tick(20_000);
    assert.deepEqual(detaches, [103]);
});

// --- releaseDebugger drops the holds ---

test("releaseDebugger during a hold detaches at once, and the exec's later release adds no second detach", async () => {
    const { detaches, evals, releaseDebugger, cdpEval } = await setup(104);
    const p = cdpEval(104, "doc-7", "1+1");
    await flush();
    releaseDebugger(104);   // the run's end / Stop
    await flush();
    assert.deepEqual(detaches, [104]);
    evals[0](WRAPPED);
    await assert.doesNotReject(p);
    await tick(20_000);
    assert.equal(detaches.length, 1, "the touch on an unattached tab detaches nothing more");
});

// --- holds count ---

test("with two holds on a tab, releasing one keeps the idle timer stopped; releasing both and touching re-arms it", async () => {
    const { detaches, ensureDebuggerAttached, holdDebugger, touchDebugger } = await setup(105);
    await ensureDebuggerAttached(105);
    const a = holdDebugger(105);
    const b = holdDebugger(105);
    touchDebugger(105);
    a();
    a();   // idempotent: does not drop the other hold
    touchDebugger(105);
    await tick(25_000);
    assert.equal(detaches.length, 0);
    b();
    touchDebugger(105);
    await tick(19_900);
    assert.equal(detaches.length, 0);
    await tick(100);
    assert.deepEqual(detaches, [105]);
});

// --- a stale release does not drop a later attachment's hold ---

test("an exec on an attachment released by the run's end, settling after a new exec holds the re-attached tab, does not let the idle timer detach under the new one", async () => {
    const { detaches, attaches, evals, fails, releaseDebugger, cdpEval } = await setup(106);
    const first = cdpEval(106, "doc-7", "1+1");
    await flush();
    assert.equal(evals.length, 1);
    releaseDebugger(106);   // the run's end
    await flush();
    assert.deepEqual(detaches, [106]);
    const second = cdpEval(106, "doc-7", "2+2");   // the next run re-attaches and holds
    await flush();
    assert.equal(attaches.length, 2, "re-attached");
    assert.equal(evals.length, 2, "the second evaluate is pending");
    fails[0](new Error("Detached while handling command."));   // the first exec's evaluate rejects late, and its finally releases
    assert.match(JSON.stringify(await first), /Detached while handling command/);
    await tick(25_000);
    assert.deepEqual(detaches, [106], "no idle detach under the second exec");
    evals[1](WRAPPED);
    const r = await second;
    assert.equal(r.value, "42");
    await tick(20_000);
    assert.deepEqual(detaches, [106, 106], "the second exec's release re-armed the idle timer");
});

test("holdDebugger: a release from before releaseDebugger leaves a hold taken after it", async () => {
    const { detaches, ensureDebuggerAttached, releaseDebugger, holdDebugger, touchDebugger } = await setup(107);
    await ensureDebuggerAttached(107);
    const stale = holdDebugger(107);
    releaseDebugger(107);
    await ensureDebuggerAttached(107);
    const fresh = holdDebugger(107);
    stale();
    touchDebugger(107);
    await tick(25_000);
    assert.deepEqual(detaches, [107], "only the releaseDebugger detach");
    fresh();
    touchDebugger(107);
    await tick(20_000);
    assert.deepEqual(detaches, [107, 107]);
});

test("a touch during a pending cdpEval (another CDP op on the tab) arms no idle timer under the hold", async () => {
    const { detaches, evals, touchDebugger, cdpEval } = await setup(116);
    const p = cdpEval(116, "doc-7", "1+1");
    await flush();
    assert.equal(evals.length, 1, "the evaluate is pending");
    touchDebugger(116);   // what a CDP click on the tab ends with, mid-exec
    await tick(25_000);
    assert.equal(detaches.length, 0, "the touch left the hold's stopped timer stopped");
    evals[0](WRAPPED);
    assert.equal((await p).value, "42");
    await tick(20_000);
    assert.deepEqual(detaches, [116], "the release's own touch armed it");
});

// --- runInCdpWorld holds the attachment too ---

const ISO_WRAPPED = { result: { value: { __mlWrapped: true, v: "42", logs: [] } } };

test("an isolated exec over CDP pending 25 s after an earlier op armed the idle timer is not detached and returns its value", async () => {
    const { detaches, evals, touchDebugger, runInCdpWorld } = await setup(108);
    touchDebugger(108);   // an earlier exec's end armed the idle timer
    const p = runInCdpWorld(108, "doc-7", "r1", "1+1", {});
    await flush();
    assert.equal(evals.length, 1, "the evaluate is pending");
    await tick(25_000);
    assert.equal(detaches.length, 0, "the hold stopped the idle timer");
    evals[0](ISO_WRAPPED);
    const r = await p;
    assert.equal(r.value, "42");
});

test("an isolated exec over CDP releases its hold when it settles: the idle detach follows 20 s later", async () => {
    const { detaches, evals, runInCdpWorld } = await setup(109);
    const p = runInCdpWorld(109, "doc-7", "r1", "1+1", {});
    await flush();
    evals[0](ISO_WRAPPED);
    await p;
    await tick(19_900);
    assert.equal(detaches.length, 0);
    await tick(100);
    assert.deepEqual(detaches, [109]);
});

test("an isolated exec over CDP whose evaluate rejects still releases its hold", async () => {
    const { detaches, evals, fails, runInCdpWorld } = await setup(110);
    const p = runInCdpWorld(110, "doc-7", "r1", "1+1", {});
    await flush();
    assert.equal(evals.length, 1);
    fails[0](new Error("boom"));
    assert.match(JSON.stringify(await p), /The isolated exec failed \(boom\)/);
    await tick(20_000);
    assert.deepEqual(detaches, [110]);
});

// --- what releases a hold ---

test("a cdpEval that returns early because the main world is not found releases its hold: the idle detach follows 20 s later, not before", async () => {
    const { detaches, cdpEval } = await setup(111);
    const send = globalThis.chrome.debugger.sendCommand;
    globalThis.chrome.debugger.sendCommand = async (target, method, ...rest) => method === "Page.getFrameTree" ? {} : send(target, method, ...rest);   // no top frame, so no context
    const r = await cdpEval(111, "doc-7", "1+1");
    assert.match(r.error, /main world could not be found/);
    await tick(19_900);
    assert.equal(detaches.length, 0);
    await tick(100);
    assert.deepEqual(detaches, [111]);
});

test("a cdpEval that returns early because the page navigated releases its hold: the idle detach follows 20 s later, not before", async () => {
    const { detaches, cdpEval } = await setup(112);
    const r = await cdpEval(112, "doc-OLD", "1+1");   // the frame now holds doc-7
    assert.match(r.error, /page navigated before it started/);
    await tick(19_900);
    assert.equal(detaches.length, 0);
    await tick(100);
    assert.deepEqual(detaches, [112]);
});

test("releaseDebugger drops a hold that was never released: a later attachment's touch still arms the idle detach", async () => {
    const { detaches, ensureDebuggerAttached, holdDebugger, releaseDebugger, touchDebugger } = await setup(113);
    await ensureDebuggerAttached(113);
    holdDebugger(113);   // never released
    releaseDebugger(113);
    await flush();
    assert.deepEqual(detaches, [113]);
    await ensureDebuggerAttached(113);
    touchDebugger(113);
    await tick(19_900);
    assert.deepEqual(detaches, [113]);
    await tick(100);
    assert.deepEqual(detaches, [113, 113]);
});

// --- a turn's end that waits on its exec tasks before it releases ---

test("a release that waits on a turn's exec cancels detaches when they end, if nothing used the debugger meanwhile", async () => {
    const { detaches, ensureDebuggerAttached, releaseDebuggerAfter } = await setup(114);
    await ensureDebuggerAttached(114);
    let end;
    releaseDebuggerAfter(114, new Promise((r) => { end = r; }), 2700);
    await tick(1000);
    assert.deepEqual(detaches, [], "not while the cancels run");
    end();
    await flush();
    assert.deepEqual(detaches, [114]);
});

test("a new turn that uses the debugger inside the release's wait keeps it: the bound passes and nothing detaches under it", async () => {
    const { detaches, ensureDebuggerAttached, holdDebugger, releaseDebuggerAfter } = await setup(115);
    await ensureDebuggerAttached(115);
    releaseDebuggerAfter(115, new Promise(() => {}), 2700);   // a cancel that never answers
    await tick(500);
    await ensureDebuggerAttached(115);   // the next turn's exec, on the same attachment
    const release = holdDebugger(115);
    await tick(2500);
    assert.deepEqual(detaches, [], "the old turn's release left the new turn's debugger alone");
    release();
});
