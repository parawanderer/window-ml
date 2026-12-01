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
