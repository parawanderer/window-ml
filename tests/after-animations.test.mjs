// after-animations.test.mjs — afterOwnAnimations: an element leaves when its own animations have run, never on a guessed timer.

import { test } from "node:test";
import assert from "node:assert";

const { afterOwnAnimations } = await import("../src/sidebar/after-animations.ts");

/** a stand-in Animation: `finished` settles when the test says, `currentTime` moves when the test says */
const anim = ({ endTime = 400 } = {}) => {
    let settle, fail;
    const a = { playState: "running", currentTime: 0, effect: { getComputedTiming: () => ({ endTime }) } };
    a.finished = new Promise((r, j) => { settle = r; fail = j; });
    a.finish = () => { a.playState = "finished"; settle(a); };
    a.cancel = () => { a.playState = "idle"; fail(new Error("AbortError")); };
    return a;
};
const el = (anims) => ({ getAnimations: () => anims });
const later = (ms) => new Promise((r) => setTimeout(r, ms));

// --- when it calls through ---

test("afterOwnAnimations: with nothing animating, or no element, or no Web Animations, it calls through at once", () => {
    for (const target of [el([]), null, {}]) {
        let n = 0;
        afterOwnAnimations(target, () => n++);
        assert.equal(n, 1);
    }
});

test("afterOwnAnimations: waits for every animation on the element, however long past its nominal length", async () => {
    const a = anim(), b = anim();
    let n = 0;
    afterOwnAnimations(el([a, b]), () => n++, 30);
    a.finish();
    for (let i = 0; i < 4; i++) { b.currentTime += 10; await later(35); }   // still running: its time moves between looks
    assert.equal(n, 0, "one still running holds it, and the stall check does not cut a fold that is moving");
    b.finish();
    await later(0);
    assert.equal(n, 1);
});

test("afterOwnAnimations: a cancelled animation ends the wait (it will not finish)", async () => {
    const a = anim();
    let n = 0;
    afterOwnAnimations(el([a]), () => n++, 1000);
    a.cancel();
    await later(0);
    assert.equal(n, 1);
});

// --- what it does not wait for ---

test("afterOwnAnimations: an animation whose time has stopped (a tab that draws nothing) is let go after one quiet look", async () => {
    const a = anim();
    let n = 0;
    afterOwnAnimations(el([a]), () => n++, 30);
    await later(80);
    assert.equal(n, 1);
});

test("afterOwnAnimations: an infinite animation (a spinner, a pulse) is not waited for", () => {
    let n = 0;
    afterOwnAnimations(el([anim({ endTime: Infinity })]), () => n++);
    assert.equal(n, 1);
});

test("afterOwnAnimations: cancelled, it never calls, and it calls at most once", async () => {
    const a = anim();
    let n = 0;
    const stop = afterOwnAnimations(el([a]), () => n++, 30);
    stop();
    a.finish();
    await later(80);
    assert.equal(n, 0, "cancelled");
    const b = anim();
    afterOwnAnimations(el([b]), () => n++, 30);
    b.finish();
    await later(80);
    assert.equal(n, 1, "once, though both the finish and a quiet look came");
});

// --- a long main-thread task inside the animation ---

/** stand-in frames: `draw(t)` advances every animation to `t` and runs the frame callbacks, as a drawn frame does */
const frames = (anims) => {
    let queue = [];
    globalThis.requestAnimationFrame = (cb) => { queue.push(cb); return queue.length; };
    globalThis.cancelAnimationFrame = () => {};
    return {
        draw(t) { for (const a of anims) a.currentTime = t; const q = queue; queue = []; for (const cb of q) cb(t); },
        restore() { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame; },
    };
};

test("afterOwnAnimations: a task longer than the stall look, with no frame drawn in it, does not read a running animation as stopped", async () => {
    const a = anim();
    const f = frames([a]);
    try {
        let n = 0;
        afterOwnAnimations(el([a]), () => n++, 30);
        f.draw(10);
        await later(100);   // the main thread busy: the look is overdue, and no frame has moved the animation's time
        assert.equal(n, 0, "nothing was drawn, so nothing was seen to stop");
        f.draw(110);
        await later(0);
        assert.equal(n, 0, "the next frame shows it moving");
        a.finish();
        await later(0);
        assert.equal(n, 1);
    } finally { f.restore(); }
});

test("afterOwnAnimations: in a hidden document, which draws no frame, it lets go at the next look", async () => {
    const a = anim();
    const f = frames([a]);
    globalThis.document = { hidden: false };
    try {
        let n = 0;
        afterOwnAnimations(el([a]), () => n++, 30);
        f.draw(10);
        globalThis.document.hidden = true;
        await later(50);
        assert.equal(n, 1);
    } finally { f.restore(); delete globalThis.document; }
});

test("afterOwnAnimations: hidden while a frame is asked for, it lets go on visibilitychange, not after the stall; the listener goes with it", async () => {
    const a = anim();
    const f = frames([a]);
    const listeners = new Set();
    globalThis.document = { hidden: false, addEventListener: (t, fn) => { if (t === "visibilitychange") listeners.add(fn); }, removeEventListener: (t, fn) => { if (t === "visibilitychange") listeners.delete(fn); } };
    try {
        let n = 0;
        afterOwnAnimations(el([a]), () => n++, 60_000);
        f.draw(10);   // a look taken: the next is a stall (a minute) away, then a frame that a hidden tab never draws
        assert.equal(listeners.size, 1);
        globalThis.document.hidden = true;
        for (const fn of [...listeners]) fn();
        assert.equal(n, 1, "let go when the tab was hidden, without waiting a stall");
        assert.equal(listeners.size, 0, "stop() removed the listener");
        globalThis.document.hidden = false;
        const cancel = afterOwnAnimations(el([anim()]), () => n++, 60_000);
        assert.equal(listeners.size, 1);
        cancel();
        assert.equal(listeners.size, 0, "a cancel removes it too");
    } finally { f.restore(); delete globalThis.document; }
});

test("afterOwnAnimations: with frames drawn and the animation's time held (paused), it lets go after one look a stall apart", async () => {
    const a = anim();
    const f = frames([a]);
    try {
        let n = 0;
        afterOwnAnimations(el([a]), () => n++, 30);
        f.draw(10);
        await later(40);
        f.draw(10);
        assert.equal(n, 1);
    } finally { f.restore(); }
});
