// Content-script shell for the debug sidebar. It hosts the app in an <iframe>
// that loads an extension page (sidebar.html) — a chrome-extension:// origin the
// host web page can't read across, so the app may safely hold secrets (unlike a
// shadow-root panel injected into the page DOM, which the page can walk into).
//
// This shell owns the slide-out container, tab, and resize handle, and relays the page's
// `__mlDebug` stream (from injected.js, main world) into the iframe AND up to the background
// (for the DevTools panel). Config `debugMode` picks the surface: `overlay` mounts this
// shell; `devtools` attaches the forwarder only (no overlay drawn) and — since there's no
// iframe app to hand back the `__mlSidebar:"ready"` handshake — posts `ready` itself so
// injected.js goes live; `off` attaches nothing. injected.js announces `hello` when it loads
// and we re-send the handshake on it, so a page-load race (our handshake landing before
// injected's async <script> is listening — which stranded the devtools panel on Ctrl+R)
// can't leave it un-live.
import { SB_ROOT, SB_HOST, SB_TAB, SB_FRAME, SB_LIGHTBOX, SB_LIGHTBOX_X, SB_HIGHLIGHT, SB_CARD, SB_STYLE, anonymousTag } from "../ids";
import { cleanImages } from "../contract/contract-run";
import { cleanFiles, textFiles } from "../attached-files";
import { cleanAsIs } from "./transcript/turn-scan";
import { onSessionDone, relaySessionToPage } from "./shell-session-relay";
import { stepBudget } from "../agent/step-budget";
import { resolveContextContainer, domToContext, queryAll, viewportRect, setClosedRootReader } from "../dom/dom";   // the content script sees the page DOM
import type { ElementContext } from "../contract/contract-run";
import type { DebugMode } from "../contract/contract-config";
import { eventSession, pageMayWrite, withoutPageCuts, type WorkerClaim } from "../event-admission";
import { answerShotRects, pageShotGate, clickHideGate, sheetText, fromWorker, HOST_STYLE, type ShotRoots } from "./shell-shot";
import { setHostHidden } from "../dom/host-hide";
import { topLayerKeeper, browserTopLayerDoc, browserClock } from "./shell-top-layer";
import { approvalPayload } from "../approval-key";
import { gateOpen, whenOpen, whenEverOpen, whenVisible } from "../page-gate";
import { markOwnHost } from "../page-gesture";
import { toPage, onPage, offPage, type ChannelMessage } from "../page-channel";
import { afterOwnAnimations } from "./after-animations";

const WIDTH_KEY = "ml_debug_width";
const CARD_W_KEY = "ml_card_width";   // the corner card's dragged width
const MIN_W = 280, TAB_W = 34, DEFAULT_W = 400;

// The hover-highlight box + its label. Pulled out of SHELL_CSS so the devtools-mode
// highlight-only host (which mounts NO overlay) can reuse the exact same styling.
const HIGHLIGHT_CSS = `
/* DevTools-style hover highlight — a positioned box OVER a page element (never mutating it). Sits
   below the panel (z-index) and is pointer-events:none so it can't intercept clicks. */
#${SB_HIGHLIGHT} { position: fixed; z-index: 2147482999; pointer-events: none; box-sizing: border-box;
  background: rgba(89,131,246,.28); outline: 1px solid rgba(89,131,246,.95); border-radius: 1px; }
#${SB_HIGHLIGHT} .ml-hl-label { position: absolute; top: 100%; left: 0; margin-top: 2px; padding: 1px 6px;
  background: #5983f6; color: #fff; font: 500 10px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
  border-radius: 3px; white-space: nowrap; max-width: 50vw; overflow: hidden; text-overflow: ellipsis; }
/* Approval variant: a pulsing GREEN spotlight (vs the blue hover box) so the element awaiting your
   approval is unmistakable on the page. */
#${SB_HIGHLIGHT}.ml-hl-approve { background: rgba(34, 197, 94, .26); outline: 3px solid rgba(34, 197, 94, 1);
  border-radius: 3px; animation: ml-hl-pulse 1.25s ease-in-out infinite; }
#${SB_HIGHLIGHT}.ml-hl-approve .ml-hl-label { background: #16a34a; font-size: 11px; padding: 2px 7px; }
@keyframes ml-hl-pulse { 0%, 100% { box-shadow: 0 0 0 0 rgba(34, 197, 94, .6); } 50% { box-shadow: 0 0 0 13px rgba(34, 197, 94, 0); } }
`;

// The off-mode approval CARD: a macOS-notification-style acrylic panel in the bottom-right corner,
// hosting the SAME sidebar.html iframe (so SET_APPROVAL stays unforgeable) but in the app's curated
// "card" surface. It's the ONLY thing off mode ever draws, and only while a background-hosted run has
// something to show. The iframe is transparent so the acrylic (a blurred translucent surface here in
// the shell's shadow root) shows through; the app draws its content over it. Three states drive the
// size/reveal, transitioned for a soft expand: hidden (gone) · toast (collapsed) · expanded.
/** Nothing in our roots starts a drag or a text selection. A drag's data (an image's address and file, a selection's
 *  markup) is readable by the page's own dragstart listener, which runs first, and a closed root retargets the event but
 *  not its dataTransfer (attack 17d). First in each of the shell's stylesheets. */
const NO_DRAG_CSS = `*, *::before, *::after { -webkit-user-drag: none; user-select: none; }\n`;

// Full-window image lightbox rules — shared by the overlay shadow root AND the corner-card shadow root, so an
// image click opens the lightbox in card-only modes (off / devtools) too, where the overlay isn't mounted.
const LIGHTBOX_CSS = `
#${SB_LIGHTBOX} { position: fixed; inset: 0; z-index: 2147483001; background: rgba(0,0,0,.82);
  display: flex; align-items: center; justify-content: center; padding: 28px; cursor: zoom-out; }
#${SB_LIGHTBOX} img { max-width: 100%; max-height: 100%; border-radius: 6px; box-shadow: 0 10px 50px rgba(0,0,0,.6); cursor: default; }
#${SB_LIGHTBOX_X} { position: fixed; top: 12px; right: 16px; width: 32px; height: 32px; border-radius: 7px;
  border: 1px solid rgba(255,255,255,.35); background: rgba(0,0,0,.5); color: #fff; font: 16px system-ui; cursor: pointer; }
#${SB_LIGHTBOX_X}:hover { background: rgba(0,0,0,.85); }
/* Tooltip primitive (shared with the overlay chrome) — size/typography pinned, never inherited. */
.ml-tt { position: relative; }
.ml-tt-pop {
    position: absolute; z-index: 1; background: #1f2937; color: #f3f4f6;
    border: 1px solid rgba(255,255,255,.16); border-radius: 5px; padding: 4px 7px;
    box-shadow: 0 2px 8px rgba(0,0,0,.45); opacity: 0; pointer-events: none;
    transition: opacity .12s; white-space: nowrap;
    font: 400 11px/1.35 system-ui, -apple-system, sans-serif;
    writing-mode: horizontal-tb; text-orientation: mixed; letter-spacing: normal;
    text-transform: none; font-style: normal;
}
.ml-tt:hover .ml-tt-pop { opacity: 1; }
#${SB_LIGHTBOX_X} .ml-tt-pop { top: calc(100% + 6px); right: 0; }
`;

