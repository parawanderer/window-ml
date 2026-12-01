// page-chip.tsx — THE PAGE A RUN IS WORKING ON, as a chip: its host, and a click that brings that tab forward.
//
// Its own module because both halves of the page draw it — a row in the session list and the header of the session
// itself — and having it live in one of them made the other import from its sibling, which is how the list and the
// pane came to depend on each other in a circle.

import type { SessionSummary } from "../session/session-host";
import { cursorTipOn } from "../sidebar/ui-kit";

/** A page's host, which is what tells two of someone's tabs apart in one line. Falls back to the whole string,
 *  because a runtime's `page.url` is untrusted input and may not parse. */
function hostOf(url: string): string {
    try { return new URL(url).host || url; } catch { return url; }
}

/**
 * THE TAB A RUN IS DRIVING, said wherever that run is listed or opened.
 *
 * A session on this page can be one of several the agent owns at once, and until now nothing said which: the header
 * read `Work laptop · qwen3:32b`, which names the machine and the model and not the document being acted on. The
 * host is the part that identifies it; the title and the full URL ride the tip, because a URL is long and this sits
 * in a row that already ellipsizes.
 *
 * It is NOT a link. Opening the URL would make a second tab showing the same document, which is precisely not the
 * tab the run holds, and there is no command in the contract for putting an existing one in front.
 */
export function PageChip({ page, onShow }: { page: NonNullable<SessionSummary["page"]>; onShow?: () => void }) {
    const tip = <span><b>{page.title || "the page this run is on"}</b><br />{page.url}{onShow ? <><br /><i>Click to bring that tab to the front.</i></> : null}</span>;
    // WHERE THIS DEVICE CAN ACT ON IT, the chip is the way to the tab. Where it cannot — a runtime on somebody
    // else's machine — it stays what it was: the name of the document, and nothing that pretends to reach it.
    return onShow
        ? <button class="chat-page chat-page-go" data-inline-target {...cursorTipOn(tip)} onClick={onShow}>{hostOf(page.url)}</button>
        : <span class="chat-page" {...cursorTipOn(tip)}>{hostOf(page.url)}</span>;
}

/** The busy chip: the whole sentence is its text and accessible name; a narrow screen draws only `data-short` in its place (chat.css). */
function WaitNote({ what }: { what: string }) {
    return <span class="chat-pagepick chat-pagepick-wait" role="status" aria-label={`page: ${what} · picking a tab waits for the turn to end`} data-short={`page: ${what} · after this turn`}><span class="chat-pagepick-long">page: {what} · picking a tab waits for the turn to end</span></span>;
}

/**
 * THE PAGE A SESSION'S NEXT TURN WORKS ON, beside send (TABLESS_RUN.md, "Resuming with no page"). On a run with a tab it
 * is that tab's title, read-only: the header's {@link PageChip} is the way to it. On a run with none it reads
 * `page: none ▾` and opens the form that attaches the run to a tab (`onPick`); without that the next message runs with
 * no page. Between turns only: a run that is going says it waits for the turn to end, because the move is made between
 * turns. A device that may not resume the session gets the words and no picker.
 * @param page the session's page, if the runtime said one
 * @param busy the run's turn is going (running, or waiting on an approval)
 * @param onPick open the attach form; absent where this device may not resume the session
 * @param detachTab the runtime can detach a run from its tab (`capabilities.detachTab`): a run WITH a tab opens the form too, whose "No tab" row detaches it
 * @gallery {"page":{"url":"https://fares.example/search","title":"Fare search","tabId":7},"busy":false}
 * @gallery {"busy":true,"onPick":"fn"}
 * @gallery {"page":{"url":"https://fares.example/search","title":"Fare search","tabId":7},"busy":false,"onPick":"fn","detachTab":true}
 */
export function PagePick({ page, busy, onPick, detachTab }: { page?: SessionSummary["page"]; busy: boolean; onPick?: () => void; detachTab?: boolean }) {
    if (page?.tabId != null && detachTab && onPick) {
        // A run on a tab, on a runtime that can detach it: the chip opens the picker, whose "No tab" row detaches it. Between turns only.
        const label = page.title || hostOf(page.url);
        if (busy) return <WaitNote what={label} />;
        return <button class="chat-pagepick chat-pagepick-go" aria-label="Pick a tab for this session, or no tab" {...cursorTipOn("Pick another tab for the next turn, or none.")} onClick={onPick}>{label} ▾</button>;
    }
    if (page?.tabId != null) {
        // No tip: the session head's `PageChip` names this page and carries its URL, and a span whose only extra words
        // ride a tip says nothing on a phone (tests/e2e/touch-probe.mjs).
        return <span class="chat-pagepick">{page.title || hostOf(page.url)}</span>;
    }
    // The tip only restates "page: none" (`data-tip-ok`, touch-probe.mjs).
    if (!onPick) return <span class="chat-pagepick" data-tip-ok {...cursorTipOn("This run has no page. Its next turn runs with none.")}>page: none</span>;
    // Said, not only tipped: a disabled button gets no pointer events, so its tip would never show.
    if (busy) return <WaitNote what="none" />;
    return <button class="chat-pagepick chat-pagepick-go" aria-label="Pick a tab for this session" {...cursorTipOn("The next turn runs with no page. Pick a tab for it.")} onClick={onPick}>page: none ▾</button>;
}
