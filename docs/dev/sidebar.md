# The debug sidebar's surfaces

Implementation notes for the overlay and DevTools surfaces, `debugMode`, and shared UI components, moved out of AGENTS.md on 2026-09-12 so they are read when that code is being
changed rather than loaded into every session. AGENTS.md keeps the repository's working rules and the traps that
bite; this file keeps how the subsystem works and why it is built that way. Paths name files by their bare name,
as in AGENTS.md — they are all under `src/`.

**One disclosure, everywhere something opens (`Disclosure`, disclosure.tsx).** The panel had three of these
written three different ways — the model list's fold, the agent's system prompt and tool definitions, the
server-tool list — and all three were a pill button that injected a box into the layout on click. That reads
as content appearing rather than a section opening, gives no hint the thing can be closed, and shoves
whatever is below it. One component so the next one is free and a chevron means the same thing panel-wide.
The slide is `grid-template-rows: 0fr → 1fr`, which is the only way to animate a height nobody knows in
advance (`height: auto` does not transition); the inner child needs `min-height: 0` or a grid item refuses to
shrink below its content. Its body stays MOUNTED while closed — there has to be something to slide, and
content that only exists once open can only appear — so a landed fetch stays landed and reopening is instant.
`onOpen` fires on the opening edge only, for a section whose content has to be FETCHED (the server-tool list
still fetches on expand, never on mount). A consequence for tests: a collapsed body's rows are IN THE DOM, and
Playwright counts a clipped element as visible, so assert on the body's measured height rather than on
`toBeHidden`.

**One small chart over time that you can read (`TimeChart`, time-chart.tsx).** Stacked series against a time axis,
with a readout: pointer, tap or arrow keys snap to the nearest sample, draw a rule there and a dot on each series,
and put the time, every series' value and the total in the panel's one cursor tooltip. Points are `{ t, values }`
and series `{ key, label, cls }`; the caller says how a value and a time are written. The x axis is linear in TIME,
so uneven samples sit where they happened. The rule and the dots are HTML over the stretched SVG, because a circle
inside it would stretch into an ellipse. First user: the Storage section's history. Reach for it before drawing
another SVG over time; the resource panel's chart is deliberately not built on it (an axis with gaps, bands that
belong to models, keyboard depth).

**Two surfaces (in-page overlay + DevTools panel).** The same `sidebar-app` bundle runs
in two places: the in-page **overlay** (a content-script shadow-root shell, `shell.ts`,
hosting `sidebar.html` in an iframe) and an optional **DevTools panel** (`devtools.ts`
registers a "window.ml" panel; `panel.html`/`panel.ts` host the *same* `sidebar.html`
iframe and play the same parent-relay role the shell does). `src/sidebar/app.tsx` is
untouched between them — the panel is byte-for-byte the overlay's app. Debug events reach
the panel by an **event-agnostic ONE-WAY stream**: `injected.js` → shell (forwards
`ML_DEBUG_EVENT`) → `sw-debug.ts` keeps a per-tab ring buffer (`DEBUG_BUFFER_CAP`) + fans
out to any connected `ml-devtools` port → `panel.ts` relays into the iframe (queuing until
the app handshakes `ready`). The buffer **replays on connect** (a panel opened mid-run
catches up); a fresh shell mount sends `ML_DEBUG_RESET` so stale events don't replay after
navigation. Spec: `docs/spec/DEVTOOLS_PANEL_PLAN.md`.

**A third host: the side panel, on hidden pages only.** `sidepanel.html`/`sidepanel.ts` host the card app
(`__mlSidebarSurface: "card"`) in Chrome's side panel for a tab whose top document is hidden, where nothing of ours
may enter the page (site-access.md, "A hidden page's surface: the side panel"). It reads its tab from `?tabId=`, takes
the run's events on the `ml-sidepanel` port (the DevTools feed's buffer and replay), and relays the app's messages with
`relayAppToWorker` (`app-host.ts`), which `panel.ts` shares; only the start goes its own way, as `PANEL_START_RUN`. A
new app→parent message handled in `relayAppToWorker` reaches both. The panel page loads only while its tab is
active, and it is not among Playwright's pages.

**Debug surface (`debugMode`).** One config, three values — `"off"` / `"overlay"` /
`"devtools"` (was the `sidebar` boolean) — set in the toolbar popup or Settings → Appearance.
`shell.ts` `applyMode` drives it: `overlay` mounts the in-page shell; `devtools` **attaches
the forwarder only** (relays `__mlDebug` to the background for the panel, draws NO overlay) and
posts `__mlSidebar:"ready"` **itself** (no iframe app to hand the handshake back) so injected.js
goes live; `off` attaches nothing (zero cost). The shell still acks `__mlSidebarShot` in
devtools mode so `look` screenshots work with no overlay to hide. The surfaces are
**exclusive** — the shell forwards to the background ONLY in `devtools` mode (overlay events
stay on the page). A DevTools panel can't be un-registered, so it's always a tab; `panel.ts`
reads `debugMode` and, when it isn't the active surface (`off`/`overlay`), swaps the app for a
self-explaining note instead of a misleading empty log. **Handshake race:** injected.js
announces `__mlSidebar:"hello"` when it loads and the shell re-sends `present`/`ready` on it —
without this, the shell's immediate `ready` (devtools mode has no iframe app to wait for) could
land before injected's async `<script>` was listening, stranding the panel un-live on Ctrl+R
until a settings toggle. `bus.ts` replays its ring only ONCE per session so the re-handshake
can't double-emit.