const CARD_CSS = `
#${SB_CARD}-wrap {
  position: fixed; z-index: 2147483000;
  box-sizing: border-box; overflow: hidden; border-radius: 15px;
  background: rgba(250, 250, 252, .72);
  /* saturate() is the AMPLIFIER of page colour bleeding through — high (180%) means a yellow page tints
     the panel light/yellow. Keeping it near 100% (a touch of desaturation) makes the bleed NEUTRAL
     regardless of page colour, so a lower background opacity (more blur/translucency) no longer tints.
     Tune the two independently: 'saturate' = colour-neutrality, background alpha = how much shows through. */
  -webkit-backdrop-filter: blur(30px) saturate(102%); backdrop-filter: blur(30px) saturate(102%);
  border: 1px solid rgba(0, 0, 0, .10);
  box-shadow: 0 14px 46px rgba(0, 0, 0, .26), 0 3px 10px rgba(0, 0, 0, .14);
  /* Two-layer motion: the shell morphs the CONTAINER (position + size in px — see layoutCard), the app
     fades its content (a cross-origin iframe can't be FLIP-measured). POSITION springs (a little
     overshoot) so it FLIES between corner ↔ centre ↔ a drag; SIZE decels smoothly (overshoot would clip
     content mid-bounce); BORDER-RADIUS overshoots (the liquid "squish" as it balls up into the orb);
     opacity/transform give the reveal pop. '.no-anim' = instant (during a drag). */
  transform-origin: center;
  /* left/top AND width/height MUST share the SAME timing — otherwise 'left+width' (the corner-anchored
     edge) only matches at the endpoints and WOBBLES across the pointer mid-transition, firing a spurious
     pointerleave → the hover-capsule flicker. Same bezier ⇒ left(t)+width(t) is constant ⇒ the anchored
     edge stays put the whole time. No under/overshoot on size (that dips the edge past the pointer too).
     border-radius keeps its own bouncy curve — it doesn't affect the layout box, so it can't cross a pointer. */
  transition: left .40s cubic-bezier(.3,.85,.3,1), top .40s cubic-bezier(.3,.85,.3,1),
              width .40s cubic-bezier(.3,.85,.3,1), height .40s cubic-bezier(.3,.85,.3,1),
              border-radius .44s cubic-bezier(.5,-0.3,.2,1.5),
              opacity .24s ease, transform .40s cubic-bezier(.34,1.32,.5,1);
}
/* TEXT cards (toast/expanded) do NOT transition WIDTH — an animating width reflows the assistant text
   (tall while narrow, short when wide) and the height chases it, so the card opened 2-3× too tall then
   shrank. Width snaps to final immediately → the text is laid out at its final width from frame 1 → the
   height is stable; HEIGHT still transitions (a reflow-free grow for streaming / Show-work). The reveal is
   an opacity + corner-aware slide (below), not a size morph. Orb/composer keep the liquid width morph. */
#${SB_CARD}-wrap[data-state="toast"], #${SB_CARD}-wrap[data-state="expanded"] {
  transition: left .40s cubic-bezier(.3,.85,.3,1), top .40s cubic-bezier(.3,.85,.3,1),
              height .40s cubic-bezier(.3,.85,.3,1),
              border-radius .44s cubic-bezier(.5,-0.3,.2,1.5),
              opacity .24s ease, transform .34s cubic-bezier(.34,1.2,.5,1);
}
/* MATERIALIZE: the acrylic frosts IN — backdrop blur ramps 0→full over .8s while the card fades/slides in
   (opacity/transform, above) — so a fresh HUD condenses into existence rather than popping. Driven by a
   one-shot class the shell adds on the hidden→visible transition (a backdrop-filter *transition* is
   unreliable — it needs the blur(0) frame painted first, which a same-frame mount→reveal skips). */
/* Ramp BOTH the blur AND the background alpha (transparent→opaque) over 1.1s — blur alone is barely visible
   on a 78%-opaque card (only ~22% backdrop shows), so the acrylic looked like it popped. Theme-aware (the
   bg colour differs) so the 'to' matches the resting acrylic exactly. Slower + the alpha ramp = you SEE it
   condense: sharp+see-through → frosted+solid. */
#${SB_CARD}-wrap[data-theme="dark"].ml-materialize { animation: ${SB_CARD}-frost-dark 1.1s cubic-bezier(.25,.6,.25,1) backwards; }
#${SB_CARD}-wrap[data-theme="light"].ml-materialize, #${SB_CARD}-wrap.ml-materialize:not([data-theme="dark"]) { animation: ${SB_CARD}-frost-light 1.1s cubic-bezier(.25,.6,.25,1) backwards; }
@keyframes ${SB_CARD}-frost-dark {
  from { -webkit-backdrop-filter: blur(1px) saturate(102%); backdrop-filter: blur(1px) saturate(102%); background: rgb(24 24 27 / 0%); }
  to   { -webkit-backdrop-filter: blur(30px) saturate(102%); backdrop-filter: blur(30px) saturate(102%); background: rgb(24 24 27 / 78%); }
}
@keyframes ${SB_CARD}-frost-light {
  from { -webkit-backdrop-filter: blur(1px) saturate(102%); backdrop-filter: blur(1px) saturate(102%); background: rgba(250, 250, 252, 0); }
  to   { -webkit-backdrop-filter: blur(30px) saturate(102%); backdrop-filter: blur(30px) saturate(102%); background: rgba(250, 250, 252, .72); }
}
@media (prefers-reduced-motion: reduce) { #${SB_CARD}-wrap.ml-materialize { animation: none; } }
/* NEVER animate while the POINTER is driving. A drag must track the hand 1:1; the spring is for a
   programmatic move — snapping to a corner, a state change, the reset button — where the animation IS the
   feedback that something happened. This was already applied on every drag and did nothing, because
   the .no-anim rule and the [data-state="expanded"] rule are both specificity (1,1,0): a TIE, resolved by
   source order, and the state rule is declared later. Hence !important rather than moving this below it —
   an override that depends on staying under every state rule is one a future state rule defeats again,
   silently. (No backticks in here: this whole stylesheet is a template literal.) */
#${SB_CARD}-wrap.no-anim { transition: none !important; }
/* The acrylic tracks the APP's resolved theme (set on the wrap by the shell from config.theme), NOT
   the OS — otherwise a user who forces Light while the OS is dark gets dark text on a dark acrylic. */
/* SOLID while a start card waits (card-start.tsx): no frost and no see-through, so the card's occlusion check (an
   IntersectionObserver that tracks visibility, which reads any filter or translucency on the way up as "covered") can
   tell a page drawn over the buttons from the card's own glass. */
#${SB_CARD}-wrap[data-solid="1"] { -webkit-backdrop-filter: none !important; backdrop-filter: none !important; animation: none !important; background: rgb(250 250 252) !important; }
#${SB_CARD}-wrap[data-solid="1"][data-theme="dark"] { background: rgb(24 24 27) !important; }
/* Nor any handle over the frame: Chrome reports a cross-process frame covered when anything overlaps it at all. */
#${SB_CARD}-wrap[data-solid="1"] #${SB_CARD}-resize, #${SB_CARD}-wrap[data-solid="1"] #${SB_CARD}-resize-x { display: none !important; }
#${SB_CARD}-wrap[data-theme="dark"] { background: rgb(24 24 27 / 71%); border-color: rgba(255, 255, 255, .12);
  box-shadow: 0 14px 46px rgba(0, 0, 0, .5), 0 3px 10px rgba(0, 0, 0, .34); }
/* left/top/width/height are all set in px by the shell (layoutCard). data-state drives reveal
   (opacity/transform), the orb's roundness, and the composer's deeper shadow; data-corner only places
   the resize handle. */
#${SB_CARD}-wrap { left: 20px; top: 20px; height: 84px; }
/* Reveal: fade + a small slide IN FROM the attached corner's side (right corners slide from the right, left
   from the left) — the slide is a transform, so it never reflows the text (unlike the old width morph). */
#${SB_CARD}-wrap[data-state="hidden"] { opacity: 0; pointer-events: none; transform: translateX(18px) scale(.98); }
#${SB_CARD}-wrap[data-corner$="left"][data-state="hidden"] { transform: translateX(-18px) scale(.98); }
#${SB_CARD}-wrap[data-state="orb"], #${SB_CARD}-wrap[data-state="orblabel"], #${SB_CARD}-wrap[data-state="orbprose"],
#${SB_CARD}-wrap[data-state="toast"], #${SB_CARD}-wrap[data-state="expanded"], #${SB_CARD}-wrap[data-state="composer"], #${SB_CARD}-wrap[data-state="maximized"] { opacity: 1; transform: none; }
/* MAXIMISED — a corner WINDOW (near-full-page, anchored to the card's corner, a margin left so the page
   shows through). Unlike expanded/toast it DOES transition WIDTH: the grow/shrink is the point, and its
   height is FIXED (0.9vh, not content-chased), so an animating width can't make the height overshoot. */
#${SB_CARD}-wrap[data-state="expanded"], #${SB_CARD}-wrap[data-state="maximized"] {
  transition: left .40s cubic-bezier(.3,.85,.3,1), top .40s cubic-bezier(.3,.85,.3,1),
              width .40s cubic-bezier(.3,.85,.3,1), height .40s cubic-bezier(.3,.85,.3,1),
              border-radius .44s cubic-bezier(.5,-0.3,.2,1.5),
              opacity .24s ease, transform .34s cubic-bezier(.34,1.2,.5,1);
}
/* Both pill states — the hover capsule (orblabel, spelling out the current tool) and the live-caption pill
   (orbprose, the model's between-step narration) — are the same computing stage, just stretched. Both stay
   ALIVE, wobbling their cap radii on both axes like the orb (border-radius only, so it can't move the box /
   re-trip the hover). border-radius ≈ half the height so the ends stay round. The width itself is set in px
   by the shell — for orbprose it FITS the text (up to a max, then the label ellipsizes). */
#${SB_CARD}-wrap[data-state="orblabel"], #${SB_CARD}-wrap[data-state="orbprose"] {
  border-radius: 27px; box-shadow: 0 12px 34px rgba(0, 0, 0, .30), 0 3px 10px rgba(0, 0, 0, .18);
  animation: ${SB_CARD}-jelly 2.6s ease-in-out infinite; }
@keyframes ${SB_CARD}-jelly {
  0%, 100% { border-radius: 27px 27px 27px 27px / 27px 27px 27px 27px; }
  25%      { border-radius: 33px 21px 33px 21px / 14px 27px 14px 27px; }
  50%      { border-radius: 21px 33px 21px 33px / 27px 14px 27px 14px; }
  75%      { border-radius: 31px 23px 31px 23px / 18px 27px 18px 27px; }
}
@media (prefers-reduced-motion: reduce) {
  #${SB_CARD}-wrap[data-state="orblabel"], #${SB_CARD}-wrap[data-state="orbprose"] { animation: none; } }
/* The liquid ORB — the working state balled up into a circle (the emoji tool icon lives in the iframe).
   While computing it WOBBLES like a water droplet: the border-radius morphs between organic asymmetric
   values (a 2D metaball, done on the acrylic container itself — no SVG goo filter to muddy the backdrop
   blur). The .3s delay lets the squish-in transition round it off first, then the wobble takes over. */
#${SB_CARD}-wrap[data-state="orb"] { border-radius: 50%;
  box-shadow: 0 10px 30px rgba(0, 0, 0, .30), 0 2px 8px rgba(0, 0, 0, .18);
  animation: ${SB_CARD}-droplet 3s ease-in-out .3s infinite; }
/* ONLY border-radius wobbles — NOT transform. A scale/rotate would move the orb's box out from under the
   pointer, and the hover→capsule (transform:none) snap-back would fire pointerleave → collapse → re-enter
   → a flickering oscillation. border-radius doesn't affect layout, so the hover target stays put. */
@keyframes ${SB_CARD}-droplet {
  0%,  100% { border-radius: 50% 50% 50% 50% / 50% 50% 50% 50%; }
  25%       { border-radius: 68% 32% 62% 38% / 55% 66% 34% 45%; }
  50%       { border-radius: 34% 66% 40% 60% / 64% 38% 62% 36%; }
  75%       { border-radius: 60% 40% 34% 66% / 40% 62% 38% 60%; }
}
@media (prefers-reduced-motion: reduce) { #${SB_CARD}-wrap[data-state="orb"] { animation: none; } }
#${SB_CARD}-wrap[data-state="composer"] { box-shadow: 0 24px 70px rgba(0, 0, 0, .34), 0 6px 18px rgba(0, 0, 0, .18); }
#${SB_CARD}-frame { display: block; width: 100%; height: 100%; border: 0; background: transparent; color-scheme: normal; }
/* Resize handle on the FREE edge (bottom corner → drag the top up; top corner → drag the bottom down). */
/* Same gating as the width handle below: cardH consults the dragged height ONLY for the expanded card, so
   in every other state this was a grabbable edge that did nothing. (No backticks in here - this block is a
   template literal, so one would end the string.) */
#${SB_CARD}-resize { display: none; position: absolute; left: 0; right: 0; height: 9px; cursor: ns-resize; z-index: 3; }
#${SB_CARD}-wrap[data-state="expanded"] #${SB_CARD}-resize { display: block; }
#${SB_CARD}-wrap[data-corner^="bottom"] #${SB_CARD}-resize { top: 0; }
#${SB_CARD}-wrap[data-corner^="top"] #${SB_CARD}-resize { bottom: 0; }
#${SB_CARD}-resize::after { content: ""; position: absolute; top: 3px; left: 50%; transform: translateX(-50%);
  width: 34px; height: 3px; border-radius: 2px; background: currentColor; opacity: 0; transition: opacity .15s; color: var(--fg-faint, #888); }
#${SB_CARD}-resize:hover::after { opacity: .5; }
/* The WIDTH handle, on whichever VERTICAL edge is free — the mirror of the height handle above. */
/* Hidden outside the expanded card, because that is the only state the drag DOES anything in — a handle you
   can grab that then does nothing is a worse affordance than none at all. */
#${SB_CARD}-resize-x { display: none; position: absolute; top: 0; bottom: 0; width: 9px; cursor: ew-resize; z-index: 3; }
#${SB_CARD}-wrap[data-state="expanded"] #${SB_CARD}-resize-x { display: block; }
#${SB_CARD}-wrap[data-corner$="right"] #${SB_CARD}-resize-x { left: 0; }
#${SB_CARD}-wrap[data-corner$="left"] #${SB_CARD}-resize-x { right: 0; }
#${SB_CARD}-resize-x::after { content: ""; position: absolute; left: 3px; top: 50%; transform: translateY(-50%);
  width: 3px; height: 34px; border-radius: 2px; background: currentColor; opacity: 0; transition: opacity .15s; color: var(--fg-faint, #888); }
#${SB_CARD}-wrap[data-corner$="left"] #${SB_CARD}-resize-x::after { left: auto; right: 3px; }
#${SB_CARD}-resize-x:hover::after { opacity: .5; }
#${SB_CARD}-wrap:not([data-state="expanded"]) #${SB_CARD}-resize { display: none; }
/* Right-click corner menu (drawn HERE in the shell, not the pill iframe which would clip it). */
#${SB_CARD}-menu { position: fixed; z-index: 2147483002; min-width: 150px; padding: 4px;
  background: rgba(38, 38, 44, .96); -webkit-backdrop-filter: blur(12px); backdrop-filter: blur(12px);
  border: 1px solid rgba(255,255,255,.14); border-radius: 8px; box-shadow: 0 8px 28px rgba(0,0,0,.4);
  font: 12px system-ui, -apple-system, sans-serif; color: #e7e7ea; }
#${SB_CARD}-menu button { display: flex; width: 100%; align-items: center; gap: 8px; background: transparent;
  border: none; color: inherit; text-align: left; padding: 6px 9px; border-radius: 5px; cursor: pointer; font: inherit; }
#${SB_CARD}-menu button:hover { background: rgba(255,255,255,.10); }
#${SB_CARD}-menu button .tick { width: 12px; opacity: .9; }
#${SB_CARD}-menu button.danger { color: #ff8a8a; }
#${SB_CARD}-menu button.danger:hover { background: rgba(255,90,90,.16); }
#${SB_CARD}-menu .menu-div { height: 1px; margin: 4px 6px; background: rgba(255,255,255,.12); }
#${SB_CARD}-menu .menu-head { padding: 4px 9px 5px; color: #9a9aa2; font-size: 11px; }
@media (prefers-reduced-motion: reduce) { #${SB_CARD}-wrap { transition: opacity .12s ease; } }
`;

const SHELL_CSS = `
#${SB_HOST} { position: fixed; top: 0; right: 0; height: 100vh; display: flex;
  z-index: 2147483000; transform: translateX(calc(100% - ${TAB_W}px)); transition: transform .22s ease; }
#${SB_HOST}.open { transform: translateX(0); }
#${SB_TAB} { width: ${TAB_W}px; flex: 0 0 ${TAB_W}px; cursor: pointer; border: none;
  background: #4f46e5; color: #fff; writing-mode: vertical-rl; text-orientation: mixed;
  letter-spacing: .08em; font: 600 12px system-ui, sans-serif; padding: 10px 0;
  border-radius: 6px 0 0 6px; align-self: center; height: 150px; box-shadow: -2px 0 8px rgba(0,0,0,.35); }
#${SB_TAB}:hover { background: #6366f1; }
#ml-sb-body { position: relative; flex: 1; min-width: 0; height: 100%; box-shadow: -4px 0 20px rgba(0,0,0,.4); }
#ml-sb-resize { position: absolute; left: -3px; top: 0; width: 7px; height: 100%; cursor: ew-resize; z-index: 1; }
#ml-sb-resize:hover, #ml-sb-resize.drag { background: #6366f1; opacity: .5; }
#${SB_FRAME} { display: block; width: 100%; height: 100%; border: 0; }
/* Full-window image lightbox (a sibling of the panel, so no transformed
   ancestor — position:fixed maps to the whole viewport). */
${LIGHTBOX_CSS}
${HIGHLIGHT_CSS}
/* The tooltip primitive (.ml-tt / .ml-tt-pop) is defined in LIGHTBOX_CSS (shared with the card shadow).
   These are the position-specific overrides for the overlay's own chrome — the tab sits at the panel's
   left edge, vertically centred, so its pop goes to the left. */
#${SB_TAB} .ml-tt-pop { right: calc(100% + 8px); top: 50%; transform: translateY(-50%); }
#ml-sb-resize .ml-tt-pop { right: calc(100% + 8px); top: 50%; transform: translateY(-50%); }
`;

let shellHost: HTMLElement | null = null;   // shadow host in the page's light DOM
/** The overlay's shadow root. Every root the shell attaches is CLOSED, so the page's `host.shadowRoot` is null and these
 *  kept references are the only way in: our code goes through them, never `.shadowRoot`. */
let shellRoot: ShadowRoot | null = null;
let panel: HTMLElement | null = null;       // the sliding container, inside the shadow root
let frame: HTMLIFrameElement | null = null;
/** The private line to the app in `frame` (parent-channel.ts is the other end). Null until the app has said hello. */
let hostPort: MessagePort | null = null;

/** Send `msg` to the app in `frame`. Dropped while there is no port yet, as a post to a frame still loading was. */
function toApp(msg: unknown): void { hostPort?.postMessage(msg); }

/** Ports offered to `frame` and not yet taken: each becomes `hostPort` only when the app's first message on it is the
 *  ack of its own nonce. Capped, oldest dropped. */
const offeredPorts = new Set<MessagePort>();   // state: ui — ports offered to the app's frame, awaiting its ack
const MAX_OFFERED = 8;

/**
 * Answer the app's hello with a port. The app sent its nonce through chrome.tabs.sendMessage, which reaches this tab's
 * content scripts and not the page; the port goes back to `frame` alone, with the nonce, by a window post that only
 * that frame receives. The page can neither learn the nonce nor read what crosses the port.
 *
 * Any frame of sidebar.html says hello, the page's own included (it is web-accessible), and the hello does not say which
 * frame sent it. So the current port stays until the new one is TAKEN: the app's first message on it acks the nonce it
 * was posted with, which only a frame that is `frame` and sent that hello can do. A page's frame of sidebar.html gets
 * no port (the post goes to `frame`), and `frame` ignores a nonce that is not its own, so the offer lapses and the
 * card's channel is untouched.
 * @param nonce the app's secret
 * @param sender who sent the hello: the extension's own sidebar page, or it is ignored
 */
function openHostPort(nonce: string, sender: chrome.runtime.MessageSender): void {
    // The frame is loaded from `getURL("sidebar.html")`, a per-session URL (`use_dynamic_url`), but its document, and
    // so the hello's `sender.url`, is at the extension's own id.
    if (!frame?.contentWindow || sender.id !== chrome.runtime.id || !sender.url?.startsWith(`${chrome.runtime.getURL("")}sidebar.html`)) return;
    const ch = new MessageChannel();
    const offered = ch.port1;
    offeredPorts.add(offered);
    if (offeredPorts.size > MAX_OFFERED) { const oldest = offeredPorts.values().next().value; if (oldest) { offeredPorts.delete(oldest); try { oldest.close(); } catch { /* closed */ } } }
    offered.onmessage = (m) => {
        if (hostPort === offered) { fromApp(m.data); return; }
        if (!offeredPorts.has(offered) || m.data?.__mlPortAck !== nonce) return;
        offeredPorts.delete(offered);
        try { hostPort?.close(); } catch { /* already closed */ }
        hostPort = offered;
    };
    frame.contentWindow.postMessage({ __mlHostPort: nonce }, new URL(chrome.runtime.getURL("")).origin, [ch.port2]);
}

/** Drop the port and every offer not yet taken, when their frame goes. */
function closeHostPort(): void {
    try { hostPort?.close(); } catch { /* already closed */ }
    hostPort = null;
    for (const p of offeredPorts) { try { p.close(); } catch { /* closed */ } }
    offeredPorts.clear();
}
/** The keys the frame's chart would use right now — non-empty only while the pointer is over one of its plots
 *  (the app says so, `__mlSidebarApp: "chartKeys"`). What `relayChartKey` takes from the page. */
