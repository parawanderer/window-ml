// user-text.tsx — WHAT YOU SENT: the images as tiles under your message (`SentImages`), and the text folded when it is long: a pasted log, a stack trace, a whole file dropped into a prompt
// would otherwise push the reply a few screens down and bury the conversation under it. The first lines stay, fading
// out, and a button says how to see the rest. Shared by every surface that draws a user message (the chat page and the
// phone app's transcript through `MessageTurn` and `UserBubble`, and the sidebar), so a prompt folds the same everywhere.
//
// It folds by the DRAWN height, measured, not by a character count: forty short lines and one long paragraph are both
// long, and whether a line wraps depends on the width it is drawn at, which a count cannot know.

import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { IconChevron, IconCheck, IconCompose, IconCopy, IconFile, IconInfo } from "../icons";
import { clearHighlight, ClickableImg, cursorTipOn, cursorTipPlain, highlightEl, openCtxMenu } from "../ui-kit";
import { useCopy } from "../copy-hash";
import type { ElementContext } from "../../contract";
import type { PromptContext } from "../../contract/contract-run";
import { fileSentTip, fileSummary } from "../../attached-files";
import { truncate } from "../format";
import { useJustArrived } from "./history-paint";
import { FileScanButton, type FileScanView } from "./turn-scan-ui";
import { API_KEY_MARK, sentAsIsNames, splitCuts } from "./turn-scan";
import { services } from "../services";
import { secretAsked } from "../settings/secret-asked";
import type { ComponentChildren } from "preact";

/** How tall a message may be before it folds, in lines of its own text. Past this it shows `FOLD_LINES` and fades. */
const FOLD_LINES = 8;
/** Folding a message only a line or two over the limit hides almost nothing and costs a click: it has to be clearly longer. */
const FOLD_SLACK_LINES = 3;

/** A user message's text, folded past `FOLD_LINES` lines with a button to open it; short messages are drawn as they are. */
/** YOUR MESSAGE ARRIVING: what you sent, wrapped so the reading view can grow it up from the composer (chat.css,
 *  `.msg-arrive`) instead of cutting the transcript up by its height in one frame. Only a message that landed while
 *  you watched (`useJustArrived`); history is drawn bare.
 *  @gallery none it draws only its children; the growth is motion over 300ms, checked with the frames recorder (skill: frames) */
export function ArrivingMsg({ ts, children }: { ts: number | undefined; children: ComponentChildren }) {
    const fresh = useJustArrived(ts);
    // `growing` comes off when the wrapper's own animation ends: the layout it needs while growing (chat.css says
    // why) must not outlive it, and CSS cannot scope a rule to a running animation.
    const [growing, setGrowing] = useState(fresh);
    if (!fresh) return <>{children}</>;
    const done = (e: AnimationEvent): void => { if (e.target === e.currentTarget) setGrowing(false); };
    return <div class={`msg-arrive${growing ? " growing" : ""}`} onAnimationEnd={done}>{children}</div>;
}

/** A person's message text in the transcript: long text collapsed with a toggle, and with `marks` each cut the worker's
 *  scrub recorded (`cuts`) drawn as a redaction pill. A `[REDACTED:<NAME>]` with no recorded cut, a page's or one typed,
 *  draws as written (`splitCuts`).
 *  @group sidebar/transcript
 *  @gallery a recorded cut {"text":"log in with [REDACTED:PLUG_PASSWORD] please","marks":true,"cuts":[[12,"PLUG_PASSWORD"]]} */
