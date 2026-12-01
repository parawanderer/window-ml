// CodeMorphDemo.mjs — the flow behind CodeMorphDemo's `@gallery-flow` (src/sidebar/transcript/code-morph-demo.tsx). The calm
// chat's reformat of a streamed script and the approval card beside it: the block's height, the flying layer's life and the
// card's fade are READ BY SEEKING their animations, not by sampling animation frames. A loaded runner draws frames 100-700 ms
// apart, most or all of a 420 ms beat, so a correct product sampled in real time reads as one jump (2026-11-22 on #2099,
// "199px of 439"; 2026-11-29 on #2205, "437px of 439"). Each animation is paused, placed at fixed fractions of its duration
// and the box read there, as #2196 does for chat-two-execs. What this no longer observes is playback timing itself — that the
// browser delivers the frames in real time — which is the runner's business, not the product's. The two seams a seek cannot
// cover are measured directly: the box just before the animation is created against its 0% value, and its 100% value against
// the box once the animation has finished and been removed.

export default async ({ page, tile, shot }) => {
    const run = tile.locator(".code-morph-run");
    await shot("packed");

    // Pause at birth: the card's CSS animation by a style rule (it does not exist before the click), the height and glyph
    // animations by wrapping Element.prototype.animate, which is what code-morph.ts uses. Only the demo tile's own
    // animations are paused; the gallery's chrome keeps moving.
    await page.evaluate(() => {
        const st = document.createElement("style");
        st.id = "seek-paused";
        st.textContent = ".chat.calm .astep-approve { animation-play-state: paused !important; }";
        document.head.append(st);
        const orig = Element.prototype.animate;
        Element.prototype.animate = function (...args) {
            const a = orig.apply(this, args);
            try { if (this.closest?.(".gl-frame")) a.pause(); } catch { /* not pauseable: seeked anyway */ }
            return a;
        };
    });
    const before = await tile.locator("pre.code").first().evaluate((pre) => pre.getBoundingClientRect().height);

    await run.click();

    // The tile renders its beat in an effect after the click, and the layer it creates removes itself on a 480 ms timer.
    // So the WHOLE beat is read on the first tick the animations exist, in the same task that finds them: no second round
    // trip can land after the timer. The animations are paused, so the fractions mean the same whenever the tick comes.
    await page.waitForFunction(() => {
        const root = document.querySelector(".gl-frame");
        const pre = root?.querySelector("pre.code");
        const card = root?.querySelector(".astep-approve.ask");
        const heightAnim = pre?.getAnimations().find((a) => (a.effect?.getKeyframes?.() ?? []).some((k) => "height" in k));
        const cardAnim = card?.getAnimations().find((a) => a.animationName === "chat-ask-in");
        if (!heightAnim || !cardAnim) return false;
        const dur = Number(heightAnim.effect.getTiming().duration), cardDur = Number(cardAnim.effect.getTiming().duration);
        if (!(dur > 0) || !(cardDur > 0)) return false;
        heightAnim.pause(); cardAnim.pause();
        // Both animations are placed at the SAME fraction of their own duration at each step, because they run together:
        // the card opening beside the block is what makes the block's `auto` end height the shorter one (371 → 829 here,
        // against 898 with the card still collapsed), so a series that seeks the height alone reads a seam that never
        // happens. Ten even steps: the calm curve is steepest around its middle, where a step over 0.2 of the duration
        // is already 45% of the whole — a sampling artefact, not a jump.
        const hs = [], cs = [];
        for (const f of [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1]) {
            heightAnim.currentTime = f * dur;
            cardAnim.currentTime = f * cardDur;
            hs.push([f, Math.round(pre.getBoundingClientRect().height * 1000) / 1000]);
            cs.push([f, +parseFloat(getComputedStyle(card).opacity).toFixed(3)]);
        }
        window.__beat = {
            height: { dur, pts: hs },
            card: { dur: cardDur, pts: cs },
            layer: !!root.querySelector(".code-morph"),
            hiddenDuring: getComputedStyle(pre.querySelector("code")).visibility,
        };
        window.__seek = { pre, heightAnim };
        return true;
    });
    const beat = await page.evaluate(() => window.__beat);

    const fail = (m) => { throw new Error(m); };
    if (!beat.height) fail("the block's height is not animated");
    if (!beat.card) fail("the card does not fade in on its own animation");
    if (!(beat.layer)) fail("no flying characters");

    // The block never disappears and its height only ever grows, in steps that are a share of the whole: no jump, no doubling
    // back. The step sizes are read at fixed fractions of the animation, so the frame rate cannot hide one.
    const hs = beat.height.pts.map(([, h]) => h);
    if (hs.some((h) => h == null || h <= 0)) fail(`the code block vanished at a point of its own animation: ${hs.join(" ")}`);
    const total = hs[hs.length - 1] - hs[0];
    if (!(total > 40)) fail(`the block did not grow (${total}px): ${hs.join(" ")}`);
    for (let i = 1; i < hs.length; i++) {
        if (hs[i] < hs[i - 1] - 0.5) fail(`the height went back at ${beat.height.pts[i][0]}: ${hs[i - 1]} → ${hs[i]}`);
        if (hs[i] - hs[i - 1] > total * 0.4) fail(`the height jumped ${Math.round(hs[i] - hs[i - 1])}px of ${Math.round(total)} at ${beat.height.pts[i][0]} (${hs.join(" ")})`);
    }
    // The seam before the animation: the box as the packed block left it is the animation's own 0% value.
    if (Math.abs(hs[0] - before) > 1) fail(`the animated block started at ${Math.round(hs[0])}px where the packed one stood at ${Math.round(before)}px`);
    // The real text is hidden only while the layer flies.
    if (beat.hiddenDuring !== "hidden") fail(`the real code text was not hidden while the layer flew (${beat.hiddenDuring})`);

    // The card fades in over the same beat: never fully there at its start, fully there when it ends, never going back.
    const cs = beat.card.pts;
    if (cs[0][1] > 0.5) fail(`the card did not fade in (first opacity ${cs[0][1]})`);
    if (cs[cs.length - 1][1] !== 1) fail(`the card was not fully shown when the beat was over (${cs[cs.length - 1][1]})`);
    for (let i = 1; i < cs.length; i++) if (cs[i][1] < cs[i - 1][1] - 0.01) fail(`the card's opacity went back while fading in: ${cs.map(([, o]) => o).join(" ")}`);

    // Let the beat finish, and read the seam after it: the layer goes, the text comes back, and the block's box is the
    // animation's own 100% value — to `auto`, it does not snap to a different height when the animation is removed.
    const seam = await page.evaluate(async () => {
        const { pre, heightAnim } = window.__seek;
        heightAnim.finish();
        const dur = Number(heightAnim.effect.getTiming().duration);
        await new Promise((r) => setTimeout(r, dur + 160));   // the layer's own removal timer is dur + 60
        return {
            layer: !!document.querySelector(".code-morph"),
            hidden: getComputedStyle(pre.querySelector("code")).visibility,
            h: pre.getBoundingClientRect().height,
        };
    });
    if (seam.layer) fail("the flying layer was still on the page after the beat");
    if (seam.hidden === "hidden") fail("the code text stayed hidden after the layer left");
    if (Math.abs(seam.h - hs[hs.length - 1]) > 1) fail(`the block's height moved after the beat (${Math.round(hs[hs.length - 1])} → ${Math.round(seam.h)})`);
    await shot("settled");

    // Answering sends the card away over the same beat: its exit animation is paused at birth too, so its middle is read in
    // the tick that finds it rather than waited for, and it is gone from the page once its own timer has run.
    await tile.locator(".code-morph-approve").click();
    await page.waitForFunction(() => {
        const card = document.querySelector(".gl-frame .astep-approve");
        const a = card?.getAnimations().find((x) => x.animationName === "chat-ask-leave");
        if (!a) return false;
        const dur = Number(a.effect.getTiming().duration);
        a.pause(); a.currentTime = dur / 2;
        window.__exit = +parseFloat(getComputedStyle(card).opacity).toFixed(3);
        a.finish();
        return true;
    });
    const mid = await page.evaluate(() => window.__exit);
    if (!(mid > 0 && mid < 1)) fail(`the card was not mid-fade half way through its exit (${mid})`);
    await page.waitForTimeout(400);
    if (await tile.locator(".astep-approve").count()) fail("the card was still on the page after its exit");
    await shot("answered");

    // Under reduced motion nothing flies: the block simply appears. The paused-card rule is harmless here — no layer is made.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await tile.locator(".code-morph-run").click();      // Again → packed
    await tile.locator(".code-morph-run").click();      // Run
    await page.waitForTimeout(40);
    if (await tile.locator(".code-morph").count()) fail("characters flew under reduced motion");
    await page.emulateMedia({ reducedMotion: "no-preference" });
};