let chartKeys: string[] = [];
let lightbox: HTMLElement | null = null;

// --- off-mode approval card (see CARD_CSS) ---
let cardHost: HTMLElement | null = null;    // separate shadow host for the corner card
let cardRoot: ShadowRoot | null = null;     // its shadow root — where the lightbox draws when no overlay is mounted
let cardWrap: HTMLElement | null = null;    // the acrylic container (its data-state drives size/reveal)
let cardReady = false;                       // the card iframe app has handshaked (safe to post events)
let overlayReady = false;                    // the OVERLAY iframe app has handshaked — until then, buffer debug
                                             // events (bgRing) so a fresh page's REPLAYED history isn't lost
                                             // to the app-still-loading race (why a re-adopted run showed empty)
// Height: the card fits its CONTENT (a cross-origin iframe can't auto-size, so the app reports its
// height → cardAutoH), capped at 72vh, UNLESS the user dragged the top edge (cardManualH, persisted).
let cardAutoH = 200;
let cardManualH: number | null = null;   // transient drag override (discarded when content changes / on unmount)
// WIDTH is the opposite kind of override and so has the opposite lifetime. Height is content-driven, so a
// drag is a momentary "hold it here" that the next step's content supersedes; width is a fixed per-state
// constant that content never argues with, so a dragged width is a PREFERENCE and is persisted. Discarding
// it on the next event, the way the height is, would make the card snap back mid-run every time.
let cardManualW: number | null = null;
let cardProseW: number | null = null;    // the caption pill's measured content width (app-reported), clamped for orbprose
let cardDrag: { left: number; top: number } | null = null;   // live grab-drag position (px); null when resting
// The PAGE element that had focus before the card borrowed it for an approval prompt — handed back when the
// approval resolves (see the __mlSidebarCardFocus / approval handlers). Without this, a HUD-driven run's card
// keeps focus after you approve, so the agent's next `@focus` type / precheck reads `#ml-sb-card` instead of
// the canvas/field it was working on (observed: two wasted "isn't a text field or canvas" retries).
let cardBorrowedFocus: HTMLElement | null = null;
// The cursor's live page position + the fraction of the card it grabbed, tracked so a mid-drag SIZE change
// (the pill collapsing to the orb) keeps that grabbed point under the cursor — instead of pinning the old
// top-left, which flung the tiny orb to the edge with a gap. Both null when not dragging.
let dragCursor: { x: number; y: number } | null = null;
let dragFrac: { fx: number; fy: number } | null = null;

// Snap the dragged card to the nearest corner and clear the drag. Called by the app's drop message AND by
// the window-level safety net below. Idempotent (no cardDrag → just tidy up). Tells the app to drop its own
// drag listeners too, since its in-iframe pointerup may never have fired (the escaped-flick case).
function finalizeCardDrag(): void {
    window.removeEventListener("pointermove", onWinDragMove, true);
    window.removeEventListener("pointerup", onWinDragEnd, true);
    window.removeEventListener("pointercancel", onWinDragEnd, true);
    toApp({ __mlSidebarCardEndDrag: true });
    if (!cardDrag || !cardWrap) { cardDrag = null; dragCursor = null; dragFrac = null; return; }
    const w = cardWrap.offsetWidth, h = cardWrap.offsetHeight;
    const cx = cardDrag.left + w / 2, cy = cardDrag.top + h / 2;   // nearest corner by the card's centre
    const corner = (cy < window.innerHeight / 2 ? "top-" : "bottom-") + (cx < window.innerWidth / 2 ? "left" : "right");
    cardDrag = null; dragCursor = null; dragFrac = null;
    cardWrap.classList.remove("no-anim");
    cardCorner = corner;
    applyCardCorner();                                  // data-corner + layoutCard → animates to the snapped corner
    chrome.storage.sync.set({ cardCorner: corner });    // persist (the storage listener re-applies; harmless)
}
// SAFETY NET for a fast flick: when the pointer outruns the tiny iframe, capture is lost and the iframe
// stops getting events — the drag would stick mid-page (never snapping) and a re-grab "runs away". These
// fire on the PAGE window, which now sees the escaped pointer: keep following it by ABSOLUTE coords and
// finalize on release. While the pointer is over the iframe these never fire (the iframe captures those).
function onWinDragMove(ev: PointerEvent): void {
    if (!cardDrag || !dragFrac || !cardWrap) return;
    const w = cardWrap.offsetWidth, h = cardWrap.offsetHeight;
    dragCursor = { x: ev.clientX, y: ev.clientY };
    cardDrag.left = Math.max(6, Math.min(window.innerWidth - w - 6, ev.clientX - dragFrac.fx * w));
    cardDrag.top = Math.max(6, Math.min(window.innerHeight - h - 6, ev.clientY - dragFrac.fy * h));
    layoutCard();
}
function onWinDragEnd(): void { finalizeCardDrag(); }
let stopMaterialize: () => void = () => {};   // state: ui — cancels the wait to clear the one-shot .ml-materialize (frost-in) class
let cardCorner = "bottom-right";   // config.cardCorner (set from storage) → which corner the card anchors to
let agentHud = "progress";         // config.agentHud → "progress" shows the working pill, "quiet" hides it
let persistUiRuns = true;          // config.persistUiRuns → keep the sessions this browser's own UI starts
let agentHudInDevtools = false;    // config → also show the corner card/pill alongside the DevTools panel
let listPageSessions = false;      // config → off mode still wakes the page bus, to report its sessions to the chat page's index
/** Is injected's debug bus live? Always with a debug surface; in off mode only when the page's sessions are being listed. */
const busLive = (): boolean => mode !== "off" || listPageSessions;
// The corner HUD (card/pill) is active in OFF mode, and in DEVTOOLS when the coexist toggle is on
// (OVERLAY never uses it — the slide-out already covers the page).
const hudActive = (): boolean => mode === "off" || (mode === "devtools" && agentHudInDevtools);
/** WHICH SURFACE the person typed into, derived from this shell's own mode rather than taken from the frame —
 *  a value the page could choose would be worth nothing. In `overlay` the composer is the sidebar panel over
 *  the page; in `off` (and in `devtools`, where only the corner card lives in the page) it is the Commander
 *  HUD. The DevTools panel stamps its own, in panel.ts, because its composer is not in this document at all. */
const promptSurface = (): import("../contract/contract-run").PromptSurface => (mode === "overlay" ? "overlay" : "hud");
// Background-run events buffered while the card iframe loads (off mode feeds the card ONLY from the
// worker's stream, which arrives over chrome.runtime — the page's bus stays dormant — so no cross-source ordering).
const CARD_RING_MAX = 200;
const bgRing: MessageEvent["data"][] = [];
// Buffer a background-stream event into bgRing, dropping the oldest past the cap — but NEVER dropping a run's
// `agent` START. The card/overlay app REBUILDS a re-adopted run's session from this ring (flushed when its
// iframe handshakes `ready`); without the start the reducer can't CREATE the session, so every buffered step
// ORPHANS and the corner card renders EMPTY. This bit a cross-page nav after a LONG session: the destination's
// replay burst (up to the background's REPLAY_CAP=400) overflowed this smaller ring and shifted the start out
// before the iframe readied. Mirrors contract.ts's pushReplay (the background-ring twin); the wrapper shape
// here is `{ __mlDebug: { kind } }`, so pin on d.__mlDebug.kind. Re-pin any dropped start at the head.
function pushBg(d: MessageEvent["data"]): void {
    bgRing.push(d);
    if (bgRing.length <= CARD_RING_MAX) return;
    const dropped = bgRing.splice(0, bgRing.length - CARD_RING_MAX);
    const lostStarts = dropped.filter(e => e?.__mlDebug?.kind === "agent");
    if (lostStarts.length) bgRing.unshift(...lostStarts);   // the session-creating events survive the cap
}

// The tallest the card may be dragged / expanded to — the "Show work" open target too.
function maxCardH(): number { return Math.round(window.innerHeight * 0.92); }
// Per-state target WIDTH (px). Height is content-driven (cardAutoH) or the user's drag (cardManualH);
// the ORB is a fixed circle (width === height).
const CARD_MARGIN = 20;
const CARD_BORDER = 2;   // the wrap's 1px top+bottom border (box-sizing: border-box), added back to the content height
const ORB_SIZE = 54;
const CARD_W: Record<string, number> = { orb: ORB_SIZE, orblabel: 230, orbprose: 360, toast: 340, expanded: 384, composer: 560, hidden: 340 };
const CARD_MIN_W = 260;    // narrower than this and the transcript's code blocks have nowhere to go
const PROSE_MIN_W = 150;   // never narrower than the icon + a couple of words (a 1-word caption still reads as a pill)
const cardW = (state: string): number => {
    // orbprose FITS its caption: the app measures the text's natural width and posts it; we clamp to
    // [PROSE_MIN_W, orbprose max] so a short line hugs the text and a long one caps + ellipsizes. The width
    // change animates via the wrap's CSS transition, so the pill smoothly grows/shrinks as new prose lands.
    // BOTH pill states fit their text. orblabel used to be a fixed 230px, which cut a perfectly ordinary
    // phase label ("Waiting for the page…") on a screen with room for twice that. The cap is shared, so a
    // long label still ellipsizes rather than growing a capsule across the viewport.
    if ((state === "orbprose" || state === "orblabel") && cardProseW != null) {
        return Math.min(Math.max(cardProseW, PROSE_MIN_W), CARD_W.orbprose, window.innerWidth - 2 * CARD_MARGIN);
    }
    // MAXIMISED: a corner window ~90% of the viewport width (leaves a margin so the page shows through).
    if (state === "maximized") return Math.min(Math.round(window.innerWidth * 0.9), window.innerWidth - 2 * CARD_MARGIN);
    // ONLY the fully expanded card. It is the one state whose width is a reading measure the user has a
    // reason to choose. Everything else is sized by what it contains or by its own job — the orb is a circle,
    // its capsule hugs a caption, a toast is a transient one-liner, the composer is a Spotlight bar centred on
    // the screen — and applying a width chosen for reading a transcript to any of them just deforms it.
    if (cardManualW && state === "expanded")
        return Math.min(Math.max(cardManualW, CARD_MIN_W), window.innerWidth - 2 * CARD_MARGIN);
    return Math.min(CARD_W[state] ?? 340, window.innerWidth - 2 * CARD_MARGIN);
};
const cardH = (state: string): number => {
    // MAXIMISED: a FIXED ~90% of the viewport height (the window is a big fixed size; its content scrolls).
    if (state === "maximized") return Math.min(Math.round(window.innerHeight * 0.9), window.innerHeight - 2 * CARD_MARGIN);
    if (state === "orb" || state === "orblabel" || state === "orbprose") return ORB_SIZE;   // circle / capsule /
                                                                    // caption — SAME height (a vertical shift would flicker the pointerenter/leave)
    const cap = Math.max(120, window.innerHeight - 2 * CARD_MARGIN);   // never past the fold; body scrolls
    // cardAutoH is the CONTENT height the app measured. The wrap is box-sizing:border-box with a 1px border,
    // so that 2px eats into the height — without adding it back the iframe is 2px shorter than its content and
    // card-body shows a spurious scrollbar. A manual drag already sized the whole wrap, so it needs no add.
    const desired = (state === "expanded" && cardManualH) ? cardManualH : (cardAutoH + CARD_BORDER);
    return Math.max(56, Math.min(desired, cap));
};
// Where the card rests for a given state+size: the composer CENTRES (Spotlight); everything else sits at
// the configured corner (top-left of the box computed from the corner + size + margin). A live drag wins.
function cardPos(state: string, w: number, h: number): { left: number; top: number } {
    if (cardDrag) return cardDrag;
    if (state === "composer") return { left: Math.round((window.innerWidth - w) / 2), top: Math.max(CARD_MARGIN, Math.round(window.innerHeight * 0.4 - h / 2)) };
    const left = cardCorner.endsWith("right") ? window.innerWidth - CARD_MARGIN - w : CARD_MARGIN;
    const top = cardCorner.startsWith("top") ? CARD_MARGIN : window.innerHeight - CARD_MARGIN - h;
    return { left, top };
}
// Set the card's position AND size in px so the container can spring between corner/centre/drag. The
// bottom/right corners compute `top`/`left` from the size, so a height change grows AWAY from the anchored
// edge for free (no separate anchoring). An explicit px is what lets the CSS transitions animate.
function layoutCard(): void {
    if (!cardWrap) return;
    const state = cardWrap.dataset.state || "hidden";
    const w = cardW(state), h = cardH(state);
    const { left, top } = cardPos(state, w, h);
    cardWrap.style.width = `${w}px`;
    cardWrap.style.height = `${h}px`;
    cardWrap.style.left = `${left}px`;
    cardWrap.style.top = `${top}px`;
}
// Drag the free edge to resize (bottom corner → drag the top up; top corner → drag the bottom down).
// layoutCard recomputes the anchored edge so it grows the right way. Double-click resets to auto-fit.
function startCardResize(e: PointerEvent): void {
    if (!cardWrap) return;
    e.preventDefault();
    if (frame) frame.style.pointerEvents = "none";   // let the drag cross the iframe
    cardWrap.classList.add("no-anim");               // track the pointer 1:1 (no spring lag while dragging)
    const rect = cardWrap.getBoundingClientRect();
    const topAnchored = (cardWrap.dataset.corner || "").startsWith("top");
    const anchor = topAnchored ? rect.top : rect.bottom;   // the fixed edge; height grows from it
    const onMove = (ev: PointerEvent) => {
        const raw = topAnchored ? ev.clientY - anchor : anchor - ev.clientY;
        cardManualH = Math.max(120, Math.min(maxCardH(), Math.round(raw)));
        layoutCard();
    };
    const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        if (frame) frame.style.pointerEvents = "";
        cardWrap?.classList.remove("no-anim");
        // Not persisted — a drag is a momentary override that the next event snaps back to content.
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
}