export function UserText({ text, marks, cuts }: { text: string; /** draw the recorded cuts as pills: the rendered view, never the raw one (what the model saw stays as it is) */ marks?: boolean; /** the turn's `display.cuts`, over `text` */ cuts?: unknown }) {
    const el = useRef<HTMLDivElement>(null);
    const [long, setLong] = useState(false);
    const [open, setOpen] = useState(false);
    useLayoutEffect(() => {
        const node = el.current;
        if (!node) return;
        const measure = () => {
            const line = parseFloat(getComputedStyle(node).lineHeight) || 20;
            setLong(node.scrollHeight > line * (FOLD_LINES + FOLD_SLACK_LINES));
        };
        measure();
        // The width decides the wrapping: a phone rotated, a panel dragged wider.
        const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
        ro?.observe(node);
        return () => ro?.disconnect();
    }, [text]);
    const folded = long && !open;
    const wrap = useRef<HTMLDivElement>(null);
    // OPENED, a long message is a scroll box of bounded height (`.utext.opened`) and not its whole length: a pasted
    // log opened in full is the screens of transcript the fold was there to save, and the button that closes it again
    // would be at the end of them. CLOSING puts the box back at its first line, which is what a fold shows (an
    // `overflow: hidden` box keeps its scroll offset, so it would fold onto the middle), and brings the message back
    // into view if its top had scrolled away while it was open.
    const toggle = (): void => {
        if (!open) { setOpen(true); return; }
        setOpen(false);
        if (el.current) el.current.scrollTop = 0;
        // The whole bubble, its header included, and not only the text; `nearest` does nothing to one already in view,
        // whichever scroller it is drawn in.
        requestAnimationFrame(() => (wrap.current?.closest(".msg") ?? wrap.current)?.scrollIntoView({ block: "nearest" }));
    };
    return (
        <div class={`utext-wrap${long ? " long" : ""}`} ref={wrap}>
            <div ref={el} class={`utext${folded ? " folded" : long && open ? " opened" : ""}`} style={folded ? `--fold-lines:${FOLD_LINES}` : undefined}>{marks && cuts ? splitCuts(text, cuts).map((p, i) => ("mark" in p ? <RedactedMark key={i} name={p.mark} /> : p.text)) : text}</div>
            {long ? (
                // Gemini's control: a round chevron at the text's bottom right, over the fade it explains. Named for a
                // screen reader and a keyboard, since the glyph alone says nothing to either.
                <button type="button" class={`utext-more${open ? " open" : ""}`} aria-expanded={open}
                    aria-label={open ? "Show less of this message" : "Show all of this message"} onClick={toggle}>
                    <IconChevron />
                </button>
            ) : null}
        </div>
    );
}

/** The hover line of a redaction pill (SECRET_HANDLES.md, "Where the scrub cut"), with its last sentence for a surface
 *  that can open Secrets or for one that cannot. */
export function redactedTip(name: string, canOpen: boolean): string {
    return `A secret was stripped here: the value of \`${name}\`. The model saw only this placeholder. ${canOpen ? "Click to open it in Secrets." : "Secrets are managed in the extension's Settings."}`;
}

/**
 * WHERE THE SCRUB CUT A REGISTERED SECRET: a small inline pill naming it, drawn in place of the `[REDACTED:<NAME>]` the
 * worker put there before the model read the text, and ONLY where the worker recorded that cut (`splitCuts`). Names only;
 * the value was never in the text. A click opens Settings at Secrets on that name where this surface can open Settings
 * (`services().openAddress`); elsewhere (the phone, the web build, a hub client) and for the extension's own API key it
 * is the hover line alone.
 * @param name the registry entry's name
 * @group sidebar/transcript
 * @gallery {"name": "PLUG_PASSWORD"}
 * @gallery hover only (the extension's own key) {"name": "window-ml-api-key"}
 */
export function RedactedMark({ name }: { name: string }) {
    const openAddress = name === API_KEY_MARK ? null : services().openAddress;
    const open = openAddress ? (): void => { secretAsked.value = name; openAddress({ tab: "advanced", section: "secrets" }); } : null;
    const tip = cursorTipPlain(redactedTip(name, !!open));
    if (!open) return <span class="utext-mark" role="img" aria-label={`Stripped secret ${name}`} tabIndex={0} {...tip}>{name}</span>;
    return <button type="button" class="utext-mark utext-mark-open" aria-label={`Stripped secret ${name}`} onClick={open} {...tip}>{name}</button>;
}

/**
 * THE QUIET LINE UNDER A MESSAGE whose registered values the person sent as they were: their names, nothing else. The
 * model read those values; the line says it was on purpose.
 * @param names the names, from the turn's `display.asIs`
 * @group sidebar/transcript
 * @gallery {"names": ["PLUG_PASSWORD", "window-ml-api-key"]}
 */
export function SentAsIs({ names }: { names?: readonly string[] | null }) {
    const list = sentAsIsNames(names);
    if (!list.length) return null;
    return <div class="sent-asis" {...cursorTipOn("You chose to send these registered values as they were. The model read them.")}>Sent as is: {list.join(", ")}</div>;
}

/**
 * The images sent with a message, as square TILES under its bubble rather than inside it (the way a messaging app
 * shows photos you sent): each cropped to fill its tile, opened full size on a click. Outside the bubble, the bubble
 * holds only the text, so a long one folds by its own height and nothing is drawn over the pictures.
 */
