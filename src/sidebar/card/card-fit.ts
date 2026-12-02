// card-fit.ts — how tall the HUD card's content naturally is, and when to measure it again: the numbers the shell fits the card to.

/** The attribute that marks an inner scroller whose CLIPPED part still counts as content. */
export const FIT_SCROLLER = "data-fit-scroller";

/**
 * The natural height of the card's content, in px: the sum of `.card-app`'s children, where `.card-body` counts its own
 * children plus padding and border (never its clientHeight, which a user drag inflates) and any descendant marked
 * `data-fit-scroller` adds the part it clips (`scrollHeight - clientHeight`), so a list that scrolls only because the
 * card was capped still reports its full height and the card can grow back. No +slack: the caller adds it.
 * @param app the `.card-app` element
 */
export function cardContentHeight(app: HTMLElement): number {
    let h = 0;
    for (const c of Array.from(app.children) as HTMLElement[]) {
        if (c.classList.contains("card-body")) {
            const cs = getComputedStyle(c);
            let inner = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom) + parseFloat(cs.borderTopWidth || "0") + parseFloat(cs.borderBottomWidth || "0");
            for (const kid of Array.from(c.children) as HTMLElement[]) {
                const ks = getComputedStyle(kid);
                inner += kid.scrollHeight + parseFloat(ks.marginTop) + parseFloat(ks.marginBottom);
            }
            for (const s of Array.from(c.querySelectorAll<HTMLElement>(`[${FIT_SCROLLER}]`))) inner += Math.max(0, s.scrollHeight - s.clientHeight);
            h += inner;
        } else h += c.offsetHeight;   // offsetHeight (NOT scrollHeight) so head/foot BORDERS count
    }
    return h;
}

/**
 * Calls `onChange` (coalesced to one per frame) when the card's content changes size without the body resizing: a child
 * of `.card-app` or `.card-body` added or removed, or one of the body's children resized. The iframe body is
 * height-pinned by the shell, so growth inside never fires a ResizeObserver on it. Watches direct children only
 * (`childList`, not the subtree): the expanded card streams a transcript and a per-mutation layout read would be costly.
 * @param app the `.card-app` element
 * @param onChange re-measure
 * @returns a function that stops watching
 */
export function watchCardContent(app: HTMLElement, onChange: () => void): () => void {
    let raf = 0;
    const schedule = (): void => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; onChange(); }); };
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    const mo = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => { observeKids(); schedule(); });
    const body = (): HTMLElement | null => app.querySelector(":scope > .card-body");
    let watchedBody: HTMLElement | null = null;
    const observeKids = (): void => {
        const b = body();
        if (b !== watchedBody) { watchedBody = b; if (b) mo?.observe(b, { childList: true }); }
        ro?.disconnect();
        if (b) for (const k of Array.from(b.children)) ro?.observe(k);
        for (const k of Array.from(app.children)) ro?.observe(k);
    };
    mo?.observe(app, { childList: true });
    observeKids();
    return () => { mo?.disconnect(); ro?.disconnect(); if (raf) cancelAnimationFrame(raf); };
}