// Drag the free VERTICAL edge to resize the card's WIDTH. Which edge is free depends on the corner it is
// anchored to — a right-anchored card grows leftwards, so its handle is on the left — exactly like the height
// handle sitting on whichever horizontal edge is free. `cardPos` derives `left` from the width for a
// right-hand corner, so the anchored edge stays put with no extra bookkeeping.
function startCardResizeX(e: PointerEvent): void {
    if (!cardWrap) return;
    e.preventDefault();
    if (frame) frame.style.pointerEvents = "none";   // let the drag cross the iframe
    cardWrap.classList.add("no-anim");               // track the pointer 1:1 (no spring lag while dragging)
    const rect = cardWrap.getBoundingClientRect();
    const rightAnchored = (cardWrap.dataset.corner || "").endsWith("right");
    const anchor = rightAnchored ? rect.right : rect.left;   // the fixed edge; width grows from it
    const onMove = (ev: PointerEvent) => {
        const raw = rightAnchored ? anchor - ev.clientX : ev.clientX - anchor;
        cardManualW = Math.max(CARD_MIN_W, Math.min(window.innerWidth - 2 * CARD_MARGIN, Math.round(raw)));
        layoutCard();
    };
    const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        if (frame) frame.style.pointerEvents = "";
        cardWrap?.classList.remove("no-anim");
        // Persisted, unlike the height: nothing about the content will supersede this choice.
        if (cardManualW) try { chrome.storage.local.set({ [CARD_W_KEY]: cardManualW }); } catch { /* opaque origin */ }
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
}

// Right-click corner menu. Drawn in the CARD's shadow root (not the pill iframe, which would clip it).
// A pick writes config.cardCorner; the storage listener repositions the card. The menu coords arrive
// iframe-local from the app and are offset by the frame's page position.
const CARD_CORNERS: [string, string][] = [["bottom-right", "Bottom right"], ["bottom-left", "Bottom left"], ["top-right", "Top right"], ["top-left", "Top left"]];
let cornerMenuEl: HTMLElement | null = null;
function hideCornerMenu(): void {
    cornerMenuEl?.remove(); cornerMenuEl = null;
    window.removeEventListener("pointerdown", onCornerMenuOutside, true);
    window.removeEventListener("keydown", onCornerMenuKey, true);
    window.removeEventListener("blur", hideCornerMenu);
}
// Any click that isn't on one of the menu's own buttons dismisses it (a click on a button runs its own
// handler, which hides the menu anyway) — so clicking the header/padding closes it too, not just an
// outside click.
function onCornerMenuOutside(e: Event): void {
    if (!cornerMenuEl) return;
    const onButton = e.composedPath().some(n => n instanceof HTMLElement && n.tagName === "BUTTON" && cornerMenuEl!.contains(n));
    if (!onButton) hideCornerMenu();
}
function onCornerMenuKey(e: KeyboardEvent): void { if (e.key === "Escape") hideCornerMenu(); }

// Copy text to the clipboard from the content-script world. Try the async Clipboard API (needs the
// page's clipboard-write permission + this click's transient activation); fall back to a hidden
// textarea + execCommand("copy"), which works even when the page's Permissions-Policy blocks the API.
function copyText(text: string): void {
    try {
        if (navigator.clipboard?.writeText) { void navigator.clipboard.writeText(text).catch(() => execCopy(text)); return; }
    } catch { /* fall through */ }
    execCopy(text);
}
function execCopy(text: string): void {
    try {
        const ta = document.createElement("textarea");
        ta.value = text; ta.style.cssText = "position:fixed;top:-1000px;left:-1000px;opacity:0;";
        document.body.append(ta); ta.select();
        document.execCommand("copy"); ta.remove();
    } catch { /* best-effort */ }
}

function showCornerMenu(px: number, py: number, hash?: string, live?: boolean): void {
    if (!cardHost || !cardRoot) return;
    hideCornerMenu();
    const menu = document.createElement("div");
    menu.id = `${SB_CARD}-menu`;
    const item = (label: string, onClick: () => void, tick?: boolean, danger?: boolean): HTMLButtonElement => {
        const b = document.createElement("button");
        if (danger) b.className = "danger";
        const mark = document.createElement("span"); mark.className = "tick"; mark.textContent = tick ? "✓" : "";
        const txt = document.createElement("span"); txt.textContent = label;
        b.append(mark, txt);
        b.addEventListener("click", () => { onClick(); hideCornerMenu(); });
        return b;
    };
    // Quiet toggle: flip the working-pill visibility (agentHud) from wherever you right-clicked — off from
    // the running blob, back on from a finished report / approval. A ticked "Show working pill" = progress.
    menu.append(item("Show working pill", () => chrome.storage.sync.set({ agentHud: agentHud === "quiet" ? "progress" : "quiet" }), agentHud !== "quiet"));
    menu.append(Object.assign(document.createElement("div"), { className: "menu-div" }));
    const head = document.createElement("div"); head.className = "menu-head"; head.textContent = "Move card to…"; menu.append(head);
    for (const [val, label] of CARD_CORNERS)
        menu.append(item(label, () => chrome.storage.sync.set({ cardCorner: val }), cardCorner === val));
    // Run actions (need the live run's hash from the app): copy the id to resume/append later; cancel it.
    if (hash) {
        const div = document.createElement("div"); div.className = "menu-div"; menu.append(div);
        // Steer a LIVE run from the orb: opens an inline steer box on the card (the app reveals + focuses it).
        // This is the compact HUD's twin of the full panel's always-there composer — the one surface that,
        // mid-run, otherwise has no way to add a message (it's just the wobbling orb).
        if (live) menu.append(item("Steer this run…", () => toApp({ __mlSteerRun: { hash } })));
        menu.append(item("Copy run id", () => copyText(hash)));
        if (live) menu.append(item("Cancel agent run", () => {
            try { void chrome.runtime.sendMessage({ type: "CANCEL_RUN", payload: { runId: hash } }).catch(() => {}); } catch { /* context gone */ }
        }, false, true));
    }
    // Append FIRST, then measure the REAL size and clamp so it snaps fully into the viewport — a hardcoded
    // height guess let a tall menu (many run actions) get cut off at the bottom of the page.
    cardRoot.append(menu);
    const mw = menu.offsetWidth || 170, mh = menu.offsetHeight || 200, M = 8;
    menu.style.left = `${Math.max(M, Math.min(px, window.innerWidth - mw - M))}px`;
    menu.style.top = `${Math.max(M, Math.min(py, window.innerHeight - mh - M))}px`;
    cornerMenuEl = menu;
    setTimeout(() => {   // defer so the opening right-click doesn't immediately dismiss it
        window.addEventListener("pointerdown", onCornerMenuOutside, true);
        window.addEventListener("keydown", onCornerMenuKey, true);
        window.addEventListener("blur", hideCornerMenu);   // clicking INTO the card iframe blurs the page window
    }, 0);
}

/** A hover tooltip bubble for the shell's own chrome (see .ml-tt in SHELL_CSS). */
function tip(text: string): HTMLElement {
    const t = document.createElement("span");
    t.className = "ml-tt-pop";
    t.setAttribute("role", "tooltip");
    t.textContent = text;
    return t;
}

function hideLightbox(): void {
    lightbox?.remove(); lightbox = null;
    window.removeEventListener("keydown", onLightboxKey);
}
function onLightboxKey(e: KeyboardEvent): void { if (e.key === "Escape") hideLightbox(); }
// Full-window image lightbox (from the app's ClickableImg → __mlLightbox). Lives
// in the shell so it fills the whole browser, not the ~sidebar-width iframe.
function showLightbox(src: string): void {
    // Prefer the overlay shadow root; fall back to the corner card's (off / devtools-HUD modes draw no overlay,
    // so without this an image click in the HUD card posted __mlLightbox but had nowhere to render — the
    // "not clickable in the HUD" bug). Both stylesheets carry LIGHTBOX_CSS.
    const root = shellRoot || cardRoot;
    if (!root) return;
    hideLightbox();
    lightbox = document.createElement("div");
    lightbox.id = SB_LIGHTBOX;
    lightbox.addEventListener("click", hideLightbox);   // click anywhere (incl. the image) closes
    const img = document.createElement("img");
    img.draggable = false;   // a drag would hand the page the image (NO_DRAG_CSS)
    img.src = src;
    const x = document.createElement("button");
    x.id = SB_LIGHTBOX_X; x.textContent = "✕";
    x.setAttribute("aria-label", "Close (Esc)");   // icon-only: keep the accessible name
    x.classList.add("ml-tt");
    x.append(tip("Close (Esc)"));
    x.addEventListener("click", hideLightbox);
    lightbox.append(x, img);
    root.append(lightbox);
    window.addEventListener("keydown", onLightboxKey);
}

// DevTools-style hover highlight: the app (over a rendered element reference) asks us to outline a
// page element. We draw a positioned box OVER it in our shadow root — never touching the element, so
// no page-DOM mutation, no layout thrash, no MutationObserver noise. The shell shares the page DOM (a
// content script), so it can resolve the selector + rect itself. Off-target / not-found → just hide.
let highlightEl: HTMLElement | null = null;
let hlSeq = 0;   // monotonic — a later hover/clear invalidates a still-pending async token resolve
// The root the highlight box is drawn into: a host of its own in every mode, ANONYMOUS (docs/spec/SITE_PRESENCE.md, step
// 4): a random custom-element name per page session, a closed root, no id, class or attribute of ours on the host (our
// names stay inside the root), and in the page only while a box is drawn. Torn down with everything else in teardown().
let hlHost: HTMLElement | null = null;
let hlRoot: ShadowRoot | null = null;
/** The highlight host's tag for this page session. */
const HL_TAG = anonymousTag();   // state: fixed — one per content-script lifetime
/** The shell's hosts in the browser's top layer, lowest first, raised again after the page puts something of its own
 *  there and restored after it takes one out, within a budget (shell-top-layer.ts). */