export function SentImages({ images }: { images?: readonly string[] | null }) {
    if (!images?.length) return null;
    return <div class="sent-tiles">{images.map((src, i) => <ClickableImg key={i} src={src} alt={`Image ${i + 1} you sent`} />)}</div>;
}

/** How long a finger rests on a message before its menu opens. Long enough not to fire while scrolling past it. */
const HOLD_MS = 450;
/** Why Edit is offered but does nothing yet. Shown as its tooltip, and as the reason the menu item is dimmed. */
const EDIT_SOON = "Editing a message you have sent is not built yet.";

/**
 * WHAT YOU CAN DO WITH A MESSAGE YOU SENT: copy it, and — later — edit it and ask again from there.
 *
 * Two surfaces, one set of actions. With a pointer they are buttons in the bubble's corner, shown on hover, because
 * a message that always carries two controls is a message with furniture on it. With a finger there is no hover, so
 * the same two arrive as a menu on a long press, which is where a phone puts them.
 *
 * COPY WORKS. Edit is the placeholder: it is drawn, dimmed, and says why, because a control that silently does
 * nothing teaches people the app is broken, and a missing one teaches them the feature will never exist.
 */
export function UserActions({ text, editable = true }: { text: string; /** false: no one wrote it (a task's result), so no Edit */ editable?: boolean }) {
    const { copied, copy } = useCopy();
    const items = [
        { label: copied ? "Copied" : "Copy", icon: <IconCopy />, run: () => copy(text) },
        ...(editable ? [{ label: "Edit", icon: <IconCompose />, disabled: true, run: () => {} }] : []),
    ];
    // A long press, by hand: `contextmenu` does not fire consistently over text on a phone, where the platform wants
    // to start a selection instead. The timer is dropped the moment the finger moves, so scrolling past a message
    // never opens anything.
    const held = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const stop = () => clearTimeout(held.current);
    const start = (e: PointerEvent) => {
        if (e.pointerType === "mouse") return;
        const { clientX: x, clientY: y } = e;
        held.current = setTimeout(() => openCtxMenu({ clientX: x, clientY: y, preventDefault: () => {} } as MouseEvent, items), HOLD_MS);
    };
    return (
        <span class="umsg-acts" onPointerDown={start} onPointerMove={stop} onPointerUp={stop} onPointerCancel={stop}
            onContextMenu={(e: MouseEvent) => { e.preventDefault(); openCtxMenu(e, items); }}>
            <button type="button" class="icon-btn" aria-label="Copy this message" {...cursorTipOn("Copy")} onClick={() => copy(text)}>
                {copied ? <IconCheck /> : <IconCopy />}
            </button>
            {editable ? <button type="button" class="icon-btn off" aria-label="Edit this message" aria-disabled="true" {...cursorTipPlain(EDIT_SOON)}>
                <IconCompose />
            </button> : null}
        </span>
    );
}

// The right-click "ask about this" reference pill: a chip naming the resolved container (role + the leaf you
// clicked). Hovering it BOXES that container on the live page (reuses the hover-highlight), so you see exactly
// what context is captured before sending. Removable in the composer (`onRemove`); read-only under a sent message.
export function ElementPill({ ctx, onRemove }: { ctx: ElementContext; onRemove?: () => void }) {
    const label = ctx.anchorText ? `${ctx.role || "element"} · "${truncate(ctx.anchorText, 30)}"` : (ctx.role || "element");
    // The panel's tip, not the browser's `title`: what was captured (its first lines) and the selector it is scoped by.
    // Its leave handler is composed with the highlight's, since a prop after a spread replaces it.
    const lines = (ctx.text || "").split("\n").map((l) => l.trim()).filter(Boolean);
    const tip = cursorTipOn(
        <div class="el-tip">
            <div><b>{ctx.role || "element"}</b> <code>{ctx.selector}</code></div>
            {lines.length ? <div class="el-tip-text">{lines.slice(0, 6).map((l, i) => <div key={i}>{truncate(l, 80)}</div>)}{lines.length > 6 ? <div>…</div> : null}</div> : null}
        </div>);
    return (
        <div class="el-pill" {...tip} onPointerEnter={() => highlightEl(ctx.selector)} onPointerLeave={() => { tip.onPointerLeave(); clearHighlight(); }}>
            <span class="el-pill-ic" aria-hidden="true">📌</span>
            <span class="el-pill-txt">{label}</span>
            {onRemove ? <button class="el-pill-x" onClick={onRemove} aria-label="Remove element context" title="Remove">×</button> : null}
        </div>
    );
}