**Keeping the extension out of a shot (`shell-shot.ts`).** Two paths. A page-hosted vision tool HIDES the sidebar with
the window handshake (`__mlSidebarShot: hide → hidden → show`), taken only from the page's own window (`e.source`), and
the hide lifts itself after 5 s if no show comes. A shot the WORKER takes (`workerShot`, `sw/worker-vision.ts`) changes
nothing on the page: it asks the shell over `chrome.tabs.sendMessage` (`SHOT_RECTS`, top frame, pinned to the shot's
`documentId`; answered only for this extension's id with no `sender.tab`, never page-relayable) for the viewport rects of
everything the shell paints (every element in its shadow roots, padded by its box shadow and outline at the furthest any
running animation takes them; the hover highlight as a band round the element that follows its outline offset, never
the element; any extension frame the page embedded). The shell WATCHES from a "begin" to an "end" round the capture: a
read on every frame and one after every write to its hosts and roots (a MutationObserver runs before the next paint, so
a move the page undoes between frames is still seen), and the begin answers only after two painted frames, so the
screen holds nothing painted before the watch. The worker paints every place seen opaque grey (`sw/shot-mask.ts`). Why
not hide: an inline hide is page-owned DOM, so a stylesheet overrides it, a MutationObserver times every shot, and a page
that blocks its main thread holds the ack.

**Keeping the extension out of a click (SITE_PRESENCE gap 8).** The act judge hit-tests a point with our hosts hidden
(`withHiddenSidebar`, locate.ts), so a trusted click has to reach the same element: `cdpClick` (sw-cdp.ts) sends the
shell `CLICK_HIDE` (top frame, worker only, an id per click), waits for its ack, dispatches, and shows. The shell
acks at once (the hit-test reads the style, and a background tab paints no frames to wait for). A tab with no shell
is clicked as before; a shell that does not ack within 500 ms gets the click REFUSED, since our UI may still cover the
point. Every hide is `setHostHidden` (`dom/host-hide.ts`): `visibility: hidden !important`, since a plain one loses to
the hosts' own `all: initial !important` and the hit-test returns the host. The page's shot and each click hold the
hide on their own (`shotHolders`, shell.ts; `clickHideGate`, shell-shot.ts), so neither the page's `show` nor another
click's show brings our UI back under a click; each click's hide lifts itself after 2 s, and does not pin the scroll
the way a shot does (the click may scroll the page).

The roots are closed (below), but the hosts sit in the page's document, so the page can still act on the hosts, their
ancestors and the top layer. What the shell cannot bound
is `tampered` and refused with one fixed sentence: a host moved off the root element (into a frame of the page's), an
element of ours carried out of its root, a stylesheet in a root that is not ours (an element or an adopted sheet), a rule
of ours edited through the CSSOM, and a reflection, filter or text shadow on our UI (our styles use none); on the html
element a reflection or an SVG filter. A blur or drop shadow on html is bounded and padded round every rect. A shell that
does not answer within 1 s is a refusal; a mask over 60% of the shot is a refusal naming why: the page's styles (zoom,
scale, translate, rotate, a host transform), the UI moving during the shot, or only otherwise what the person can put
away (the image viewer, a near-full sidebar or card). sidebar.html is web-accessible, so a page can frame it anywhere;
the app mounts only once the shell that framed it hands it its port (`parent-channel.ts` `awaitHost`), so the page's
frame is empty and transparent. The hosts carry an inline `all: initial !important` (`HOST_STYLE`), which no page
stylesheet beats, timed or not; a `:host` rule inside our root would, and the closed roots keep the page from putting one
there. The checks for a stylesheet or rule in our root stay as a second line. The highlight's translucent tint over the
outlined element stays in the shot.

**The shadow roots are CLOSED.** All three (`#ml-sb-root`, `#ml-sb-card`, and the highlight's anonymous host) are attached with `mode:
"closed"` in the content script's isolated world, and the shell keeps its own reference to each (`shellRoot`,
`cardRoot`, `hlRoot`): our code never reads `.shadowRoot`, which is null in every world. What the page cannot get, each a
test in `tests/e2e/site-access.spec.mjs` (attack 17): a root through the host, a global or an expando, an event's target
or `composedPath()`, a mutation record, focus, the selection or a hit test; the card's iframe (a frame in a shadow tree is
not in `window.frames` either); a `:host` rule inside a root (`review-look.spec.mjs`). Two paths that bypassed the
closed root are shut with it: the app posting its theme to `window.parent` (the page heard it and got the frame's window
as the message source; it goes through `toHost` now, 16e), and the page-started `CDP_SHADOW_RESOLVE`, which pierces closed
roots and now skips a root whose host has one of our ids (`isOwnUiId`, `ids.ts`) or which holds the shell's stylesheet
(`SB_STYLE`): the host's id is the page's to rename, the inside of our root is not (17c). Nothing in our roots starts a
drag or a text selection (`NO_DRAG_CSS`, and the lightbox image is not draggable): the page's capture listener reads a
drag's `dataTransfer` at `dragstart`, which a closed root does not retarget (17d). The DOM tools never see inside our UI either:
they pierce open roots and the closed roots `shadow-patch.ts` captures in the MAIN world, and ours are attached in the
isolated world, whose `attachShadow` that patch does not wrap. That is what they want: they skipped our hosts by id before
(`isExtUiRoot`), and `queryAll(sel, true)` now reaches the hosts only.

**Reaching the roots in a test.** Playwright's selectors do not enter a closed root, so `page.locator("#ml-sb-tab")` finds
nothing. The e2e harness runs code where the shell lives: `inShell(page, (roots, arg) => …, arg)` evaluates in the
content script's isolated world of the top frame, with `roots` = `{ sidebar, card, highlight }`; `waitInShell` polls it;
`clickInShell(page, "card", sel)` clicks an element in a root with the real mouse. They call `__wmlShellRoots`, a
function the shell defines on its isolated world's global and ships in the real build, through CDP `Runtime.evaluate`
with that world's context id. The page's main world shares no object with that world, so it cannot call it; code that can
evaluate there could already reach the roots with `chrome.dom.openOrClosedShadowRoot`. The function is serialized: pass
what it needs as `arg`, and keep state for a later call on that world's `globalThis`, not the page's `window`. The app
inside the iframe is unaffected: `page.frames()` finds `sidebar.html` as before.

**The hosts live in the top layer (`shell-top-layer.ts`).** Each is `popover="manual"` and shown, so no z-index of the
page's covers it. What the page opens in the top layer after ours (a modal dialog, an element in fullscreen, a popover)
is answered by RAISING ours again (hide and show moves a popover to the top); what it does to our host (`hidePopover()`,
the attribute removed or changed, the show cancelled in `beforetoggle`) by RESTORING it. Both come out of one budget
(a burst of `RAISE_BURST`, then one per `RAISE_REFILL_MS`), so a page looping either gets a bounded number. A host the
shell put in the top layer and the page kept out is `tampered` in a shot; a page element kept ABOVE ours is not (the
rects are right whichever is on top). Traps: our three hosts stack by SHOW order now, not z-index, so a new host goes
into the keeper's `order` list where it belongs (highlight, sidebar, card), and is `release`d before it is removed.
Under a page's modal dialog or fullscreen element the browser makes everything outside it inert, ours included: the UI
is seen but takes no clicks until the page closes it. The keeper's window listeners go on when the content script
loads and stay for the page's life, so a page listener added later cannot stop an event before ours; one an inline
script added earlier can, which leaves the attribute and child-list watches (a host removed and put back fires no event)
and the 1 s poll. The page showing one of OUR hosts itself is answered by restacking all three, so it cannot reorder
them. A host found out of the top layer after the task the page took it out in (the budget spent, a cancelled show, the
poll) counts as a stray (`strays`), and a shot's watch over which that count moved is `tampered`: a host out only for the
paint of each frame is between every two of the watch's reads. A page element opened in the top layer from a CLOSED
shadow root of the page's, or whose toggle event an earlier page listener stops, is not noticed until something else
asks for a raise.

**The services seam (`services.ts`): the session views never call `chrome` or the parent frame themselves.**
The session views (agent runs, chat turns, output cells, code blocks, approvals, the composer) are shared by the
overlay, the DevTools panel and the HUD card, and by the chat page and a phone app next (`docs/spec/CHAT_PAGE.md`),
where there is no `chrome` and no parent frame. So they call `services()`: side calls to the utility model (titles,
block summaries, explain notes), answering an approval, sending to / cancelling / continuing a session, page
highlight, the lightbox, host-permission checks, sheet titles, and saving a display pref. Each ENTRY POINT installs an
implementation before it renders: `app.tsx` installs `services-ext.ts`, the same messaging these calls made inline
(the background over `chrome.runtime`, the frame's parent over `postMessage`). A test that renders a view directly is
its own entry point and installs them too (`tests/code-tools.test.mjs`); without that, every call answers "not
available here" instead of throwing. `tests/portable-session-views.test.mjs` walks the views' imports and fails on a
direct `chrome.*` call or a parent post, so the seam cannot erode. Extension-only surfaces (the HUD card's own
controls, Settings, the resource panel, the bench) still call `chrome` directly: they are not reused off the extension.

The seam also answers two QUESTIONS the views used to answer by reading the extension's own state:
`sideCalls(session)` (can a title, summary or explain call be made about this session here?) and `bench` (is there a
Python bench to hand a script to?). The extension answers the first from its utility-model setting and the second with
yes; the chat page answers from the session's runtime (its `sideCalls` capability and this client's grant) and no.
Gate an affordance on the question, never on `config.value.utilityModel`: the config is this browser's, and a session
from another runtime is glossed by that runtime's utility model or not at all.

**A session's key (`Session.hash`).** The bare 8-hex hash for the sidebar's own sessions; `runtime:hash` when a client
reduces several runtimes' events (`onDebug(ev, runtime)`), because a hash is unique only within its runtime. Every
session-keyed map (steps, asides, decided gates, summaries) uses it, so runtimes stay apart without those maps knowing.
Split a key on its LAST `:` (`bareHash`, `splitStepKey`), never `split(":")`.

**Extending the sidebar — will it work in both surfaces?** *View/read features come free:*
a new debug **event kind** (the transport forwards any `__mlDebug` payload), a new
`RenderPanel` descriptor, session UI, export, or anything using `chrome.runtime`/
`chrome.storage` renders identically in both — it's the same app. *Two things don't:*
(1) a **new message the app posts to its parent** (the app→parent protocol is
`__mlSidebarApp:"ready"`, `__mlLightbox` and the chart's `"chartKeys"`, all handled in `panel.ts` — the last
deliberately as a no-op, since DevTools cannot relay page keys) must be handled in
`panel.ts` too; (2) anything that **acts back on the page** or **sends input into the
agent** (the session composer) needs a **reverse channel** — the debug transport itself
is one-way (page→panel). The overlay can reach the page (its parent is a content script);
the panel routes `panel → background → content-script shell`, keyed by the inspected
`tabId`. **Hover-highlight uses exactly this**: the app posts `__mlHighlight`; `panel.ts`
forwards it to the background as `ML_HL_REMOTE {tabId, ref}`, which `chrome.tabs.sendMessage`s
to the tab's `shell.ts`, which draws the box in a host of its own in every mode, ANONYMOUS (SITE_PRESENCE
step 4): a random custom-element name per page session (`anonymousTag`, ids.ts), no id or class of ours on it, our
names only inside its closed root, and in the page only while a box is drawn. A test finds it with `highlightTag` and
reads the box with `highlightBox` (e2e harness.mjs); `dom.ts` tells it from page content by identity (`ownHosts`). `SET_APPROVAL` is the same shape.
The shell resolves a highlight's SELECTOR itself, in its isolated world, with the DOM tools' `queryAll` and
`chrome.dom.openOrClosedShadowRoot` for the page's closed roots (`setClosedRootReader`); only an `@pt`/`@box` token,
whose coordinates live in the main world's registry, is asked of `injected.ts` over the window (attack 18 in the spec).
The two worlds reach different closed roots: this one every closed root in the top document, the main world only those
its load-time capture saw created, and only when the run started with piercing on. So `highlightTarget` resolves with
every closed root and with none, and outlines an element only where that cannot name a different one than the click
acts on; otherwise it outlines nothing. A same-origin frame's closed roots are never read, as in the main world.
A future page-input channel would follow the pattern.

## The start card

A site asking to start its agent, keep it going past its page turn budget, or widen what it may do
(`src/sidebar/card/card-start.tsx`; the worker's half and the rules are site-access.md, "Starting agents"). One
component, `StartAskBody` (heading, the site's task quoted, its instructions behind Show) and `StartAskFoot` (the tool
lines, model, budgets and buttons), drawn by the HUD card (`hud-card.tsx`, the body in the scrolling area and the foot
in the fixed footer, so a long quote cannot push the buttons away) and by the transcript (`StartAskCard` at the end of
`AgentRunView`, for the overlay and the DevTools panel). A surface without `services().answerStart` (the chat page)
draws nothing.

- It arrives as the worker-only `agent-start-ask` notice (contract-debug.ts `SiteRunEvent`) and leaves on
  `agent-start-decided`; the reducer makes a session for an ask that has none yet (an off-mode start before anything
  ran) and drops it if the start is denied. `pageMayWrite` refuses every worker-only kind from a page, whatever the
  claim, so a page can neither draw a card nor answer one.
- The site's words are a `<pre>` of text with every invisible, bidi, tag or default-ignorable character made visible
  (`visibleControls`), folded at 12 lines, with a count of the images the site attached. Every other line is the
  worker's. The note that the page supplies its tools shows only when the run has tools the page runs (`pageTools`).
- It expires on its own at `since + expiresMs`, and when the worker answers a decision `false` (`__mlStartExpired` from
  the shell or the panel): a worker evicted while the card waited never says anything.
- No focus, no key: the card never asks the shell for focus and has no Enter or Escape. Its buttons are disabled and
  blank for `START_ARM_MS` (1 s) after it appears or its request changes, with no tooltip meanwhile.
- On the HUD card an Allow is taken only while nothing covers it: a fresh IntersectionObserver v2 (`trackVisibility`)
  at the click (`uncoveredNow`); one kept from the first paint is never told again. Chrome reports a cross-process
  frame covered when anything overlaps it, its own container's frost included, so while a start card is up the app asks
  the shell for a solid container with no resize handles (`__mlSidebarCardSolid`, `data-solid`). The overlay sidebar
  is translucent and overlapped by its own tab, so the check is not applied there (security-audit.md).
- A start card waits behind an open tool gate of another run on the HUD (`selectedRun` prefers a gate). It can be
  minimised: the pill then reads "{host} wants to start an agent", and its second line counts the asks waiting behind
  ("1 more waiting").
- A run a site started is marked by the worker's `agent-site` notice (`Session.site`): its task and its page-sent turns
  (`agent-site-say`) show the site's host where a person's message says "you". Only a run the worker marks as the
  person's (`agent-person`, a run it built) has its gates take the card's focus; any other run's, a run whose mark went
  missing included, take none (Q15, fails closed). A site's `agent-wait` puts its prompt, labelled "The site asks: ({origin})", over
  the reply box (`SiteWaitPrompt`); an `agent-note` is one dim line in the step list.

## Mermaid diagrams in model text

A ```mermaid fence in anything `markdown()` renders (a reply, an answer, prose between steps, the HUD card) is drawn as
its diagram, on the sidebar, the DevTools panel, the chat page (extension and web) and the phone app, and in the PDF.
The Markdown export keeps the source. Code: `src/mermaid/`.

- **Drawn in a sandbox, shown as an image.** `mermaid-frame.ts` runs Mermaid in `mermaid.html`, a manifest
  `sandbox.pages` entry with its own CSP (`script-src 'self'`, no eval) in the extension and an iframe with
  `sandbox="allow-scripts"` everywhere: an opaque origin with no extension APIs and no access to the page. It answers
  with SVG text (`securityLevel: "strict"`, `htmlLabels: false`, so no `foreignObject`), which the page shows as an
  `<img>`, where nothing in it can run. `mermaid-frame.js` is ~5 MB and loads only with the first diagram.
- **A cache, not a component** (`mermaid-block.ts`). A reply's HTML is replaced wholesale on every streamed token, so
  `markdown()` asks the cache as it builds: a fence drawn before comes out as its `<img>`, one never drawn comes out
  PENDING, and `installMermaid` (one `MutationObserver` per document) draws pending ones and upgrades them in place.
- **The states.** A fence still open is code: `closeStreaming` closes it as `mermaid_open`, which `markdown()` treats
  as plain code, so a half-written diagram is never sent to be drawn. Once closed inside a live reply (`.md-live` on
  `StreamingMd`) it shows a "drawing the diagram" placeholder only after `PLACEHOLDER_MS`, grows from the code's height
  to the diagram's, and fades in. Anywhere else (history, a reload) the code stays invisible until the diagram replaces
  it. A parse error leaves the code with a one-line note. A theme change redraws every diagram in the new theme.
- **Toggle and copy** are buttons in the injected HTML, handled by delegation on the document, with the panel's tooltip
  routed to them the same way.
- **The frame must be web-accessible** (`manifest.json`): the overlay is an extension frame inside a web page, and
  Chrome refuses a nested extension frame there otherwise. So ANY page can frame it and is then its `parent`: the frame
  answers only when `location.ancestorOrigins[0]` is its own origin (the extension, the web app's server, the phone's
  `file:`), posts to that origin rather than `*`, and says nothing, not even "ready", to anyone else.
- **Bounded work.** A source past `MAX_SRC` is never sent; the client and the frame each draw one diagram at a time; an
  answer whose size is not finite and within `MAX_DIM`, or whose SVG is past `MAX_SVG`, becomes the error note, checked
  where it is taken and again where the `<img>` is built (`undrawable`, mermaid-block.ts). On the installable web app the service worker passes
  `mermaid.html` to the network rather than answering it with the app page, and does not precache the 5 MB script.
- **On the phone the frame is one file with its script inline** (`buildNative` in `scripts/build-web.mjs`; the app
  writes it beside the page, `mobile/src/embed.tsx`). A sandboxed frame has an opaque origin, and Android's WebView
  refuses it any `file://` load, so a `<script src>` there never runs. Its CSP pins that one script by hash.
- **The phone gives every frame the native bridge.** react-native-webview registers `ReactNativeWebView` for origin
  `*`, the sandboxed frame and any frame nested in it included, and the app cannot tell their messages from the page's
  (both come from origin "null"). So the phone's frame runs `no-bridge.ts` as its own script AHEAD of the library's (an
  import would not do: esbuild placed it after Mermaid's body), deleting `ReactNativeWebView` and iOS's `webkit`, and
  its CSP pins both scripts by hash, which is what stops injected script reaching a fresh bridge in a nested `srcdoc`
  frame. The `webkit` half is unverified: nothing here runs iOS.
- **The PDF** (`printSession`) draws every fence in the light theme first, then `markdown(…, { diagrams: "light" })`
  writes each as its `<img>` alone: no buttons and no pending block, since nothing in a printed page runs.

## Links to a setting in model text

`[label](window-ml:<address>)` in the model's reply opens a view of the extension's own Settings
([LINKS.md](../spec/LINKS.md)). Slice 1 resolves the panel's addresses only: `setting/<key>`,
`settings/extension/<panelTab>[/<section>]` and `settings/extension/backup`. Code: `src/sidebar/links.ts`, and the
grammar in `src/link-address.ts`, which the worker shares.

- **Only the model's own prose resolves a link.** `markdown()` draws one only when given `addr`, which the reply
  (`reply.tsx`, `streaming-md.tsx`), the answer (`answer-render.tsx`) and `Prose` pass, and never inside a `>` quote,
  a code span or a fence. Tool output, descriptions and the exports call `markdown()` without it, so a link a page
  wrote stays its literal text there.
- **A button, never an `<a href>`.** It carries `data-addr`; one click handler per container (`onAddressClick`) parses
  the address again at click time and calls `services().openAddress`, so the HTML is never trusted as a route. The
  extension's chat page opens one by setting its own hash (`chat-ext.tsx`); a surface with no `openAddress` (the web
  and phone chat pages, for now) draws every link as its label.
- **On the HUD card, which draws no Settings, the worker opens the chat page at the address** (`OPEN_CHAT_PAGE`,
  `sw-open-chat.ts`), or focuses it where it is open; the popup's two buttons go the same way. The message is not in
  `HANDLE_MAP` and is refused from anything but an extension page, by the sender's URL: the card is our iframe in a
  page tab, so `sender.tab` says nothing. The URL is `chat.html` and the hash of an address `parseAddress` accepts.
- **A row is found by `data-setting="<key>"`**, a section by `data-section="<id>"`. `SETTING_PLACES` names each
  key's tab and section, and `PANEL_LAYOUT` each tab's sections with their titles (both contract-config.ts), for the
  tip and for `agent_api_docs`; `PANEL_TABS` and `PANEL_SECTIONS`, which the chat page's router reads, are views of it. `tests/setting-places.test.js` renders every tab and fails when either disagrees with the panel,
  and when a control edits neither a placed key nor something listed as not a setting.
- **The row is found in the panel's own body** (`panelBody`), not `document`: the overlay draws Settings in a shadow
  root. It is scrolled to and ringed (`set-marked`) for six seconds.


## The access tab's read (the worker side is built; the page is not)

The Session summary page's access tab will list one session's policies as the rows `POLICIES` `{ op: "session", hash }` answers
(docs/spec/POLICIES.md, "The effective view"). A session view reaches it through `services()`, never `chrome.*`: `sessionPolicies(key)`
(a read and a change subscription) and `removePolicy(key, id, confirm?)`, where `null` means unknown and a host with no gate path hides the remove.
The renderer draws what the row says and decides nothing: a widening `removal` shows its `entry` and `exposes` and sends `confirm`
only after that; the worker refuses a widening removal without it. Nothing in the seam exists in `services()` yet.

## Traps

- **An animated custom property that INHERITS restyles every element under the animated one, every frame** (`--busy-fade` on a pending step and its open cell: stopping it took a streamed run's style recalc from 732 to 382 ms over 1.5 s at 4x CPU). Give each child off the path to the element that reads it its own value, which stops the restyle there (sidebar.css, under `busy-fade`), or animate the reader itself; `tests/e2e/chat-restyle.spec.mjs` holds each to it. The measurement: `notebooks/ui/chat-restyle.ipynb`.
- **Something that leaves with an animation is removed when that animation has run, not on a timer** (`afterOwnAnimations`,
  `after-animations.ts`). A timer counts from the click and the animation from its first drawn frame; on a loaded machine they
  drift, and a timer as long as the animation, or shorter, cuts it: the approval card was unmounted half-folded at 220 ms of a
  400 ms fold. In `chat-two-execs.spec.mjs` that cut removed the running animation by which rule 4b excuses a jump drawn in the
  same frame; the jump itself comes from a long main-thread task and is drawn either way. `useCloseAnimation` and `useDismiss`
  still time from the click.
- **A `Dialog` is drawn OUT of the tree that opened it** (`dialog.tsx`): its card renders into a host appended to the caller's shadow root, to `.chat` on the chat page (for its theme), or else to the body, so no transform, `contain` or clip above the caller can offset a `position: fixed` card; on the chat page that holds only while `.chat` and its ancestors carry none of those. Context does not cross it; a tip (`.rc-tip`) stacks above every modal, so a new layer must stay under it. `tests/e2e/annotate-diff.spec.mjs` holds the maximised revises view to it.
- **`scopedHash()` is not only the open view.** It answers `scopeOverride` first (`holdScope(hash)` in `store.ts`), which a
  mounted resource panel sets for a session that is not the view's (the summary page's resources tab, via `BoxPanel`).
  Release it on unmount; code that wants "the open session" reads `view`, not `scopedHash()`.
- **A web-accessible file has two URLs (`use_dynamic_url`).** `getURL("sidebar.html")` (or `mermaid.html`) names a
  per-session URL, which is the only one a web page may load it by; the document it loads still reports the
  extension's own id (`location`, `sender.url`, `getURL("")`). So a frame inside a page is LOADED by `getURL(file)`
  and RECOGNISED by `` `${getURL("")}file` ``: the shell ignored the sidebar's hello while it compared the two
  (`openHostPort`). In Node, `new URL("chrome-extension://…").origin` is `"null"`.
- **The app talks to its host only through `parent-channel.ts`** (`toHost`, `onHostMessage`), never
  `window.parent.postMessage` or a `message` listener of its own. On a web page the overlay's and the card's parent
  window IS the page, which hears what the app posts to its parent (and gets the frame's window as the source) and can
  post into it (docs/spec/SITE_ACCESS.md, attack 16; the closed roots of attack 17 took away the other handle). There
  the app and the shell share a `MessagePort`, set up by a nonce the app sends through `chrome.tabs.sendMessage`; the
  DevTools panel, an extension page, keeps plain window messages. A run's events reach the shell over `chrome.runtime` (`ML_DEBUG_TO_PAGE`), never the page's window,
  and a page's events are admitted by `pageMayWrite` (`src/event-admission.ts`). A test opens the sidebar by clicking
  its tab and watches a background run with `watchRunEvents` (e2e harness), not by posting into the frame.
- **The one other `message` listener is the diagram frame's** (`src/mermaid/mermaid-client.ts`), and it is not a
  channel to the host: it posts only DOWN, to its own sandboxed child frame, and takes an answer only whose `source` is
  that child's window, which a page cannot fake. A page posting a forged "finished drawing" into the overlay is
  ignored (`tests/e2e/chat-mermaid-ext.spec.mjs`). Keep both halves of that if it changes.
- **Our shadow roots are CLOSED.** Shell code uses its kept reference (`shellRoot`, `cardRoot`, `hlRoot`), never
  `host.shadowRoot`, which is null; a new host is attached `mode: "closed"` and added to `__wmlShellRoots`. Never post a
  root or a node in one to the page. A test reaches them with `inShell`/`waitInShell`/`clickInShell`, not a locator.
- **Sidebar.** One app, two surfaces: a new app→parent message must also be handled in `panel.ts`, and anything
  that acts back on the page needs the reverse channel (panel → background → content shell). The shared session
  views call `services()` (`services.ts`), never `chrome.*` or the parent frame, because the chat page and a phone app
  reuse them; an entry point installs the implementation before rendering. Gate an affordance on the seam's questions
  (`sideCalls(session)`, `bench`), never on this browser's `config`. A session's key is `Session.hash`, which is
  `runtime:hash` in a multi-runtime client: split keys on the LAST `:`.
- **Transcript.** A long session is WINDOWED: only the newest `WINDOW` items are in the DOM (`transcript-window.tsx`;
  a 1000-turn chat drew 34k nodes and 1.9 MB before it). Anything that JUMPS to a step goes through `reveal`, which
  grows the window, pages the session back and reports `gone` — a citation that silently does nothing is the failure
  being prevented. The window is a plain Map bumped through `rev`, NEVER a signal read during render: a component that
  reads a signal is converted to re-render from it and stops re-rendering from the parent's `rev` cascade, which made
  live turns stop appearing while every window assertion still passed. Earlier items are drawn by a SENTINEL
  (`EarlierInThread`, `IntersectionObserver`, 800 px margin) as the reader nears the top, not by a button (kept only
  where there is no observer). The position is held by the measured delta (`growHolding` -> `holdPosition`), applied
  in a layout effect of the commit that adds the items, never from a timer. On the chat page the window drains
  before the store is asked for older pages (`onWindowDrained`), so two holders never restore the position at once.
  The measurements, and why `content-visibility: auto` is NOT shipped: `docs/dev/chat-page.md`, "A long transcript".
- **The prompt pin** (`prompt-pin.tsx`, the panel and the overlay only; `app.tsx` mounts it first in `.view`): the
  message the transcript is answering, as a zero-height sticky row once it has scrolled out. It names the message ABOVE
  where you read, not the newest, and that message may be held back by the window, so the ORDER comes from the
  session's data (`promptsOf`, keyed like the bubbles' `data-prompt`) and only the positions from the DOM
  (`pinnedPrompt`, pure). A click goes through `reveal`. The chat page has none: calm view folds the machinery
  instead. A LONG message folds by its drawn height (`UserText`, every surface), and opened it is a scroll box of
  bounded height, so the button that closes it never ends up screens below; closing puts the box back at its first
  line (an `overflow: hidden` box keeps its scroll offset). `tests/e2e/prompt-pin.spec.mjs`.

## Tooltips: the panel's, not the browser's `title`

**Shared pieces that work without the panel**, so a page with none (the bench's) imports them instead of rebuilding
them: `Hash` (copy-hash.tsx), `Disclosure` (disclosure.tsx), `Tip`, a label explained on hover (help-tip.tsx),
`Interval`, an estimate on its interval (interval-bar.tsx), `CodeBlock`, a code block with the line-number setting and
mark tooltip as props (code-block.tsx; ui-kit's `Code` fills them in from the panel), `DiffLines`, a diff's rows with
the old/new line-number gutter on the code block's surface (code-diff.tsx; a retry's diff and the bench's Spec card),
`FilterChips`, show/hide chips
(filter-chips.tsx), `LaneBars` and the lane tooltip's body `EventTipBody` (resource/event-tip.tsx; the panel's
`EventTip` wraps it in its hover), and the chart's keys, `installChartKeys` (resource-chart.tsx; the panel installs it
while open). Each imports nothing from ui-kit or the store; their CSS stays in sidebar.css, and
the bench lifts it with `sidebarRules`.
A STANDALONE page's own furniture is `Card`, a section that folds (fold-card.tsx), with the tiles, badges and buttons
around it in **page-kit.css** (src/sidebar), which such a page loads whole. Not in sidebar.css: its names (`.card`,
`.btn`, `.badge`) are short and generic, and the panel and the chat page style their own.

**RULE — use the PANEL'S tooltip, not the browser's `title`.** `cursorTipOn(text)` (ui-kit.tsx), or
`cursorTipPlain(text)` for text from outside, is the default for anything explanatory; a native `title` needs an argument for itself. Three reasons, all of them
things a reader hits rather than notices: the native one waits about a second, which on something you are
hovering to decide whether to CLICK is long enough to have given up; it renders as an OS artefact rather than
as part of the panel, and cannot show a pointer as code or wrap a sentence sensibly; and on a wide target —
a code line, a table cell, a whole row — it appears wherever the pointer is while an anchored tip can sit
half a panel away from what summoned it. `cursorTipOn` follows the cursor and is read into the one shared
floating layer (`CursorTipLayer`), which is also what makes its prose unselectable, so copying a code block
never picks up the explanation of it.

  **THREE RENDER MODES, and the caller chooses by WHOSE words they are (ruling 160).**
  - `cursorTipPlain(text)` is for text from OUTSIDE: a page's, a model's, a tool's or a server's words, a file's or a
    site's name, a label someone typed. The layer draws it as a text node (`cursorTip.value` keeps `text` with
    `plain: true`), so `[x](https://…)`, `**b**` or an image in it is shown as those characters and never drawn.
  - `cursorTipOn(string)` is for OUR OWN words. The string goes through the inline markdown renderer (`code`,
    *emphasis*, math), because a tip explaining code says `df['total']` and *why*, and backticks printed as backticks
    read as a renderer that gave up. `TipText md=…` does the same for the ANCHORED `.tt-pop` tooltips (the JSON tree's
    key descriptions are our own parameter docs).
  - `cursorTipOn(node)` draws authored JSX as itself. Outside text placed in it as children (`<>{title}</>`) is a
    text node, so a node is also a safe way to show outside text with our own markup around it.

  A tip that writes `cursorTip.value` itself (TimeChart, the session lane's idle gap) gives a `node`, or a `text`
  with `plain: true`.

  **The guard is an enumeration, not a sample** (`tests/tooltip-text.test.mjs`). It parses every file under src/
  with the compiler and holds every `cursorTipOn` argument, every `TipText md=` value and every direct
  `cursorTip.value =` write to a shape that is ours by construction: a literal, a ternary of literals, JSX, or a
  helper that returns a node (`paneTip`, `memberTip`). Anything else fails until it goes through `cursorTipPlain`,
  is put in a node, or is named in the test's `NAMED` list with why it is ours (a stale entry fails too). It also
  lists every file that calls `mdInline`, with its count, because markdown drawn outside a tip is the same defect in
  another place. A jsdom row shows a plain tip drawing a link, emphasis, an image and a raw `<a>` as text. And
  `cursorTipOn` is only ever CALLED: handed on as a value (`markTip={…}`, a code block's links' `tip`), the receiver
  calls it with text the guard cannot see, so a reference that is not a call fails, ui-kit.tsx included. What is
  handed on is `cursorTipPlain`, which also takes a node and draws it as itself.

  **The one exception: a code line's gloss (ruling 163).** The Explain utility model's note on a code line
  (`code-block.tsx`, parsed by `parseNotes` (annotate.ts) in summaries.tsx from the Explain side call, whose prompt carries up to
  600 characters of the step's output) is model text but stays markdown, because its point is code and math. It is
  drawn with `mdInline(note, undefined, { links: false })`: a link, a bare URL, a `window-ml:` link and an image are
  shown as text, and a formula still draws (`tests/code-tools.test.mjs`).

  **What inline markdown will NOT do, deliberately**: no images (unbounded pixels in a gutter or a tooltip,
  and a tool result could put them there) and no links out of a model's prose — a one-click egress in chrome
  the reader trusts, whose text and destination markdown lets disagree. A pointer link stays text there too:
  navigating needs the run's `seq`, which this renderer has none of, and a link that goes nowhere is worse
  than plain text. Pointer links live in the ANSWER renderer, which has that context. Both refusals have a
  test, because both are currently true by accident of how the inline pass works.

  **A FINGER CAN READ ONE TOO.** A touch raises `pointerover` and then, a moment later, the synthetic
  `pointerout` that ends it, so every anchored tip used to flash and vanish on a phone and its prose was simply
  unreachable. A TAP now holds one open and the next tap anywhere dismisses it (`tooltip-layer.ts`) — but only on
  a trigger that is NOT itself a control. The split is the same one below: a control's tip is its NAME, which
  `aria-label` already carries, and raising a popup on every icon button a finger lands on turns ordinary use into
  a flicker. The tap is never stolen — whatever it was pressing still happens.

  **A KEYBOARD CAN READ ONE TOO.** The layer also listens for `focusin`/`focusout`: a `.tt` trigger (or anything
  inside it) that takes `:focus-visible` focus raises the same tip through the same `show`, and focus leaving it
  takes it down unless focus only moved to another element inside the trigger. A click that focuses a button is
  not `:focus-visible`, so it raises nothing a second way; an engine whose `matches(":focus-visible")` throws keeps
  hover tips only. Esc dismisses it like a hovered one. A hover and a focus on different triggers: the last event wins.

  **The exception is an accessible NAME.** A `title` on an icon-only control is what a screen reader and a
  keyboard user get, and `cursorTip` is pointer-only — so those keep a name (prefer `aria-label`) and gain
  the custom tip for the pointer. The split is: naming a control → `aria-label` (+ a tip); explaining
  anything → the custom tip. When the prose must also be readable with no pointer at all, put a `.tt-pop`
  child in the DOM beside it, the way a marked code line does.

  Not yet swept: `settings.tsx`, `hud-card.tsx`, `card-composer.tsx`, `resource-scrub.tsx` and
  `resource-device-view.tsx` still hold native `title`s. New code follows the rule; those are a follow-up, not a
  licence.

  **A TIP MUST GO WHEN THE POINTER DOES, and three ways of going raise no leave** (`pointer-gone.ts`).
  - **Off the overlay's iframe onto the page.** The frame is told NOTHING (measured: no trusted pointerout,
    pointerleave, mouseout or blur, in one move or ten), so every tip that hides on a leave stayed up. The app says
    when the pointer comes in (`__mlSidebarApp: "pointerIn"`, once per crossing), the shell answers
    `__mlSidebarPointerOut` at the page's next pointer move, and `pointerGone` REPLAYS the missing `pointerout` and
    `pointerleave`s on whatever the pointer was last over. Every tip's own hide path then runs, so a new tip needs
    nothing for this case. The DevTools panel is not covered: the app fills it, and nothing of ours sees the pointer
    arrive in DevTools' own chrome.
  - **A scroll or a window blur** moves the content, or the focus, without moving the pointer. The anchored layer
    always handled both; the cursor-following tips use `useGoneOnScrollOrBlur`. A scroll is a reason to LOOK: the tip
    stays while its subject is still under the pointer (`underPointer`), because the scroll that brings a trigger into
    view can land a frame after the pointer, and hiding on it took down a tip just raised (the tab picker, in CI).
  - **A control that unmounts under the pointer** (the ✕ that evicts a model) never sends its leave. Whatever a
    control's enter switched on must be re-derived from where the pointer is on the next move, as the model row does
    for `rowTipSuppressed`, rather than trusted to be switched off by the matching leave.
  `tests/pointer-gone.test.mjs` covers the replay and the scroll and blur cases; `tooltips.spec.mjs` covers the
  real iframe ("moving straight off the panel…"), and asserts the browser sent nothing, so it cannot pass for the
  wrong reason.