const topLayer = topLayerKeeper(() => [hlHost, shellHost, cardHost], browserTopLayerDoc(), browserClock);   // state: ui — which hosts are in the top layer, dropped with them
/** Each host's own stylesheet and its rules at mount, so a shot can tell the page's edits to them (shell-shot.ts). */
const ownSheets = new Map<ShadowRoot, { style: Element; sheet: string }>();   // state: ui — the shell's own stylesheets, dropped with their hosts
function hlContainer(): ShadowRoot {
    if (hlRoot) return hlRoot;
    hlHost = document.createElement(HL_TAG);
    markOwnHost(hlHost);
    hlHost.style.cssText = HOST_STYLE;
    hlRoot = hlHost.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.id = SB_STYLE;   // the mark sw-cdp.ts tells our root by (ids.ts)
    style.textContent = NO_DRAG_CSS + HIGHLIGHT_CSS;
    hlRoot.append(style);
    (document.documentElement || document.body).append(hlHost);
    ownSheets.set(hlRoot, { style, sheet: sheetText(style) });
    topLayer.promote(hlHost);
    return hlRoot;
}
let hlKind: "" | "approve" = "";   // "approve" → the pulsing-green variant + report the on-page position
// The 3×3 on-page position of a box centre ("top-left" / "bottom" / "centre"), told to the card so the
// approval can name where to look.
function posLabel(cx: number, cy: number): string {
    const W = window.innerWidth, H = window.innerHeight;
    const parts: string[] = [];
    if (cy < H / 3) parts.push("top"); else if (cy > H * 2 / 3) parts.push("bottom");
    if (cx < W / 3) parts.push("left"); else if (cx > W * 2 / 3) parts.push("right");
    return parts.length ? parts.join("-") : "centre";
}
function drawHighlight(left: number, top: number, width: number, height: number, label: string): void {
    const root = hlContainer();
    if (!highlightEl) { highlightEl = document.createElement("div"); highlightEl.id = SB_HIGHLIGHT; root.append(highlightEl); }
    highlightEl.className = hlKind === "approve" ? "ml-hl-approve" : "";
    Object.assign(highlightEl.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
    const lab = document.createElement("div");
    lab.className = "ml-hl-label";
    lab.textContent = label;
    highlightEl.replaceChildren(lab);
    // Tell the card where on the page the approval target sits: the frame in off mode, else the tab's side panel (a
    // hidden page's card), through the worker, which drops it when no panel is open.
    if (hlKind === "approve") {
        const pos = posLabel(left + width / 2, top + height / 2);
        if (frame) toApp({ __mlHighlightPos: pos });
        else { try { void chrome.runtime.sendMessage({ type: "ML_HL_POS", pos }).catch(() => {}); } catch { /* context gone */ } }
    }
}
function hideHighlight(): void { hlSeq++; hlKind = ""; lastHlRef = null; highlightEl = null; dropHlHost(); }
/** Take the highlight's host out of the page: it is there only while a box is drawn. */
function dropHlHost(): void {
    if (!hlHost) return;
    topLayer.release(hlHost);
    hlHost.remove();
    if (hlRoot) ownSheets.delete(hlRoot);
    hlHost = hlRoot = null;
}
// Reposition on scroll/resize: the box/@pt marker is computed from getBoundingClientRect (viewport coords)
// and drawn position:fixed, so a page scroll slides the element out from under a now-frozen box (and an @pt
// off its target). Re-run the LAST highlight — throttled to one frame — so it tracks. Capture-phase catches
// scrolls in nested containers too; a stale async ML_HL_AT reply is ignored by the hlSeq guard.
let lastHlRef: { selector?: string; index?: number; token?: string; kind?: string } | null = null;
let hlReRAF = 0, hlListenersOn = false;
function repositionHighlight(): void {
    if (!lastHlRef || hlReRAF) return;
    hlReRAF = requestAnimationFrame(() => { hlReRAF = 0; if (lastHlRef) showHighlight(lastHlRef); });
}
function ensureHlListeners(): void {
    if (hlListenersOn) return;
    hlListenersOn = true;
    window.addEventListener("scroll", repositionHighlight, true);
    window.addEventListener("resize", repositionHighlight);
}
// Highlight a page target on hover. ELEMENT mode (`selector`): resolved HERE, in the content script's isolated world,
// with the DOM tools' own `queryAll` (ml's dialect, open shadow roots, same-origin frames) and, for the page's closed
// roots, `chrome.dom.openOrClosedShadowRoot` (`readClosedRoot`). Nothing crosses the page's window: it used to post
// ML_HL_RESOLVE with the selector and draw any ML_HL_AT that came back, so the page heard which selector the person
// was asked to approve and could move the approve highlight (docs/spec/SITE_ACCESS.md, attack 18). POINT/BOX mode
// (`token`): the coordinates exist only in the main world's registry (util.ts `resolvePoint`), which is also where the
// click itself reads them, so injected is asked and its answer is taken only for that token request.
function showHighlight(ref: { selector?: string; index?: number; token?: string; kind?: string } | null): void {
    if (!ref) return hideHighlight();
    lastHlRef = ref;            // remembered so scroll/resize can recompute (below)
    ensureHlListeners();
    hlKind = ref.kind === "approve" ? "approve" : "";
    const seq = ++hlSeq;
    hlTokenSeq = 0;
    if (ref.selector) {
        let el: Element | undefined;
        try { el = highlightTarget(ref.selector, ref.index || 0); } catch { el = undefined; }   // an invalid selector: nothing to show
        if (!el) return hideHighlight();
        // viewportRect, so an element inside a same-origin iframe is placed in the TOP viewport, where the box is drawn.
        const r = viewportRect(el);
        if (!r.width && !r.height) return hideHighlight();   // hidden/collapsed — nothing to show
        return drawHighlight(r.left, r.top, r.width, r.height, `${el.tagName.toLowerCase()} · ${Math.round(r.width)}×${Math.round(r.height)}`);
    } else if (ref.token) {
        hlTokenSeq = seq;
        if (gateOpen()) toPage({ type: "ML_HL_RESOLVE", token: ref.token, seq });   // injected replies with the coords
    } else hideHighlight();
}
/** The sequence number of the token highlight waiting on injected's ML_HL_AT, or 0: no other highlight takes one. */
let hlTokenSeq = 0;   // state: ui — the hover in flight
/** Whether the page's closed shadow roots are read for a highlight: the DOM tools' `pierceClosedShadow` setting. */
let pierceClosed = true;   // state: ui — mirrors the stored setting
/** Whether the reader opens closed roots at all: off only while `highlightTarget` resolves without them. */
let readClosed = true;   // state: ui — set and restored within one resolve
// The page's CLOSED roots in the top document, for the highlight's `queryAll`, never one of ours: our hosts are skipped by
// identity, since the page can rename the ids `queryAll`'s own skip reads (attack 17c). Only the top document's, as the
// DOM tools': the main world's capture (shadow-patch.js) runs in the top frame alone.
setClosedRootReader((el) => {
    if (!readClosed || el === shellHost || el === cardHost || el === hlHost || el.ownerDocument !== document) return null;
    try { return (chrome as unknown as { dom?: { openOrClosedShadowRoot?: (e: Element) => ShadowRoot | null } }).dom?.openOrClosedShadowRoot?.(el) ?? null; } catch { return null; }
});
/** The closed shadow roots `el` sits inside, innermost first. */
function closedRootsOf(el: Element): ShadowRoot[] {
    const out: ShadowRoot[] = [];
    for (let r = el.getRootNode(); r instanceof ShadowRoot; r = r.host.getRootNode()) if (r.host.shadowRoot !== r) out.push(r);
    return out;
}
/**
 * The element a highlight of `selector` may outline: the one the DOM tools act on in the page's main world, or none
 * when this world cannot tell which that is. The main world reaches a closed root only if its load-time capture saw it
 * created and the run has piercing on, neither of which this world can read (a declarative root is never captured, and
 * the run's setting is the one it started with). So the selector is resolved with every closed root open and with none:
 * where both agree, so does the main world, whichever roots it reaches. Where they differ, the element is outlined only
 * when nothing outside a closed root matches and every match shares its closed roots, so that dropping any of them
 * leaves the tools no other element; never for an index into the matches. The setting off outlines no element that only
 * a closed root holds.
 */
function highlightTarget(selector: string, index: number): Element | undefined {
    const all = queryAll(selector);
    let none: Element[];
    readClosed = false;
    try { none = queryAll(selector); } finally { readClosed = true; }
    const el = all[index];
    if (el === none[index]) return el;
    if (!pierceClosed || !el || index !== 0 || none.length || /:eq\(|:nth-/i.test(selector)) return undefined;
    const roots = closedRootsOf(el);
    return all.every((e) => { const own = closedRootsOf(e); return roots.every((r) => own.includes(r)); }) ? el : undefined;
}

// While the overlay is hidden for a shot it stops being a hit-test target, so a wheel
// gesture you were mid-scroll on falls through to the page and moves it — corrupting the
// very shot we're taking (and leaving the page scrolled). Pin the page scroll for the
// hide→show window: snapshot the position and snap back on any scroll until we restore.
let scrollPin: { x: number; y: number; onScroll: () => void } | null = null;

/** Where the shell's UI is mounted now, for the worker's mask (shell-shot.ts `extensionRects`). */
const shotRoots = (): ShotRoots => ({
    hosts: ([[shellHost, shellRoot, "sidebar"], [cardHost, cardRoot, "card"], [hlHost, hlRoot, "highlight"]] as const).map(([host, root, kind]) =>
        ({ host, kind, root, style: root ? ownSheets.get(root)?.style ?? null : null, sheet: root ? ownSheets.get(root)?.sheet ?? "" : "", topLayer: topLayer.manages(host) })),
    owned: [panel, frame, cardWrap, lightbox, highlightEl],
    lightboxId: SB_LIGHTBOX, highlightId: SB_HIGHLIGHT, extensionOrigin: `${new URL(chrome.runtime.getURL("sidebar.html")).origin}/`,
    topLayerStrays: topLayer.strays(),
});

/**
 * The e2e harness's way into the shell's CLOSED shadow roots (tests/e2e/harness.mjs `inShell`), shipped in the real
 * build because the e2e loads the real dist. It is a property of this content script's ISOLATED world's global object,
 * a realm the page's main world shares no object with, so only code evaluated in this world can call it: the harness,
 * over CDP `Runtime.evaluate` with this world's context id. Such code could already reach the roots through
 * `chrome.dom.openOrClosedShadowRoot`, so the hook gives nobody anything new. Never post a root, or a node in one, to the
 * page: that is the one way this would hand the page our UI.
 */
Object.defineProperty(globalThis, "__wmlShellRoots", { configurable: true, value: () => ({ sidebar: shellRoot, card: cardRoot, highlight: hlRoot, highlightTag: HL_TAG }) });

/** Who holds the shell's UI hidden: the page for its own shot, the worker around a trusted click. The UI comes back
 *  only when neither does, so the page's "show" cannot bring the sidebar back under a click the worker is making. */
const shotHolders = new Set<string>();   // state: ui — "page", or "click:<id>" per trusted click; each cleared by its show or its hold
/** What a hide covers, shared by both holders: the hosts, the image viewer and the hover box. */
const shotSurface = {
    hide() {
        setHostHidden(shellHost, true);
        setHostHidden(cardHost, true);   // the off-mode card, if it's showing
        if (lightbox) lightbox.style.visibility = "hidden";   // full-viewport overlay — MUST hide too, else the shot is all backdrop
        hideHighlight();   // a hover box would otherwise land in the capture
    },
    show() {
        setHostHidden(shellHost, false);
        setHostHidden(cardHost, false);
        if (lightbox) lightbox.style.visibility = "";
    },
};
/** One holder's view of {@link shotSurface}: hiding adds it, showing removes it and shows only when no holder is left. */
const heldBy = (who: string) => ({
    hide() { shotHolders.add(who); shotSurface.hide(); },
    show() { shotHolders.delete(who); if (!shotHolders.size) shotSurface.show(); },
});
/** The page's shot also pins the scroll while it is hidden, so the capture is of the place it asked about; a click's
 *  hide does not, since the click may scroll the page itself (a focused field brought into view). */
const pageHeld = heldBy("page");
const pageShotSurface = {
    hide() {
        if (!scrollPin) {
            const x = window.scrollX, y = window.scrollY;
            const onScroll = () => window.scrollTo(x, y);
            window.addEventListener("scroll", onScroll, { passive: true });
            scrollPin = { x, y, onScroll };
        }
        pageHeld.hide();
    },
    show() {
        pageHeld.show();
        if (scrollPin) {
            window.removeEventListener("scroll", scrollPin.onScroll);
            window.scrollTo(scrollPin.x, scrollPin.y);   // final restore in case one slipped through
            scrollPin = null;
        }
    },
};
/** The page's hide handshake for a page-hosted screenshot, bounded (shell-shot.ts). */
const shot = pageShotGate(pageShotSurface);
/** The worker's hide around each trusted click (sw-cdp.ts `cdpClick`), one bounded hold per click. */
const clickShot = clickHideGate(heldBy);

function onWindowMessage(e: ChannelMessage): void {
    const d = e.data;
    if (!d) return;
    // Only from a page the worker opened: on a hidden one any port is the page's own (page-channel.ts), and what it
    // sends could mount the card or answer a session command. Held while the gate is pending, dropped if it closes.
    if (!gateOpen()) { whenOpen(() => onWindowMessage(e)); return; }
    // injected.js just loaded and is listening (a page-load race: it may have missed the
    // handshake we posted before its <script> ran). Re-send it, if the bus is meant to be live.
    if (d.__mlSidebar === "hello") { if (busLive()) handshake(); return; }
    // The page's answer to a session action the chat page asked for (shell-session-relay.ts).
    if (d.__mlSessionDone) { onSessionDone(d.__mlSessionDone); return; }
    // injected.js asks us to hide the overlay for a screenshot (so the sidebar isn't captured into the agent's
    // `look`). Hide, then ack after two frames so the hidden state has painted before the capture fires; the hide
    // lifts itself if no "show" comes (shell-shot.ts). Only over the page channel, which a subframe does not have.
    // A shot the WORKER takes hides nothing: it masks the rects SHOT_RECTS reports.
    if (d.__mlSidebarShot === "hide" && gateOpen()) { shot.pageHide(() => toPage({ __mlSidebarShot: "hidden" })); return; }
    if (d.__mlSidebarShot === "show") { shot.pageShow(); return; }
    // injected resolved an @pt/@box token to viewport coords → draw a point marker / box outline (unless
    // a newer hover superseded it, or the token was stale and didn't resolve).
    if (d.type === "ML_HL_AT") {
        if (d.seq !== hlSeq || hlTokenSeq !== hlSeq) return;   // only the answer to a token request still current
        hlTokenSeq = 0;
        if (d.point) drawHighlight(d.point.x - 10, d.point.y - 10, 20, 20, `point · ${Math.round(d.point.x)}, ${Math.round(d.point.y)}`);
        else if (d.box) drawHighlight(d.box.left, d.box.top, d.box.right - d.box.left, d.box.bottom - d.box.top, `box · ${Math.round(d.box.right - d.box.left)}×${Math.round(d.box.bottom - d.box.top)}`);
        else hideHighlight();
        return;
    }
    // The page's own session events (injected.js's bus: a run or chat the page hosts). A message on the page channel is
    // the PAGE's whatever it says about itself (the page shares injected.js's world): a `__mlFromBg` tag on one is ignored, since the worker's events never come this way
    // any more (they arrive over chrome.runtime, below). Before attack 15 they did, and the page could both read and
    // forge them.
    if (d.__mlDebug) { feedDebug(d.__mlDebug, false); return; }
}

/** Sessions the worker has spoken for on this tab, from its own stream: a start (`started`) means it emits the whole
 *  lifecycle itself; any event (`spoken`) that it hosts the run. What the page may add to each is `pageMayWrite`'s.
 *  `page` holds the sessions the page wrote to while the worker had not yet spoken for them. */
const workerSessions = { started: new Set<string>(), spoken: new Set<string>(), page: new Set<string>() };

/**
 * Mark a run as the worker's before its id reaches the page. The messages that hand the page a run's id (the adopt
 * push, a delegated tool call) reach this content script in the same dispatch that relays them, ahead of the page, so
 * a page that takes the id from them finds the run already claimed. An adopted run's lifecycle is the worker's; a run
 * that only delegates a tool is hosted, its page-built start and result still the page's.
 * @param runId the run
 * @param owns whether the worker emits its whole lifecycle
 */
function claimForWorker(runId: unknown, owns: boolean): void {
    if (typeof runId !== "string" || !runId) return;
    workerSessions.spoken.add(runId);
    if (owns) workerSessions.started.add(runId);
}

/** Drop what the page wrote to a session the worker has now started: the card or sidebar rebuilds it from the
 *  worker's events alone. Covers a page that posted under a run's id before the worker's start reached this shell. */
function dropPageSession(h: string): void {
    workerSessions.page.delete(h);
    for (let i = bgRing.length - 1; i >= 0; i--) if (eventSession(bgRing[i]?.__mlDebug) === h) bgRing.splice(i, 1);
    toApp({ __mlForgetSession: h });
}

/** What this shell knows about the worker's part in `ev`'s session. */
function workerClaim(ev: unknown): WorkerClaim {
    const h = eventSession(ev);
    if (!h) return "none";
    return workerSessions.started.has(h) ? "owns" : workerSessions.spoken.has(h) ? "hosts" : "none";
}

/**
 * One session event into the active surface. `fromWorker` is decided by the ROUTE it came by, never by the event: the
 * worker's arrive over chrome.runtime (ML_DEBUG_TO_PAGE), the page's over its window.
 * @param ev the event
 * @param fromWorker whether it came from the worker
 */
function feedDebug(ev: any, fromWorker: boolean): void {
    if (!ev || typeof ev !== "object") return;
    const h = eventSession(ev);
    if (fromWorker) {
        if (h) {
            if (ev.kind === "agent" && workerSessions.page.has(h)) dropPageSession(h);
            workerSessions.spoken.add(h);
            if (ev.kind === "agent") workerSessions.started.add(h);
        }
    } else {
        if (!pageMayWrite(ev.kind, workerClaim(ev))) return;
        if (h) workerSessions.page.add(h);
        ev = withoutPageCuts(ev);
    }
    const d = { __mlDebug: ev };
    // Feed the corner HUD card, when it's active: OFF mode always, DEVTOOLS when the coexist toggle
    // (agentHudInDevtools) is on. The card mounts lazily on a run START (`kind: "agent"`), then
    // buffers until its iframe app handshakes — flushed in order (see the app-ready branch). In off
    // mode the page's bus is dormant so only the worker's events arrive; in devtools BOTH the
    // page's own injected events (agent start/result) AND the background steps flow.
    // In off mode the card is fed only by the background stream: with `listPageSessions` the page's own events
    // flow too, and a card that mounted for a console `ml.chat` would be a new thing on every page.
    if (hudActive() && (mode !== "off" || fromWorker)) {
        // Mount on ANY agent-family event, not just the `agent` start — a re-adopted run's card is fed
        // by the background replay, and if its start event were ever dropped (a burst landing before this
        // listener, an on-click late injection) mounting only on `agent` would leave the card permanently
        // absent while live steps arrive. Mounting on the first event we DO see recovers it.
        if (!cardHost && (ev.kind === "agent" || ev.kind === "agent-step" || ev.kind === "agent-result" || ev.kind === "agent-stream" || ev.kind === "agent-start-ask")) mountCard();
        if (cardHost) {
            // A genuine new run event (step / result / start) is what discards a transient size
            // override (a user drag, or a "Show work" expand) so the card SNAPS to fit the new
            // content — NOT the noisy ResizeObserver height stream, which mustn't undo a drag.
            if (ev.kind === "agent-step" || ev.kind === "agent-result" || ev.kind === "agent" || ev.kind === "agent-start-ask") cardManualH = null;
            if (cardReady) toApp(d);
            else pushBg(d);
        }
    }
    // DEVTOOLS: forward to the panel — but NOT background-origin events (they already reached the
    // panel via relayDebugEvent), else a duplicate. OVERLAY: relay into the in-page iframe app.
    if (mode === "devtools" && !fromWorker) {
        try { void chrome.runtime.sendMessage({ type: "ML_DEBUG_EVENT", event: ev }).catch(() => {}); } catch { /* context gone */ }
    } else if (!fromWorker && busLive()) {
        // Every other surface: the page's own events go to the background's session index too, which the chat page
        // reads (background-origin events are already there). ML_DEBUG_EVENT would also feed a DevTools buffer.
        try { void chrome.runtime.sendMessage({ type: "ML_SESSION_EVENT", event: ev }).catch(() => {}); } catch { /* context gone */ }
    }
    if (mode === "overlay") {
        // Buffer until the iframe app handshakes (overlayReady) — a fresh page after a nav gets the run's
        // REPLAYED history, which can arrive before the app is listening; posting to a not-ready app drops
        // it (the "Sessions (0)" on a re-adopted run). Flushed in order on the app's `ready` (below).
        if (overlayReady) toApp(d);
        else pushBg(d);
    }
}

/** A message from the sidebar app, over the private port only (`openHostPort`). On a web page the app's parent window
 *  is the page, so a window message that claims to come from the app proves nothing (docs/spec/SITE_ACCESS.md, attack
 *  16), and none of these is read from the window any more. */
function fromApp(d: any): void {
    if (!d) return;
    // The iframe app asks to open an image full-window (ClickableImg).
    if (typeof d.__mlLightbox === "string" && frame) { showLightbox(d.__mlLightbox); return; }
    // The iframe app asks to highlight a page element on hover (a rendered element ref). Draw the
    // overlay box; null clears it. Origin-checked (only the real iframe), like the lightbox.
    if ("__mlHighlight" in d && frame) { showHighlight(d.__mlHighlight); return; }
    // Design A: the iframe app's approve/deny for a background-hosted run's pending gate. We forward it
    // to the background as SET_APPROVAL — but ONLY because it came over the app's private port, which the page
    // cannot reach (`openHostPort`). THIS is what makes the approval unforgeable: a page-set window.confirm or a
    // spoofed window-message can't reach here.
    // The pointer came into the panel: the next move the page sees is the way out (relayPointerOut). Over the private
    // port like every app message, so a page cannot fake one.
    if (d.__mlSidebarApp === "pointerIn" && frame) { pointerInPanel = true; return; }
    if (d.__mlSidebarApp === "approval" && frame
        && typeof d.hash === "string" && typeof d.seq === "number") {
        try {
            void chrome.runtime.sendMessage({ type: "SET_APPROVAL", payload: approvalPayload(d) }).catch(() => {});
        } catch { /* extension context gone */ }
        // The approval is resolved (approve OR deny) — hand focus back to the page element the card borrowed it
        // from, so the run's next `@focus`/type + its precheck target that element (the canvas/field), not the
        // card. Runs BEFORE the tool executes (async in the background), so a click that re-focuses wins anyway.
        if (cardBorrowedFocus) { const el = cardBorrowedFocus; cardBorrowedFocus = null; try { if (el.isConnected) el.focus(); } catch { /* gone/unfocusable */ } }
        return;
    }
    // A start card's answer (docs/spec/SITE_ACCESS_SLICE3.md 1.1): forwarded as SET_START_APPROVAL only because it came
    // over the app's private port. The worker takes it only for an ask on this tab.
    if (d.__mlSidebarApp === "startDecision" && frame && typeof d.requestId === "string"
        && (d.decision === "allow" || d.decision === "always" || d.decision === "deny")) {
        // An ask the worker no longer holds (it restarted, the ask timed out) is shown expired, not left waiting.
        const id = d.requestId as string;
        try {
            void chrome.runtime.sendMessage({ type: "SET_START_APPROVAL", payload: { requestId: id, decision: d.decision } })
                .then((r: { data?: boolean } | undefined) => { if (r?.data !== true) toApp({ __mlStartExpired: id }); }, () => toApp({ __mlStartExpired: id }));
        } catch { /* extension context gone */ }
        return;
    }
    // The composer's "start this task": the WORKER assembles and hosts the run (sw-run-start.ts,
    // docs/spec/SITE_ACCESS.md slice 0). It used to be relayed to the page, which built the run in its own world and
    // so decided what a run the PERSON asked for contained. Origin-checked: only the real extension frame starts one.
    if (d.__mlSidebarApp === "startRun" && frame && typeof d.task === "string" && (d.task.trim() || cleanFiles(d.files))) {
        // `hud` is the verbosity hint (quiet → stay silent mid-run; progress → one short line between steps), `model`
        // the composer's per-call pick, `vision:true` its per-call native-vision override.
        const payload = {
            task: d.task,
            maxSteps: typeof d.maxSteps === "number" ? d.maxSteps : undefined,
            model: typeof d.model === "string" && d.model.trim() ? d.model.trim() : undefined,
            vision: d.vision === true ? true : undefined,
            stream: d.stream === true ? true : undefined,
            images: cleanImages(d.images),
            // Checked again by the worker (`startUserRun`, as an "agent" run): this only drops what is not a file.
            files: cleanFiles(d.files),
            // The values the person chose to send as is: tokens the worker checks again, and honours from this frame only.
            asIs: cleanAsIs(d.asIs),
            elementContext: (d.elementContext && typeof d.elementContext.selector === "string") ? d.elementContext : undefined,
            hud: agentHud,
            surface: promptSurface(),
        };
        // A run the person started here is kept unless they turned that off; a run started from CODE is not.
        try {
            void chrome.runtime.sendMessage({ type: "USER_START_RUN", payload, keep: persistUiRuns })
                .then((r: { error?: string } | undefined) => { if (r?.error) { console.warn("window.ml: the run did not start:", r.error); toApp({ __mlStartRefused: r.error }); } })
                .catch(() => { /* worker gone */ });
        } catch { /* extension context gone */ }
        return;
    }
    // The session composer: drive a live createAgent session by hash. Relayed to the PAGE, which decides
    // from the handle's live state whether to STEER (say) or start a new turn (run), or cancels the run.
    // Origin-checked (real iframe); reaches only this page's own handle registry — nothing cross-origin.
    // Allow an IMAGE-ONLY send (a pasted screenshot with no text) — not just non-empty text.
    if (d.__mlSidebarApp === "sessionSend" && frame && typeof d.hash === "string" && typeof d.text === "string") {
        // An `elementContext` (from the right-click "Add to current run") lets an image-less/text-less send
        // through — the element reference IS the payload; the page folds it into the appended message.
        const elementContext = (d.elementContext && typeof d.elementContext.selector === "string") ? d.elementContext : undefined;
        const files = cleanFiles(d.files);
        if (d.text.trim() || cleanImages(d.images) || elementContext || files) {
            const body = { hash: d.hash, text: d.text, images: cleanImages(d.images), elementContext, surface: promptSurface() };
            // The worker drives a run it built; anything else (a run or chat this page built) is the page's, which gets
            // text files only: the worker refuses a PDF for a run it does not hold before this falls back.
            const pageFiles = textFiles(files);
            const asIs = cleanAsIs(d.asIs);
            // `asIs` goes to the worker only: the page fallback builds a turn the worker never scrubbed, so it gets no exemption.
            workerFirst({ ...body, ...(files ? { files } : {}), ...(asIs ? { asIs } : {}), action: "send" }, () => whenOpen(() => toPage({ __mlSessionSend: { ...body, ...(pageFiles ? { files: pageFiles } : {}) } })));
        }
        return;
    }
    if (d.__mlSidebarApp === "continueRun" && frame && typeof d.hash === "string") {
        // "Continue (+N steps)" on a step-capped run — resume it (fresh budget) with no follow-up text. A budget
        // the person picked rides along; anything that is not a number is simply not forwarded, as with startRun.
        const steps = stepBudget(d.maxSteps);
        const body = { hash: d.hash, ...(steps ? { maxSteps: steps } : {}) };
        workerFirst({ ...body, action: "continue" }, () => whenOpen(() => toPage({ __mlContinueRun: body })));
        return;
    }
    if (d.__mlSidebarApp === "sessionCancel" && frame && typeof d.hash === "string") {
        // Belt-and-suspenders: a background-hosted run is the SW's — abort its controller DIRECTLY from this
        // content script (chrome.runtime), so Stop works even if the page-side agentRegistry round-trip
        // (__mlCancelSession → injected) can't resolve the hash (a re-adopt that didn't re-register it). Harmless
        // no-op if it's not a live run. The page message still handles a page-hosted chat/handle session.
        chrome.runtime.sendMessage({ type: "CANCEL_RUN", payload: { runId: d.hash } });
        whenOpen(() => toPage({ __mlCancelSession: { hash: d.hash } }));
        return;
    }
    // The card app posts its AUTHORITATIVE resolved theme (config.theme, auto→OS, resolved inside the
    // iframe where matchMedia is reliable). The acrylic wrap is drawn here, page-side, and our own
    // matchMedia is unreliable on some hosts (GitHub reports light in the content-script world) — which
    // painted a white acrylic behind the transparent card. Trust the app's value. Origin-checked.
    if ((d.__mlSidebarCardTheme === "dark" || d.__mlSidebarCardTheme === "light") && frame) {
        appThemeOverride = d.__mlSidebarCardTheme;
        applyCardTheme();
        return;
    }
    // The off-mode card app tells us its desired visual state (hidden / toast / expanded) — it alone
    // knows whether there's a pending approval or a final answer worth showing. We drive the container's
    // size + reveal (a CSS transition). Origin-checked: only the real card iframe.
    if (typeof d.__mlSidebarCard === "string" && frame) {
        if (cardWrap) {
            // Frost the acrylic IN on a hidden→visible reveal (the card popping up from nothing). Re-trigger
            // the one-shot animation cleanly: remove the class, force a reflow, re-add it, then clear it after.
            if (cardWrap.dataset.state === "hidden" && d.__mlSidebarCard !== "hidden") {
                cardWrap.classList.remove("ml-materialize");
                void cardWrap.offsetWidth;   // reflow → the animation restarts even if it just ran
                cardWrap.classList.add("ml-materialize");
                // Cleared once the frost has run (1.1 s), not on a 900 ms timer that cut its last fifth.
                stopMaterialize();
                const wrap = cardWrap;
                stopMaterialize = afterOwnAnimations(wrap, () => wrap.classList.remove("ml-materialize"));
            }
            cardWrap.dataset.state = d.__mlSidebarCard; layoutCard();
        }
        return;
    }
    // The card app reports its TRUE content height (a cross-origin iframe can't auto-size) → fit the card
    // to it, capped. This just tracks the content size; it does NOT touch a manual override (drag /
    // Show-work expand) — that's discarded only on a genuine NEW EVENT (see the card-feed path above) so
    // the noisy ResizeObserver stream can't snap-back-glitch a drag.
    if (typeof d.__mlSidebarCardH === "number" && frame) {
        cardAutoH = d.__mlSidebarCardH; layoutCard();
        return;
    }
    // The caption pill (orbprose) reports its natural text width so the shell can fit the pill to it (cardW
    // clamps to the max). Only re-layout when we're actually in that state — a stale measurement from a
    // just-finished caption must not resize the expanded/toast card.
    if (typeof d.__mlSidebarCardW === "number" && frame) {
        cardProseW = d.__mlSidebarCardW;
        if ((cardWrap?.dataset.state || "") === "orbprose") layoutCard();
        return;
    }
    // "Show work" toggled: release any manual drag override and re-fit to the new content (capped) — the
    // trace appearing/disappearing changes the reported content height, so it slides to exactly fit (a
    // short trace stops at its content, a long one caps + scrolls). No forced max → no empty space.
    // A start card is up (or gone): the container goes solid while it asks, so the card's own occlusion check reads it.
    if (typeof d.__mlSidebarCardSolid === "boolean" && frame) {
        if (cardWrap) cardWrap.dataset.solid = d.__mlSidebarCardSolid ? "1" : "";
        return;
    }
    if (typeof d.__mlSidebarCardExpand === "boolean" && frame) {
        cardManualH = null;
        layoutCard();
        return;
    }
    // Grab-drag the HUD: the app pointer-captures the pill/head (works for mouse AND touch) and streams
    // movement DELTAS (frame-independent — the moving iframe can't shift them under itself). We move the
    // container 1:1 (no-anim), then on drop snap to the NEAREST corner (animated) and persist it.
    if (d.__mlSidebarCardGrab && cardWrap && frame) {
        const r = cardWrap.getBoundingClientRect();
        cardDrag = { left: r.left, top: r.top };
        // The grab landed at (gx,gy) within the card (iframe-local ≈ card-local). Remember the cursor's
        // page position and the fraction it grabbed, so `move` can keep that point under the cursor even
        // when the card resizes (pill→orb) mid-drag.
        const g = d.__mlSidebarCardGrab as { gx?: number; gy?: number };
        const gx = g && typeof g === "object" ? (g.gx || 0) : 0;
        const gy = g && typeof g === "object" ? (g.gy || 0) : 0;
        dragCursor = { x: r.left + gx, y: r.top + gy };
        dragFrac = { fx: r.width ? gx / r.width : 0.5, fy: r.height ? gy / r.height : 0.5 };
        cardWrap.classList.add("no-anim");
        // Arm the escaped-pointer safety net (see the handlers). Named fns → re-arming is idempotent.
        window.addEventListener("pointermove", onWinDragMove, true);
        window.addEventListener("pointerup", onWinDragEnd, true);
        window.addEventListener("pointercancel", onWinDragEnd, true);
        return;
    }
    if (d.__mlSidebarCardMove && cardDrag && dragCursor && dragFrac && cardWrap && frame) {
        const w = cardWrap.offsetWidth, h = cardWrap.offsetHeight;
        // Track the true cursor by the deltas, then place the card so the grabbed FRACTION of the CURRENT
        // size sits under it. When the pill has collapsed to the orb, fx·(orb width) is tiny, so the orb
        // ends up under the cursor rather than pinned to the old wide-pill top-left.
        dragCursor.x += d.__mlSidebarCardMove.dx || 0;
        dragCursor.y += d.__mlSidebarCardMove.dy || 0;
        cardDrag.left = Math.max(6, Math.min(window.innerWidth - w - 6, dragCursor.x - dragFrac.fx * w));
        cardDrag.top = Math.max(6, Math.min(window.innerHeight - h - 6, dragCursor.y - dragFrac.fy * h));
        layoutCard();
        return;
    }
    if (d.__mlSidebarCardDrop && frame) {
        finalizeCardDrag();   // snap to the nearest corner (shared with the window-level safety net)
        return;
    }
    // The card app asks us to focus its iframe (an approval appeared) so Enter/Esc work without a click.
    // Moving focus is harmless — the page still can't inject a trusted keypress into this cross-origin
    // extension frame — so the keyboard gate stays unforgeable.
    if (d.__mlSidebarCardFocus && frame) {
        // REMEMBER the page element that had focus before we borrow it for the approval, so the approval
        // handler can hand it back. Skip the card's own elements (don't "restore" focus to the card) and the
        // bare body/root (nothing worth restoring). Only capture the first grab of an approval cycle.
        const active = document.activeElement as HTMLElement | null;
        if (!cardBorrowedFocus && active && active !== frame && active !== document.body && active !== document.documentElement
            && !(typeof active.closest === "function" && active.closest("#ml-sb-card"))) {
            cardBorrowedFocus = active;
        }
        try { frame.focus(); } catch { /* ignore */ }
        return;
    }
    // Right-clicked the card/pill → draw the "move to corner" menu here (the iframe would clip it). The
    // coords are iframe-local; offset by the frame's page position.
    if (d.__mlSidebarCornerMenu && frame) {
        const r = cardWrap?.getBoundingClientRect();
        const m = d.__mlSidebarCornerMenu;
        showCornerMenu((r?.left || 0) + (m.x || 0), (r?.top || 0) + (m.y || 0), typeof m.hash === "string" ? m.hash : "", !!m.live);
        return;
    }
    // The card was clicked while the menu is open (a click INSIDE the iframe can't reach the shell's own
    // outside-click handler, and the page window was already blurred by the opening right-click — so the
    // card signals the dismissal itself). Origin-checked: only the real card iframe.
    if (d.__mlSidebarCornerMenuDismiss && frame) {
        hideCornerMenu();
        return;
    }
    // The iframe app is listening. When it's the CARD (off mode, OR devtools with the coexist toggle),
    // tell it it's the card surface and flush the events buffered while its iframe loaded — do NOT
    // re-handshake injected here (in off mode its bus is fed by the background stream; in devtools it was
    // already handshaked by attach(true)). OVERLAY: handshake injected.js + hand it the open state.
    if (d.__mlSidebarApp === "chartKeys" && frame) {
        chartKeys = Array.isArray(d.keys) ? d.keys.filter((k: unknown) => typeof k === "string") : [];
        return;
    }
    if (d.__mlSidebarApp === "ready" && frame) {
        // Either surface can hold the chart, and this shell relays its keys in both — say so, so the chart's
        // key hints can promise them without a click.
        toApp({ __mlSidebarKeyRelay: true });
        if (hudActive()) {
            cardReady = true;
            toApp({ __mlSidebarSurface: "card" });
            for (const ev of bgRing) toApp(ev);
            bgRing.length = 0;
            if (composerPendingOpen) { composerPendingOpen = false; toApp({ __mlSidebarComposer: "open" }); if (composerPendingCtx) { toApp({ __mlComposerElement: composerPendingCtx }); composerPendingCtx = null; } try { frame.focus(); } catch { /* ignore */ } }
            if (showRunPending) { toApp({ __mlShowRun: { hash: showRunPending } }); showRunPending = ""; }
            if (addToRunPending !== undefined) { toApp({ __mlAddToCurrentRun: { ctx: addToRunPending } }); addToRunPending = undefined; try { frame.focus(); } catch { /* ignore */ } }
            return;
        }
        overlayReady = true;
        // Once the gate opens, even if it opens later: an app that loaded first must not leave the bus un-live.
        whenEverOpen(() => toPage({ __mlSidebar: "ready" }));
        // Flush debug events buffered while the overlay iframe loaded (the replayed history of a re-adopted
        // run) — in order, so the fresh sidebar rebuilds the whole session, not an empty list.
        for (const ev of bgRing) toApp(ev);
        bgRing.length = 0;
        toApp({ __mlSidebarOpen: panel?.classList.contains("open") ?? false });
    }
}

// Tell the iframe app when the panel slides open/closed (it gates polling on this).
function toggleOpen(): void {
    const open = panel?.classList.toggle("open") ?? false;
    toApp({ __mlSidebarOpen: open });
}

const setWidth = (w: number): void => { if (panel) panel.style.width = `${Math.round(w)}px`; };

function startResize(e: PointerEvent): void {
    e.preventDefault();
    const handle = e.currentTarget as HTMLElement;
    handle.classList.add("drag");
    if (frame) frame.style.pointerEvents = "none";   // let drag events cross the iframe
    const onMove = (ev: PointerEvent) =>
        setWidth(Math.max(MIN_W, Math.min(window.innerWidth * 0.95, window.innerWidth - ev.clientX)));
    const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        handle.classList.remove("drag");
        if (frame) frame.style.pointerEvents = "";
        const w = panel ? parseInt(panel.style.width, 10) : 0;
        if (w) chrome.storage.local.set({ [WIDTH_KEY]: w });
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
}

// Tell injected.js debug is on: `present` (start buffering), plus — in devtools mode, which
// has no iframe app to hand back `ready` — `ready` right away so it goes live. Re-sent on
// injected's `hello` too, so a page-load race (injected's async <script> not yet listening
// when we first post) can't strand it un-live. Idempotent (bus guards a double replay).
// Only once the worker has said this page may hear from us (page-gate.ts): a hidden page has no injected.js to tell, and
// the post itself would tell it the extension is there (SITE_PRESENCE.md step 2).
function handshake(): void {
    whenEverOpen(() => {
        toPage({ __mlSidebar: "present" });
        // Only the overlay has an iframe app to hand back `ready`; everywhere else the bus goes live at once. An overlay
        // whose app is already up says `ready` again too: injected.js put in after the page loaded (an origin allowed
        // since, a person's run) missed the one the app's handshake sent.
        if (mode !== "overlay" || overlayReady) toPage({ __mlSidebar: "ready" });
    });
}

/**
 * THE CHART'S KEYS, RELAYED FROM THE PAGE. Hovering the panel's chart does not move focus, and the browser
 * delivers keys only to the focused document — so the chart's hint offered ↑↓ and the keys scrolled the page
 * until you clicked into the panel. While the pointer is on a plot the app tells us which keys it would use, and
 * this takes exactly those from the page and hands them in. The page keeps its focus: taking focus on hover
 * would blur whatever the page had focused, closing its open menus and pulling the caret out of a text field
 * just because the mouse crossed the panel. A key typed INTO an editable field is never taken.
 */
function relayChartKey(e: KeyboardEvent): void {
    if (!chartKeys.length || !frame || !chartKeys.includes(e.key) || e.isComposing) return;
    if (e.key !== "Escape" && (e.altKey || e.ctrlKey || e.metaKey)) return;
    const t = (e.composedPath()[0] ?? e.target) as HTMLElement | null;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName ?? ""))) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    toApp({ __mlSidebarChartKey: e.key });
}

