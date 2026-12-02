// after-animations.ts — run something when an element's own animations have finished, not after a timer guessed at their length.
//
// A timer counts from the click; an animation counts from the first frame it is drawn in. On a loaded machine (a long frame, a busy
// CI runner) the two drift apart, and a timer as long as the animation, or shorter, ends it partway: an element unmounted half
// folded, the box under it jumping by what was left. Replaces the fixed beat the approval card left on (220 ms under a 400 ms fold)
// and the HUD card's frost class cleared at 900 ms of a 1.1 s animation.

/** How long, in ms, between two looks of the stall check: an animation whose time has not moved between two drawn frames that far apart has stopped. */
export const ANIMATION_STALL_MS = 1000;

/**
 * Call `then` once every finite animation running on `el` itself (not its subtree) has finished, been cancelled or stopped advancing.
 * With none (reduced motion, a surface that does not animate it, a DOM with no Web Animations) it calls through at once. The stall
 * check is for an animation that will never finish: it lets go when the document is or becomes hidden (a tab that draws nothing:
 * a frame already asked for would not come until the tab is shown again, so `visibilitychange` lets go at once), or when no
 * animation's time or state has changed between two looks at least {@link ANIMATION_STALL_MS} apart. Each look is taken in a
 * `requestAnimationFrame` callback, so two looks always lie on different drawn frames: a long main-thread task, however long,
 * cannot make a running animation read as stopped, since `currentTime` read inside a task is the time of the last drawn frame. It
 * never cuts one that is running. An infinite animation (a spinner, a pulse) is not waited for.
 *
 * @param el the element whose own animations are waited for; null calls straight through
 * @param then what to do once they are over; called at most once
 * @returns a cancel, after which `then` is never called
 */
export function afterOwnAnimations(el: Element | null | undefined, then: () => void, stallMs = ANIMATION_STALL_MS): () => void {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame: number | undefined;
    const raf = globalThis.requestAnimationFrame?.bind(globalThis);
    const doc = globalThis.document;
    const hidden = (): boolean => doc?.hidden === true;
    const onVisibility = (): void => { if (hidden()) done(); };
    const stop = (): void => {
        live = false; clearTimeout(timer); if (frame != null) globalThis.cancelAnimationFrame?.(frame);
        doc?.removeEventListener?.("visibilitychange", onVisibility);
    };
    const done = (): void => { if (live) { stop(); then(); } };
    const anims = (el?.getAnimations?.() ?? []).filter((a) => Number.isFinite(Number(a.effect?.getComputedTiming?.().endTime ?? 0)));
    if (!anims.length) { done(); return stop; }
    doc?.addEventListener?.("visibilitychange", onVisibility);
    const at = (): string => anims.map((a) => `${a.playState}:${a.currentTime}`).join();
    let seen: string | undefined;
    const look = (): void => {   // in a frame callback: the animations' times are this frame's
        frame = undefined;
        if (!live) return;
        const now = at();
        if (now === seen) return done();
        seen = now;
        timer = setTimeout(next, stallMs);
    };
    // A hidden document runs no frame callback, so it is asked before one is requested. With no frames at all (a DOM without
    // them) the look is taken here.
    const next = (): void => { timer = undefined; if (hidden()) done(); else if (raf) frame = raf(look); else look(); };
    void Promise.all(anims.map((a) => a.finished)).then(done, done);
    next();
    return stop;
}
