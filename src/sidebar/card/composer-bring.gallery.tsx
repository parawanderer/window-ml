// composer-bring.gallery.tsx — the HUD composer on its "bring a session here" list, in a box as tall as the shell would make the card (the content's height, capped to a viewport), to see that the list is the only thing that scrolls.

import { h, render } from "preact";
import type { GalleryEntry, MountedEntry } from "../../gallery/gallery-entry";
import { ComposerCard } from "./card-composer";
import { cardContentHeight } from "./card-fit";
import { composerOpen } from "./card-state";
import { installServices, services } from "../services";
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

/** Eight sessions, past the count where the list gets its search box. */
const MANY: Bringable[] = [...ROWS,
    { hash: "f6", title: "Read the release notes", url: "https://docs.example.net/releases", lastTs: 1799400000000, held: false },
    { hash: "g7", title: "Compare shipping costs", url: "https://shop.example.com/shipping", lastTs: 1799300000000, held: false },
    { hash: "h8", title: "Draft a reply to the support ticket", url: "https://help.example.org/tickets/9", lastTs: 1799200000000, held: false },
];

/** What the stand-in worker answers for a session: the running one queues, "Fill in the expense form" is refused, the rest move here. */
const QUEUED = "The session is running: it moves to this tab when its current step ends.";
const REFUSED = "That session's page could not be opened here.";

/**
 * The live variant: the real composer on its task input, over a stand-in worker that keeps a list of sessions. Bringing
 * one takes it off the list and closes the card, as in the HUD; the box then offers to open the composer again.
 */
function mountLive(el: HTMLElement): MountedEntry {
    const prev = services();
    // The examples' ages, kept, against the real clock the live list reads.
    const fresh = (): Bringable[] => MANY.map((r) => ({ ...r, lastTs: Date.now() - (NOW - r.lastTs) }));
    let rows = fresh();
    const box = document.createElement("div");
    box.style.cssText = "width:100%;max-width:520px;max-height:420px;display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--border);border-radius:12px;background:var(--bg);";
    const log = document.createElement("div");
    log.style.cssText = "margin-top:8px;font-size:12px;color:var(--fg-faint);min-height:1.4em;";
    el.append(box, log);
    const say = (t: string): void => { log.textContent = t; };
    installServices({
        ...prev,
        bringable: async () => rows,
        bringHere: async (hash) => {
            await new Promise((r) => setTimeout(r, 450));
            const s = rows.find((r) => r.hash === hash);
            if (!s) return { error: "That session is gone." };
            if (s.title === "Fill in the expense form") { say(`Refused: ${s.title}`); return { error: REFUSED }; }
            rows = rows.filter((r) => r.hash !== hash);
            say(s.running ? `Queued: ${s.title} (it moves when its step ends)` : `Brought here: ${s.title}`);
            return s.running ? { ok: true, queued: QUEUED } : { ok: true };
        },
    });
    const open = (): void => {
        render(null, box);
        box.textContent = "";   // the "open again" button, which is not Preact's
        composerOpen.value = true;
        render(h(ComposerCard, { bring: undefined }), box);
    };
    const reopen = (): void => {
        render(null, box);
        box.innerHTML = "";
        const b = document.createElement("button");
        b.type = "button"; b.className = "card-bring-back gl-reopen"; b.style.margin = "12px";
        b.textContent = rows.length ? `The card closed. Open the composer again (${rows.length} sessions left)` : "The card closed. Every session was brought here: reset the list";
        b.onclick = () => { if (!rows.length) rows = fresh(); say(""); open(); };
        box.appendChild(b);
    };
    open();
    // Subscribed after opening: a subscription is called at once with the current value.
    const off = composerOpen.subscribe((v) => { if (!v && box.isConnected) queueMicrotask(reopen); });
    return {
        update: () => { rows = fresh(); say(""); open(); },
        destroy: () => { off(); render(null, box); installServices(prev); box.remove(); log.remove(); composerOpen.value = false; },
    };
}

/** The entry's props: the viewport height the shell would cap the card to; `many` lists eight sessions (with the search box), searched for `query`. */
interface Props { viewport: number; many?: boolean; query?: string }

function mount(el: HTMLElement, initial: unknown): MountedEntry {
    const box = document.createElement("div");
    box.style.cssText = "width:100%;max-width:520px;overflow:hidden;border:1px solid var(--border);border-radius:12px;background:var(--bg);";
    el.appendChild(box);
    let raf = 0;
    const draw = (p: Props): void => {
        cancelAnimationFrame(raf);
        box.style.height = "";
        render(null, box);   // a fresh mount, so a variant's query is the box's starting text
        render(h(ComposerCard, { bring: { rows: p.many ? MANY : ROWS, now: NOW, query: p.query } }), box);
        // As the shell does: the content's height plus its slack, capped to the viewport.
        raf = requestAnimationFrame(() => raf = requestAnimationFrame(() => {
            const app = box.querySelector(".card-app") as HTMLElement | null;
            if (app) box.style.height = `${Math.min(Math.ceil(cardContentHeight(app)) + 6, p.viewport)}px`;
        }));
    };
    draw(initial as Props);
    return { update: (p) => draw(p as Props), destroy: () => { cancelAnimationFrame(raf); render(null, box); box.remove(); } };
}

/** The entries: natural height, capped to a short viewport, and the live one. */
export const gallery: GalleryEntry[] = [{
    id: "composer-bring",
    title: "Composer, bring a session here",
    summary: "The HUD composer on its bring list, in a box as tall as the shell would make the card (capped to a viewport).",
    groups: ["card"],
    props: { viewport: 2000 },
    variants: { natural: { viewport: 2000 }, "capped to 260px": { viewport: 260 }, "capped to 200px": { viewport: 200 },
        "eight, searchable": { viewport: 2000, many: true }, "eight, capped to 260px": { viewport: 260, many: true },
        "searched for shop": { viewport: 2000, many: true, query: "shop" } },
    notes: "The box mimics the shell: height = `min(cardContentHeight + 6, viewport)`. Capped, only the list scrolls; the header's tabs (New task, Move session) stay put. Past five sessions a search box sits above the list and stays put while it scrolls.",
    mount,
}, {
    id: "composer-bring-live",
    title: "Composer, bring a session here (live)",
    summary: "The real HUD composer over a stand-in worker: open the bring list, search it, bring a session, go back.",
    groups: ["card"],
    props: {},
    notes: "Click \"Move session\" in the header, type in the search box (Enter brings the first match, Escape clears), and pick a row. The stand-in worker answers after about half a second: \"Watch the build log\" is running, so its move is queued and the card closes after 2.5 s; \"Fill in the expense form\" is refused; any other is brought here and leaves the list. The line under the card says what the worker did. Each session brought shortens the list, and the box goes away at five.",
    mount: (el) => mountLive(el),
}];