/** The pointer is on the PAGE, so it is not on the panel: events over the panel's iframe go to the iframe. Relayed so
 *  the panel lets go of what it was hovering — a chart holding its axis (`chartHeld`, resource-chart.tsx) and every
 *  tooltip (pointer-gone.ts): the iframe itself is told nothing when the pointer leaves it, not a `pointerleave` and
 *  not even a change of `:hover` (measured). ONE message per crossing: the panel says when the pointer came in
 *  (`pointerIn`, over the private port), and the first page move after that is the way out. A time throttle here lost the exit that came
 *  within half a second of the previous one, and that tip then stayed up for good. */
let pointerInPanel = false;
function relayPointerOut(): void {
    if (!frame || !pointerInPanel) return;
    pointerInPanel = false;
    toApp({ __mlSidebarPointerOut: true });
}

// Start listening to injected.js (the page channel). `handshakeInjected` is true for the overlay/devtools surfaces
// (bring injected.js live + clear the stale DevTools-panel buffer); false for OFF mode, whose card is
// fed by the background stream, not injected's bus — so injected stays dormant and off keeps its
// near-zero footprint (just this idle listener, waiting for a background run). The exception is OFF with
// `listPageSessions`, which the person turned on to see this page's own sessions in the chat page.
function attach(handshakeInjected: boolean): void {
    onPage(onWindowMessage);
    window.addEventListener("keydown", relayChartKey, true);
    window.addEventListener("pointermove", relayPointerOut, { capture: true, passive: true });
    if (handshakeInjected) {
        try { void chrome.runtime.sendMessage({ type: "ML_DEBUG_RESET" }).catch(() => {}); } catch { /* context gone */ }
        handshake();
    }
}