/**
 * A FILE ATTACHED TO A MESSAGE, as a chip: its name and a summary ("server.log · text, 412 lines"), then either an
 * info icon whose tip says how it went ("Sent to the model in full."), or, in the composer, a reason it will not be
 * sent (drawn in the warning colour, the file left out of the send) and an × to take it out.
 * @param summary the chip's text, name first
 * @param tip what the info icon says; absent in the composer
 * @param refusal why this file is refused, when it is
 * @param onRemove the × (the composer's chip only)
 * @param scan the registered values the scan found in the file, with the control to send them as is (the composer's chip only)
 * @gallery {"summary": "server.log · text, 412 lines", "tip": "Sent to the model in full."}
 * @gallery scanned {"summary": "notes.txt · text, 12 lines", "scan": {"count": 2, "names": ["PLUG_PASSWORD"], "on": false, "onToggle": null}}
 * @gallery scanned-as-is {"summary": "notes.txt · text, 12 lines", "scan": {"count": 1, "names": ["PLUG_PASSWORD"], "on": true, "onToggle": null}, "onRemove": null}
 * @group sidebar/transcript
 */
export function FilePill({ summary, tip, refusal, onRemove, scan }: { summary: string; tip?: string; refusal?: string | null; onRemove?: () => void; /** registered values found in it: a count, with "send as is" (the composer's chip only) */ scan?: FileScanView | null }) {
    return (
        <span class={`el-pill file-pill${refusal ? " refused" : ""}`}>
            <span class="el-pill-ic" aria-hidden="true"><IconFile /></span>
            {/* A refused file shows its reason INSTEAD of its summary: the reason names the file already. */}
            <span class="el-pill-txt">{refusal || summary}</span>
            {scan && !refusal ? <FileScanButton scan={scan} /> : null}
            {tip ? <span class="file-pill-info" role="img" aria-label={tip} tabIndex={0} {...cursorTipPlain(tip)}><IconInfo /></span> : null}
            {onRemove ? <button type="button" class="el-pill-x" onClick={onRemove} aria-label={`Remove ${summary.split(" · ")[0]}`} {...cursorTipOn("Remove")}>×</button> : null}
        </span>
    );
}

/** What was ATTACHED to a sent message as context rather than typed (a right-clicked element), as chips under its
 *  images: the rendered half of a message whose model-facing text had it folded in (`PromptDisplay`).
 *  @group sidebar/transcript
 *  @gallery {"context": [{"kind": "file", "file": {"name": "server.log", "type": "text/plain", "bytes": 4210, "lines": 61}}]} */
export function SentContext({ context }: { context?: readonly PromptContext[] | null }) {
    if (!context?.length) return null;
    return (
        <div class="sent-ctx">
            {context.map((c, i) => c.kind === "element" ? <ElementPill key={i} ctx={c.element} />
                : c.kind === "file" ? <FilePill key={i} summary={fileSummary(c.file)} tip={fileSentTip(c.file)} /> : null)}
        </div>
    );
}

/** The RENDERED ⇄ RAW switch: a view drawn for a person, or exactly what the model sent or got. One control for a tool
 *  step's In/Out and a user message whose text had context folded in, so "raw" means the same thing everywhere. */
export function RawToggle({ raw, onRaw, tips, disabled }: { raw: boolean; onRaw: (raw: boolean) => void; tips: { rendered: string; raw: string }; disabled?: boolean }) {
    return (
        <div class={`rr-toggle${disabled ? " reserved" : ""}`}>
            <span class="tt"><button class={raw ? "" : "on"} disabled={disabled} onClick={() => onRaw(false)}>rendered</button><span class="tt-pop left" role="tooltip">{tips.rendered}</span></span>
            <span class="tt"><button class={raw ? "on" : ""} disabled={disabled} onClick={() => onRaw(true)}>raw</button><span class="tt-pop left" role="tooltip">{tips.raw}</span></span>
        </div>
    );
}

/** What the two halves of a user message's switch say. */
export const PROMPT_RAW_TIPS = { rendered: "What you wrote, and what you attached.", raw: "Exactly what the model got, with everything folded into your message." };
