// after-animations.ts — run something when an element's own animations have finished, not after a timer guessed at their length.
//
// A timer counts from the click; an animation counts from the first frame it is drawn in. On a loaded machine (a long frame, a busy
// CI runner) the two drift apart, and a timer as long as the animation, or shorter, ends it partway: an element unmounted half
// folded, the box under it jumping by what was left. Replaces the fixed beat the approval card left on (220 ms under a 400 ms fold)
// and the HUD card's frost class cleared at 900 ms of a 1.1 s animation.

/** How often, in ms, the stall check looks: an animation whose time has not moved between two looks is no longer being drawn. */
export const ANIMATION_STALL_MS = 1000;

/**
 * Call `then` once every finite animation running on `el` itself (not its subtree) has finished, been cancelled or stopped advancing.
 * With none (reduced motion, a surface that does not animate it, a DOM with no Web Animations) it calls through at once. The stall
 * check is for a tab that draws nothing, where an animation never finishes: it looks every {@link ANIMATION_STALL_MS} and calls
 * `then` only when no animation's time or state has changed since the last look, so it never cuts one that is running. An infinite
 * animation (a spinner, a pulse) is not waited for.
 *
 * @param el the element whose own animations are waited for; null calls straight through
 * @param then what to do once they are over; called at most once
 * @returns a cancel, after which `then` is never called
 */
export function afterOwnAnimations(el: Element | null | undefined, then: () => void, stallMs = ANIMATION_STALL_MS): () => void {
    let live = true;
    const done = (): void => { if (live) { live = false; clearTimeout(look); then(); } };
    const anims = (el?.getAnimations?.() ?? []).filter((a) => Number.isFinite(Number(a.effect?.getComputedTiming?.().endTime ?? 0)));
    let look: ReturnType<typeof setTimeout> | undefined;
    if (!anims.length) { done(); return () => { live = false; }; }
    const at = (): string => anims.map((a) => `${a.playState}:${a.currentTime}`).join();
    let seen = at();
    const arm = (): void => { look = setTimeout(() => { const now = at(); if (now === seen) done(); else { seen = now; arm(); } }, stallMs); };
    arm();
    void Promise.all(anims.map((a) => a.finished)).then(done, done);
    return () => { live = false; clearTimeout(look); };
}