function mountOverlay(): void {
    if (shellHost) return;
    // Host the shell's chrome (container/tab/resize/iframe) inside a shadow root
    // so the page's CSS can't bleed into it (e.g. a global `div { opacity: .8 }`,
    // as example.com actually ships). `all: initial !important` on the shadow host
    // (HOST_STYLE) blocks page rules that target the host element itself, the
    // page's `!important` ones included. The root is CLOSED: the page cannot reach
    // our nodes, the iframe or our stylesheet through the host, nor put a
    // `:host{…!important}` rule inside it, which would beat that inline style.
    // Secrets still live in the iframe (its own extension origin), not in this shell.
    shellHost = document.createElement("div");
    shellHost.id = SB_ROOT;
    markOwnHost(shellHost);
    shellHost.style.cssText = HOST_STYLE;
    const root = shellHost.attachShadow({ mode: "closed" });
    shellRoot = root;

    const style = document.createElement("style");
    style.id = SB_STYLE;   // the mark sw-cdp.ts tells our root by (ids.ts)
    style.textContent = NO_DRAG_CSS + SHELL_CSS;
    root.append(style);

    panel = document.createElement("div");
    panel.id = SB_HOST;

    const tab = document.createElement("button");
    tab.id = SB_TAB;
    tab.textContent = "ml · debug";
    tab.classList.add("ml-tt");
    tab.append(tip("window.ml debug"));
    tab.addEventListener("click", toggleOpen);

    const body = document.createElement("div");
    body.id = "ml-sb-body";
    const resize = document.createElement("div");
    resize.id = "ml-sb-resize";
    resize.classList.add("ml-tt");
    resize.append(tip("Drag to resize"));
    resize.addEventListener("pointerdown", startResize);
    closeHostPort();
    frame = document.createElement("iframe");
    frame.id = SB_FRAME;
    frame.allow = "clipboard-write";   // delegate the Clipboard API into the extension iframe
    frame.src = chrome.runtime.getURL("sidebar.html");
    body.append(resize, frame);

    panel.append(tab, body);
    root.append(panel);
    (document.documentElement || document.body).append(shellHost);
    ownSheets.set(root, { style, sheet: sheetText(style) });
    topLayer.promote(shellHost);

    chrome.storage.local.get({ [WIDTH_KEY]: DEFAULT_W }, (d: any) => setWidth(d[WIDTH_KEY] || DEFAULT_W));
}

// Lazily bring up the off-mode approval card: a separate shadow host holding the acrylic container +
// the SAME sidebar.html iframe (so SET_APPROVAL stays unforgeable — it's the real extension origin).
// Called on the first background-run event; starts hidden and is revealed by the app posting a state.
function mountCard(): void {
    if (cardHost) return;
    cardHost = document.createElement("div");
    cardHost.id = SB_CARD;
    markOwnHost(cardHost);
    cardHost.style.cssText = HOST_STYLE;
    const root = cardHost.attachShadow({ mode: "closed" });
    cardRoot = root;
    const style = document.createElement("style");
    style.id = SB_STYLE;   // the mark sw-cdp.ts tells our root by (ids.ts)
    style.textContent = NO_DRAG_CSS + CARD_CSS + LIGHTBOX_CSS;   // the card shadow also styles the lightbox (drawn here in card-only modes)
    root.append(style);

    cardWrap = document.createElement("div");
    cardWrap.id = `${SB_CARD}-wrap`;
    cardWrap.dataset.state = "hidden";
    applyCardTheme();    // acrylic follows the app's resolved theme, not the OS
    applyCardCorner();   // anchor to the configured corner
    closeHostPort();
    frame = document.createElement("iframe");
    frame.id = `${SB_CARD}-frame`;
    frame.allow = "clipboard-write";
    frame.src = chrome.runtime.getURL("sidebar.html");
    const handle = document.createElement("div");
    handle.id = `${SB_CARD}-resize`;
    handle.title = "Drag to resize · double-click to auto-fit";
    handle.addEventListener("pointerdown", startCardResize);
    handle.addEventListener("dblclick", () => { cardManualH = null; layoutCard(); });   // back to auto-fit
    const handleX = document.createElement("div");
    handleX.id = `${SB_CARD}-resize-x`;
    handleX.title = "Drag to resize · double-click for the default width";
    handleX.addEventListener("pointerdown", startCardResizeX);
    handleX.addEventListener("dblclick", () => {
        cardManualW = null; layoutCard();
        try { chrome.storage.local.remove(CARD_W_KEY); } catch { /* opaque origin */ }
    });
    // A width the user chose survives the page, so restore it before the first reveal — arriving late would
    // make the card visibly jump from the default to the chosen size.
    try { chrome.storage.local.get({ [CARD_W_KEY]: 0 }, (d: any) => { if (d[CARD_W_KEY]) { cardManualW = d[CARD_W_KEY]; layoutCard(); } }); } catch { /* opaque origin */ }
    cardWrap.append(frame, handle, handleX);
    root.append(cardWrap);
    (document.documentElement || document.body).append(cardHost);
    ownSheets.set(root, { style, sheet: sheetText(style) });
    topLayer.promote(cardHost);
    layoutCard();   // position the (hidden) card at its corner up front, so the first reveal FLIES from there
}
function unmountCard(): void {
    if (!cardHost) return;
    hideCornerMenu();
    topLayer.release(cardHost);
    cardHost.remove();
    closeHostPort();
    cardHost = cardWrap = frame = null;   // `frame` is the card iframe in off mode
    if (cardRoot) ownSheets.delete(cardRoot);
    cardRoot = null;
    cardReady = false;
    composerPendingOpen = false;
    composerPendingCtx = null;
    bgRing.length = 0;
}

// Right-click "ask about this": remember the leaf the user right-clicked (capture phase, so a page's own
// contextmenu handler can't pre-empt us). Resolved into a semantic container + clean context on the
// background's ML_ASK_ABOUT_THIS cue, below, then the Commander opens pre-loaded with it.
let lastAskEl: Element | null = null;
addEventListener("contextmenu", e => { const t = e.target; if (t instanceof Element) lastAskEl = t; }, true);
/** The last right-clicked element's semantic container and clean context, or null (none, or it is gone). */
function rightClickedContext(): ElementContext | null {
    if (!lastAskEl || !lastAskEl.isConnected) return null;
    try { return domToContext(resolveContextContainer(lastAskEl), lastAskEl); } catch { return null; }   // a plain composer
}

