// composer-bring.gallery.tsx — the HUD composer on its "bring a session here" list, in a box as tall as the shell would make the card (the content's height, capped to a viewport), to see that the list is the only thing that scrolls.

import { h, render } from "preact";
import type { GalleryEntry, MountedEntry } from "../../gallery/gallery-entry";
import { ComposerCard } from "./card-composer";
import { cardContentHeight } from "./card-fit";
import type { Bringable } from "./card-bring";

/** The five example sessions of `BringHereList`'s gallery, read against `NOW`. */
const NOW = 1800000000000;
const ROWS: Bringable[] = [
    { hash: "a1", title: "Summarise the pricing table", url: "https://shop.example.com/pricing", lastTs: 1799999400000, held: true },
    { hash: "b2", title: "Find the cheapest flight to Lisbon in March and compare the layovers across every airline listed on the results page", url: "https://flights.example.org/search?q=lis", lastTs: 1799996400000, held: false },
    { hash: "c3", title: "Extract the changelog entries", url: "https://docs.example.net/changelog", lastTs: 1799900000000, held: false },
    { hash: "d4", title: "Fill in the expense form", url: "https://shop.example.com/expenses", lastTs: 1799500000000, held: false },
    { hash: "e5", title: "Watch the build log", url: "https://ci.example.com/builds/42", lastTs: 1799999900000, held: true, running: true },
];

/** The entry's props: the viewport height the shell would cap the card to. */
interface Props { viewport: number }

function mount(el: HTMLElement, initial: unknown): MountedEntry {
    const box = document.createElement("div");
    box.style.cssText = "width:100%;max-width:520px;overflow:hidden;border:1px solid var(--border);border-radius:12px;background:var(--bg);";
    el.appendChild(box);
    let raf = 0;
    const draw = (p: Props): void => {
        cancelAnimationFrame(raf);
        box.style.height = "";
        render(h(ComposerCard, { bring: { rows: ROWS, now: NOW } }), box);
        // As the shell does: the content's height plus its slack, capped to the viewport.
        raf = requestAnimationFrame(() => raf = requestAnimationFrame(() => {
            const app = box.querySelector(".card-app") as HTMLElement | null;
            if (app) box.style.height = `${Math.min(Math.ceil(cardContentHeight(app)) + 6, p.viewport)}px`;
        }));
    };
    draw(initial as Props);
    return { update: (p) => draw(p as Props), destroy: () => { cancelAnimationFrame(raf); render(null, box); box.remove(); } };
}

/** The entry: natural height, and capped to a short viewport. */
export const gallery: GalleryEntry[] = [{
    id: "composer-bring",
    title: "Composer, bring a session here",
    summary: "The HUD composer on its bring list, in a box as tall as the shell would make the card (capped to a viewport).",
    groups: ["card"],
    props: { viewport: 2000 },
    variants: { natural: { viewport: 2000 }, "capped to 260px": { viewport: 260 }, "capped to 200px": { viewport: 200 } },
    notes: "The box mimics the shell: height = `min(cardContentHeight + 6, viewport)`. Capped, only the list scrolls and \"Back to a new task\" stays visible.",
    mount,
}];