// The Spotlight command bar: mount the HUD card on demand (even with no run) and tell its app to open
// the composer, so the user can START a run from the keyboard OR a right-click. Buffered until the iframe
// handshakes. Only where the HUD lives (off / devtools-coexist) — overlay has its own surface (a follow-up).
let composerPendingOpen = false;
/**
 * Offer a session action (a message, or Continue) to the WORKER first: a run it built is driven from there, so the
 * page never carries the person's message. Anything it does not own (a run or chat the page built) falls back to the
 * page, which still drives those. A worker that cannot be reached is treated as "not mine".
 * @param payload the action, as USER_RUN_ACTION carries it
 * @param toPage the page route, taken when the worker declines
 */
function workerFirst(payload: Record<string, unknown>, toPage: () => void): void {
    try {
        void chrome.runtime.sendMessage({ type: "USER_RUN_ACTION", payload })
            .then((r: { data?: string | null; refused?: string } | undefined) => { if (!r?.data && !r?.refused) toPage(); })
            .catch(toPage);
    } catch { toPage(); }
}

let composerPendingCtx: ElementContext | null = null;   // a right-click's resolved context, if any
let addToRunPending: ElementContext | null | undefined = undefined;   // "Add to current run" ctx awaiting the app's ready
let showRunPending = "";   // state: ui (the run whose start card the popup's Show asked for, awaiting the app's ready)

/**
 * The popup's Show (SITE_ACCESS_SLICE3.md 1.3): bring up the card of the run whose start ask waits on this tab. The
 * worker sends it only for an ask it holds on this tab; on a surface with no card in the page (the DevTools panel alone)
 * there is nothing to open, and in the overlay the panel slides open.
 * @param runId the run the ask belongs to
 */
function showStartAsk(runId: string): void {
    if (mode === "overlay") { if (panel && !panel.classList.contains("open")) toggleOpen(); return; }
    if (!hudActive()) return;
    if (!cardHost) mountCard();
    // No focus: a start card never takes it, so the page's own Enter cannot land on Allow (attack 19).
    if (cardReady && frame) toApp({ __mlShowRun: { hash: runId } });
    else showRunPending = runId;   // flushed on the app's ready
}
function openComposer(ctx: ElementContext | null = null): void {
    if (!hudActive()) return;
    // A Commander run always has python_exec, so start Pyodide while the person is still typing (see the
    // background's PYTHON_PREWARM). Its own type: PYTHON_PREWARM is what a PAGE sends, which the origin gate refuses on an
    // unapproved site, and the background cannot tell this shell from the page it is in.
    try { chrome.runtime.sendMessage({ type: "USER_PYTHON_PREWARM", payload: { trigger: "commander" } }).catch(() => { /* no worker */ }); } catch { /* context gone */ }
    if (!cardHost) mountCard();
    if (cardReady && frame) {
        toApp({ __mlSidebarComposer: "open" });
        if (ctx) toApp({ __mlComposerElement: ctx });
        try { frame.focus(); } catch { /* ignore */ }
    } else { composerPendingOpen = true; composerPendingCtx = ctx; }   // flushed on the app's `ready`
}

// Detach everything: remove the overlay/card DOM (if any), drop the listener, and — only if we brought
// injected.js live (overlay/devtools) — tell it debug is off (stop emitting + drop its ring).
function teardown(): void {
    hideLightbox();
    hideHighlight();
    if (shellRoot) ownSheets.delete(shellRoot);
    if (shellHost) { topLayer.release(shellHost); shellHost.remove(); shellHost = panel = frame = shellRoot = null; closeHostPort(); }
    unmountCard();
    offPage(onWindowMessage);
    window.removeEventListener("keydown", relayChartKey, true);
    window.removeEventListener("pointermove", relayPointerOut, true);
    chartKeys = [];
    // Only a live bus needs switching off (off mode leaves it dormant unless `listPageSessions`). `mode` is
    // still the OLD surface here (applyMode tears down before advancing).
    if (busLive() && gateOpen()) toPage({ __mlSidebar: "gone" });
}

// The single entry point for the three debug surfaces. `off` draws nothing up-front and leaves
// injected's bus dormant — it just listens for a background-hosted run and mounts the corner card
// lazily. `overlay` mounts the in-page shell (whose iframe app hands back the `ready`) once the origin is visible. `devtools`
// forwards the stream to the background (for the DevTools panel) but draws NO overlay — attach()/
// handshake() posts `ready` itself (no iframe app to wait for).
let mode: DebugMode = "off";
let started = false;   // force the first applyMode to run even when the stored mode equals the initial "off"
function applyMode(next: DebugMode): void {
    if (started && next === mode) return;
    started = true;
    teardown();
    mode = next;
    if (mode === "off") { attach(listPageSessions); return; }   // listen for a background run; the card mounts lazily
    attach(true);
    // Only on a page whose origin may use window.ml, on the worker's word: a hidden page gets no overlay, a run there
    // included, whose card is the side panel (SITE_PRESENCE gap 7). A mode changed back before then mounts nothing.
    if (mode === "overlay") whenVisible(() => { if (mode === "overlay") mountOverlay(); });
}

// The off-mode card's acrylic must match the APP's resolved theme (config.theme, auto → OS), so a
// user who forces one theme doesn't get mismatched (e.g. dark text on a dark acrylic). We resolve the
// same way prefs.ts does and stamp it on the wrap; the CARD_CSS keys the acrylic off [data-theme].
let rawTheme = "auto";
// The app (inside the iframe) posts its authoritative resolved theme, which overrides
// this initial guess (appThemeOverride). We keep a guess only so the acrylic isn't
// unset before the app boots. NB: this content-script window's matchMedia is
// unreliable on some hosts (GitHub reports light) — hence the app-authoritative post.
let appThemeOverride: "dark" | "light" | null = null;
const themeMedia = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
function applyCardTheme(): void {
    const guess = (rawTheme === "light" || rawTheme === "dark") ? rawTheme : (themeMedia?.matches ? "dark" : "light");
    if (cardWrap) cardWrap.dataset.theme = appThemeOverride ?? guess;
}
function applyCardCorner(): void { if (cardWrap) { cardWrap.dataset.corner = cardCorner; layoutCard(); } }   // re-anchor + animate to it
themeMedia?.addEventListener("change", applyCardTheme);   // "auto" follows the OS
// Keep the card pinned to its corner / centred when the viewport resizes (position is computed, not CSS-anchored).
window.addEventListener("resize", () => { if (cardWrap) layoutCard(); });

// Capture injected.js's messages (the page channel) SYNCHRONOUSLY from module load — BEFORE the async storage.get below picks the
// surface and attach()es the real listener. A cross-page re-adopt streams the run's replayed history the
// instant injected.js announces itself (PAGE_ADOPT_HELLO → CONTENT_READY → a ML_DEBUG_TO_PAGE burst), and
// on a fast cached same-origin nav (GitHub) that burst can land before the storage.get resolves — dropping
// the run's `agent` start so the corner card never mounted (the DevTools panel, fed by a surviving port, was
// unaffected: the reported "HUD gone after nav"). Queue everything until the mode is known, then replay it
// through onWindowMessage so nothing is lost. onWindowMessage's own guards (mode/frame) make a
// replayed event idempotent; no message can arrive mid-callback, so nothing is double-handled.
let startupQueue: ChannelMessage[] | null = [];
const captureStartup = (e: ChannelMessage): void => { if (startupQueue) startupQueue.push(e); };
/** The worker's events that arrived over chrome.runtime before the mode was known, replayed after the window's. */
const workerStartup: unknown[] = [];
onPage(captureStartup);
chrome.storage.sync.get({ debugMode: "off", theme: "auto", cardCorner: "bottom-right", agentHud: "progress", agentHudInDevtools: false, listPageSessions: false, persistUiRuns: true, pierceClosedShadow: true }, (cfg) => {
    pierceClosed = cfg.pierceClosedShadow !== false;
    listPageSessions = !!cfg.listPageSessions;
    persistUiRuns = cfg.persistUiRuns !== false;
    rawTheme = (cfg.theme as string) || "auto";
    cardCorner = (cfg.cardCorner as string) || "bottom-right";
    agentHud = (cfg.agentHud as string) || "progress";
    agentHudInDevtools = !!cfg.agentHudInDevtools;
    applyMode(cfg.debugMode as DebugMode);   // attaches the real onWindowMessage listener (overlay/devtools/off)
    offPage(captureStartup);
    const queued = startupQueue; startupQueue = null;
    if (queued) for (const e of queued) onWindowMessage(e);   // replay anything that arrived before we were ready
    for (const ev of workerStartup.splice(0)) feedDebug(ev, true);
});
chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    if (changes.theme) { rawTheme = (changes.theme.newValue as string) || "auto"; applyCardTheme(); }
    if (changes.cardCorner) { cardCorner = (changes.cardCorner.newValue as string) || "bottom-right"; applyCardCorner(); }
    if (changes.agentHud) agentHud = (changes.agentHud.newValue as string) || "progress";
    if (changes.pierceClosedShadow) pierceClosed = changes.pierceClosedShadow.newValue !== false;
    if (changes.persistUiRuns) persistUiRuns = changes.persistUiRuns.newValue !== false;
    if (changes.agentHudInDevtools) {
        agentHudInDevtools = !!changes.agentHudInDevtools.newValue;
        // Turned OFF while a devtools card is up → drop it (turning ON takes effect on the next run).
        if (!hudActive() && cardHost) unmountCard();
    }
    if (changes.listPageSessions) {
        const next = !!changes.listPageSessions.newValue;
        // Only off mode changes anything: a debug surface keeps the bus live either way.
        if (next !== listPageSessions && started && mode === "off") {
            if (next) {
                listPageSessions = true;
                try { void chrome.runtime.sendMessage({ type: "ML_DEBUG_RESET" }).catch(() => {}); } catch { /* context gone */ }
                handshake();
            } else {
                if (gateOpen()) toPage({ __mlSidebar: "gone" });
            }
        }
        listPageSessions = next;
    }
    if (changes.debugMode) applyMode((changes.debugMode.newValue || "off") as DebugMode);
});

// DevTools-panel hover-highlight (the reverse channel). The panel can't touch the inspected
// page, so its app's __mlHighlight is relayed panel → background → here (ML_HL_REMOTE), and we
// draw the box in this content script (which DOES share the page DOM). Only in devtools mode —
// the overlay gets highlights straight from its own iframe via window-message. Read-only (a
// pointer-events:none box, no page mutation), so even a spurious relay is harmless.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    // A run's event from the worker, for the card or the overlay. It comes this way, and never over the page's window,
    // so the page neither reads it nor can pass one off as the worker's (docs/spec/SITE_ACCESS.md, attack 15).
    if (msg?.type === "ML_DEBUG_TO_PAGE") { if (startupQueue) workerStartup.push(msg.event); else feedDebug(msg.event, true); return; }
    // The worker hiding the extension's UI around a trusted click, so the browser's hit-test reaches the page element
    // the act judge resolved and not our host: hide, ack, and "show" after the dispatch. Worker only. The ack is at
    // once, not after two frames: the click's hit-test reads the style the hide set, not a painted frame, and a tab in
    // the background runs no frames to wait for.
    if (msg?.type === "CLICK_HIDE" && fromWorker(sender) && typeof msg.id === "string") {
        if (msg.hidden === true) clickShot.hide(msg.id); else clickShot.show(msg.id);
        sendResponse({ ok: true }); return;
    }
    // Where the extension's UI is, for a screenshot the worker takes and masks itself: read only, for the worker only.
    if (msg?.type === "SHOT_RECTS") return answerShotRects(sender, shotRoots, sendResponse, msg);   // true: a begin answers after two frames
    // Not ours to answer (content.ts relays them to the page), but they carry a run's id to the page: claim it first.
    if (msg?.type === "ADOPT_RUN_NOW") claimForWorker(msg.payload?.runId, true);
    else if (msg?.type === "RUN_TOOL_IN_PAGE") claimForWorker(msg.payload?.runId, false);
    // The sidebar app's hello: it wants its private port (parent-channel.ts).
    if (msg?.type === "ML_HOST_HELLO" && typeof msg.nonce === "string") { openHostPort(msg.nonce, sender); return; }
    // `anyMode`: the chat page highlights on the tab a session runs on, whatever this tab's debug surface is.
    if (msg?.type === "ML_HL_REMOTE" && (mode === "devtools" || msg.anyMode === true)) showHighlight(msg.ref || null);
    // The Spotlight shortcut (background `commands` → this tab). Open the HUD composer; no-op unless the
    // HUD is the active surface (off / devtools-coexist).
    else if (msg?.type === "ML_OPEN_COMPOSER") openComposer();
    // The popup's Show, through the worker (START_ASKS): open the card a waiting start ask is on.
    else if (msg?.type === "ML_SHOW_START_ASK" && typeof msg.runId === "string") showStartAsk(msg.runId);
    // Right-click "Ask window.ml about this": resolve the last right-clicked element's semantic container
    // + clean context RIGHT HERE (the content script sees the page DOM) and open the Commander with it.
    else if (msg?.type === "ML_ASK_ABOUT_THIS") openComposer(rightClickedContext());
    // The same element for a hidden page's side panel (sw-side-panel.ts): read here, answered to the worker alone, and
    // nothing is mounted in the page.
    else if (msg?.type === "ML_ELEMENT_CONTEXT") { sendResponse({ ctx: rightClickedContext() }); return; }
    // Right-click "Add this to the current run": resolve the element the SAME way, but hand it to the app to
    // APPEND to whichever run is open (the app knows its selected/current session; the shell doesn't). The
    // app opens the composer in "append" mode, or falls back to a fresh one if nothing's open.
    else if (msg?.type === "ML_ADD_TO_CURRENT_RUN") {
        const ctx = rightClickedContext();
        if (!hudActive()) return;
        if (!cardHost) mountCard();
        if (cardReady && frame) { toApp({ __mlAddToCurrentRun: { ctx } }); try { frame.focus(); } catch { /* ignore */ } }
        else { addToRunPending = ctx; }   // flushed on the app's ready
    }
    // A session command from the worker that has to end at THIS page, and the page's answer to it — both in
    // shell-session-relay.ts, which owns the waiter map that joins the two. `true` keeps the reply channel open.
    else if (msg?.type === "ML_SESSION_TO_PAGE") { if (relaySessionToPage(msg, sendResponse)) return true; }
});
// Listening now: ask the worker for the tab's run history (the card's replay across a navigation). Not CONTENT_READY's
// job any more: the content script runs at document_start, before this script exists to hear it.
try { void chrome.runtime.sendMessage({ type: "SHELL_LISTENING" }).catch(() => {}); } catch { /* context gone */ }
