# The chat page: implementation notes

The spec is [`docs/spec/CHAT_PAGE.md`](../spec/CHAT_PAGE.md) and the contract it reads is
[`docs/spec/SESSION_CONTRACT.md`](../spec/SESSION_CONTRACT.md) (`src/session/session-host.ts`). This file is how the code under
`src/chat/` is put together, and why.

## The pieces

| File | What it is |
| --- | --- |
| `session-feed.ts` | One session subscription's stream rules, as a pure state machine: what to do with each message `SessionHost.events()` delivers. |
| `chat-store.ts` | The client store over ONE host: runtimes, status, the session index, and the open session's events fed into the shared reducer. |
| `grants.ts` | What this client may offer on a runtime (`holds`, `mayCommand`), and whether it can render the runtime at all (`speaksOurContract`). |
| `host-services.ts` | The services seam (`src/sidebar/services.ts`) over a store: every call the shared views make becomes a contract `Command`. |
| `platform.ts` | `ClientPlatform`, what belongs to the device rather than the runtime, and its web adapter. |
| `composite-host.ts` | Several hosts as one, routed by runtime; the first host given wins a runtime two of them report. |
| `fake-host.ts` | A scripted host with real epochs and cursors, for tests, the web build and demos. |
| `demo-world.ts` | The fake host's runtimes and sessions: one of each state the page has to draw. |
| `chat-app.tsx`, `chat.css` | The page: list and session, two panes or one. |
| `view-mode.tsx` | How much machinery the page shows (calm), whether the list pane is open, and the two controls that flip them. |
| `web.tsx`, `chat.html` | The web entry, built to `dist-web/` by `scripts/build-web.mjs`. |
| `local-host.ts` | This browser as a `SessionHost`: the client of the background's `ml-sessions` port, reconnecting when the worker is evicted. |

The address is the hash (`route.ts`): `#/s/<runtime:hash>`, `#/search`, `#/attention`, `#/settings[/<tab>[/<anchor>]]`. An
anchor (`#/settings/extension/backup`) names a block inside a tab; `settingsAnchor` carries it to the settings view,
which opens the section through its persisted collapsed state and scrolls to the block once. An unknown anchor is
dropped.

The grammar also names the extension's own settings, for `window-ml:` links (`docs/spec/LINKS.md`): a panel tab
(`#/settings/extension/<panelTab>`), one of its sections (`…/<panelTab>/<section>`), and one setting's row
(`#/setting/<key>`, a key with a row in the panel: `SETTING_PLACES`). The tabs and sections are `PANEL_LAYOUT`
(contract-config.ts), which tests/sidebar-settings.test.js and tests/setting-places.test.js hold to what the view draws.
An unknown section drops to its panel tab, an unknown panel tab to Extension, an unknown key or one with no row to the
list. A `window-ml:` link is parsed by `parseAddress` (link-address.ts) over the same `parseRoute` (route.ts), and is
accepted only when it formats back to itself, so a link never falls back to a wider view. The extension's chat page
opens these from its own hash (`settingsPlace`, chat-ext.tsx): the tab and section through `showSettingsSection`, and a
setting's row, found by its `SETTING_PLACES` entry, scrolled to and marked; `#/setting/<key>` opens Settings →
Extension over the list. Not `openPanelRoute`, which also sets the sidebar's `view`, the chat page's own list-or-session
signal. Like the backup anchor, the place is opened once and the address then reads `#/settings/extension`. A
`window-ml:` link in a reply there (`openAddress`) sets the hash to the link's address (`addressHash`, links.ts), and
the router does the rest.

A new session starts on THIS client's own runtime when it has one (`startableOn`, new-session.tsx), and only then on the
first in the host's list. Which runtime is "this client" is the host's answer (`SessionHost.isLocal`; `LocalHost` says
yes for its worker, `CompositeHost` asks the host that owns the runtime), never a field a runtime reports about itself:
a runtime reached through a hub that claimed to be local would be claiming the client's default.

Background side, outside `src/chat/` because the extension bundles it:

| File | What it is |
| --- | --- |
| `src/session/session-index.ts` | The cross-tab session index: one row and one event ring per session, with the contract's epoch and cursor. Pure. |
| `src/session/session-server.ts` | The `ml-sessions` port protocol over the index, and the command hand-off. Pure over a port-like object. |
| `src/sw/sw-sessions.ts` | The worker's index and server, and the sender check on the port. |

## One reducer, one transcript

The store does not render sessions itself. It applies each event with `onDebug(event, runtime)`, the reducer every
panel surface uses, into the same `sessionMap`, and the page renders `DetailView` and `Composer` from
`src/sidebar/`. So a run reads the same on a phone as in the DevTools panel, and a renderer fixed in one place is
fixed in both. The price is that those views are held to the services seam: they may not reach `chrome` or a parent
frame (`tests/portable-session-views.test.mjs`), and they ask the seam (`sideCalls`, `bench`) rather than reading the
extension's config.

Sessions are keyed `runtime:hash` in `sessionMap`, so the same hash on two runtimes is two sessions. The page's
selection is the store's `view` signal (`{ name: "detail", hash: key }`), because shared views read it too (the
Python renderer names the driving model from it, and `highlight` targets the session being read).

### Paging a history back, and what a replay costs

A transcript that does not reach its session's start pages back with `session.backfill`, forty events at a time (the
page size is a size decision wearing a count: forty screenshots is tens of megabytes). Each page is applied by
FORGETTING the reduced session and replaying every event held, in history order, because the reducer appends a step
it has not seen rather than inserting it in order — reduce only the page and a transcript comes out 46…50, 6…45, 1…5.
That was tried; three existing tests caught it.

Replaying is right. Replaying once per page is not, and for a long while it was the whole cost of an export, which
fetches the rest of the session first. Measured on a synthetic session with no wire at all:

| events | before | after |
| --- | --- | --- |
| 3,200 | 177 ms | 7 ms |
| 12,800 | 1,169 ms | 19 ms |
| 25,600 | 5,336 ms | 22 ms |
| 102,400 | — | 54 ms |

Two separate quadratics, both inside the reducer's step path, and neither visible in the obvious place:

- `steps.findIndex(x => x.seq === ev.seq)`, the lookup that patches a pending step with its DONE, scans the whole
  array for every step.
- `s.steps = [...steps, step]` copies the whole array for every step.

One at a time those are nothing, which is why they were there: a live run appends a step every few seconds. A replay
does the same work for tens of thousands of events at once, so ONE rebuild of a 25,600-event session took 1.2
seconds, and a pull that rebuilt after each of its 640 pages took 5.3. `batchReduce(fill)` (debug-reducer.ts) makes
the reducer, for the duration of `fill`, write into one array per session and find a row by a `seq` index. The array
is a copy taken at the first write, so the session's `steps` changes identity exactly once and whatever held the
previous array never sees it grow — the same thing a single event would have done, which is what makes this a cost
change and not a semantic one. Nothing renders in between: `rev` is bumped once, by the caller, afterwards.

Both replay sites use it. On top of that, `loadEarlier(key, { defer: true })` fetches a page without reducing at all,
and `applyEarlier(key)` reduces the lot in one pass — which is what a full pull does, since reducing after every page
is work on a transcript nobody is watching. `applyEarlier` belongs in a `finally`: a session left deferred shows the
tail it had before the pull with the rest fetched and invisible. It does nothing if the session was reset or
re-subscribed in between, since replaying those pages over a different history would append every answer and user
message a second time.

The remaining limit is memory, not time: `applied` holds every event fetched, which is what a replay needs.

## A long transcript: drawn once, scrolled up by itself

**A reload draws the session once.** `store.loaded` holds the keys whose history has arrived (`backfilled`, a replayed phone copy, or a resume); `SessionPane` shows "Loading..." until the key is in it, then draws the transcript in one commit and pins it to the end in a layout effect of that same commit. Before this the pane drew the events as they came and the first painted frame sat at the top, then jumped to the end (measured: scrollTop 0 -> 12,207 of a 12,911 px transcript). A fresh subscription that never gets `backfilled` is drawn after 4 s anyway (`LOADED_CEILING_MS`). The wait applies only to a fresh subscription: a resume or a cached copy is drawn at once.

**History never animates.** `justArrived` (just-arrived.ts) is a clock test, so a session whose last step is under 4 s old animated that step (and folded its streak) on a reload. Everything mounted in the first paint is now history whatever its stamp: `SessionPane` provides `HistoryPaint` (history-paint.ts) for the commit that first draws the transcript, and `AgentTurn`, `ToolStep` and `StepStreak` read it at mount. The flag flips in a LAYOUT effect of that same commit, not a frame later: a live step that lands while the history is still being drawn must not be read as history (it would never get `.fresh` / `chat-tool-in`). The DevTools panel never provides it, so it is unchanged. The reproduction is `tests/e2e/chat-scroll.spec.mjs`, which fails on the build before the change.

**What a live tool call looks like arriving.** Calm gives each of the three moments its own motion (chat.css): a standalone call slides in from the left and fades (`chat-tool-in`, staggered when a turn batched several — `slot` on `ToolStep`); a group that never had rows to collapse — a "group all" pair, or two calls inside `FOLD_SEEN_MS` — arrives as one row with its head forming and washing (`chat-streak-form` / `chat-streak-wash`, `groupedInView`); a fold the reader watched (`.refolding`) collapses from the rows it replaced into a head that unfolds from nothing over the same .3 s, so the transcript under it moves once, by the difference, and the head is washed as the row they became. That collapse starts in a LAYOUT effect, before the first paint (an ordinary effect painted one frame of the group open, the head above both rows with the rail beside them, and then snapped it shut); the rail is not drawn during it; the group's own 3 px margins ease in; and only the rows the reader saw are in it (`rowsSeen`): the call that caused the fold arrives inside the head, since drawing it made the first frame a row taller than the one before. A later call joining an already-closed group pops the tally (`bumped` in `step-streak.tsx`), because that is the one of these with no other motion. Members do not self-animate when the group speaks for them (`InStreak`, `groupOwns`): the rows a refold collapses and
the rows a click opens. Neither the tool row nor its turn plays its entrance there, or the row you were reading blinks
out and drifts back in under the collapse. A call that JOINS a group while it is open is new and slides in like a
standalone call.

**What changes inside a row's text moves too.** A tool joining a group's list arrives with its comma (`.astreak-name.arrived`, moved by `left` so the list's ellipsis still cuts it rather than dropping it whole), and a figure that ticks (the live line's seconds and step count, a group's total time) rolls only the digit that changed (`Ticking`, ui-kit.tsx: each digit keyed by its place and value, decided at mount so an unchanged digit never starts the roll).

A piece of a line that comes and goes (the live line's `· 8s` once the run is quiet, its `· 1 step`) stays in the line at no width while absent (`InlineFold`, ui-kit.tsx) and eases its width and opacity open and shut, so what follows it slides rather than jumping.

**Reduced motion** turns every one of these into a state change: each has its `prefers-reduced-motion: reduce` rule, and each hold (`--pending-out-ms`, a refold's `--astep-close-ms`) is 0 there, so nothing is kept on screen for a fade that will not play. `chat-calm-details.spec.mjs` runs a whole run under it and asserts that nothing in the transcript animated or transitioned.

**The live line folds rather than cutting** (`.pending-note`, "Thinking about the result… · 67s"). It is hidden while something else shows the run is alive (`.dup`, a call pulsing above it) or an approval card is up (`.blocked`), and back between calls, several times a minute: calm folds it (opacity, height and padding over .22 s, `interpolate-size`) instead of `display: none`, unfolds it on arrival (`@starting-style`), and at the end of the run `PendingSlot` holds it for `--pending-out-ms` saying what it last said (`.leaving`). The panel declares no duration and drops it in the same render.

**Its liveness glyph is the start field's ripple** (`FieldBusy`, ui-kit.tsx; the panel keeps its sweep bar). Rings spread from a still dot, each drawn as three blended copies, one per colour channel, whose radii part as it grows, so it fades out red on the outside and blue on the inside like the field's aberration. The ink is `--fg-dim`, not the accent. Under reduced motion it is the dot and one ring, still.

**The send hint retires.** "Enter to send · Shift+Enter for a new line" (the composer) and "Enter to start · …" (the
start page) are drawn until this device has shown it knows the keys: three sends by Enter with one Shift+Enter, or ten
sends by Enter alone (`knowsKeys`, counted in `view.keys`). A send by the button counts for nothing. Learned mid-page, the
composer's hint stays folded instead of coming back as the box empties, and the start page's fades where it stands (it
keeps its line, since the column is centred and the box would move); the next load does not draw either. All of it is `.chat.calm`-scoped: the panel and the HUD stay still.

**Measuring a long session.** `?long=<n>` on the web build adds a chat of n turns and an agent run of n steps (`long-session.ts`: code, math, tables in some chat turns; dataframes, plots and thoughts in the run's steps). `node tests/e2e/chat-scroll-bench.mjs` (env: `N`, `KIND=chat|agent`, `WIDTH`, `RUNS`, `CV=1`, `E2E_DIST_WEB`) prints the median of RUNS in real Chromium; the header of the file says what each number times. 1000 turns, desktop, median of 3, fake host with no latency:

| | chat 1000 turns | agent 1000 steps |
| --- | --- | --- |
| nodes in the transcript, first paint (window of 50) | 3,253 | 320 |
| nodes in the transcript once everything is drawn | 64,811 | 5,854 |
| time to a settled first paint | 220 ms | 169 ms |
| scroll up through all of it: script / layout / style | 5 / 72 / 71 ms | 6 / 11 / 17 ms |
| JS heap once everything is drawn | 26 MB | 9.5 MB |

The same climb on the build before this change (the button, clicked 18 times by the script) measured 49 / 71 / 119 ms and a settled first paint of 226 ms: the same layout, with less script and style on the sentinel path that is probably the harness's clicks rather than a gain. This change is not a performance change; it moves where the cost is paid from a click to the scroll.

**`content-visibility: auto` on the turns was measured and rejected.** With `contain-intrinsic-size: auto 260px` on `.msg`, `.aturn` and `.astreak`, a pass back down through the 1000-turn chat spent 991 ms in layout (0 ms without it) and 336 ms in style (30 ms), and 2,618 ms of layout at 390 px wide; first paint settled 80 ms later (307 ms against 220 ms). The estimate is wrong for most turns, so each one is laid out again at its real height as it scrolls into view, and the scroll height under the reader keeps changing. On the agent run (folded streaks, small) it was a wash (35 ms of layout, nothing gained). It also would not have cut the node count. Real virtualization (unmounting far turns behind a measured spacer) was not built: at 1000 turns the unvirtualized worst case is 65k nodes, 26 MB and about 150 ms of layout and style for the whole climb, which the reader pays only by scrolling to the start; the decision to build it is separate from this change.

## The stream rules

`SessionFeed` keeps an epoch and the SET of cursors applied in it, and drops, in this order: a message about another
session; an event from an unknown major version; an event whose payload names another hash than its envelope (a
runtime must not write into a record by mislabelling); an event from another epoch; an event already applied. A set
rather than a high-water mark, because the contract allows reordering around a reconnect: a lower cursor after a
higher one is new, not a repeat.

- `reset` adopts the new epoch and the store drops the reduced session: the backfill that follows rebuilds it. Merely
  appending would double every turn the client already had.
- `backfilled` with `truncated` under a NEW epoch and no `reset` (a runtime that lost the session's history) keeps
  what is shown and adopts the epoch. Keeping the old epoch was the first version, and it dropped every live event
  after the restart as stale.
- `gone` removes the session from the index and the reduced state, and returns the view to the list.

A feed outlives its subscription: reopening a session resumes from `position`, so the host sends only what is new.
The test for that counts what the host re-sent, because the reducer absorbs a repeated step by `seq` and the
transcript alone cannot tell a resume from a full replay.

**Paging back (`store.earlier`, `store.loadEarlier(key)`).** A `backfilled` with `from > 0` makes the session
pageable: `earlier` holds `{ from, more, truncated, loading, error? }`, and `loadEarlier` asks
`session.backfill { before: from }` quietly (a failure is kept on the state, drawn where the page would be). A page
is applied by REPLAY, not by prepending: the store keeps the raw events it applied (with their `pos`) while the
session can still page, and on each page clears the reduced session (`forgetSessionReduced`, which also drops events
parked for a start) and re-applies page + held in history order. That makes the transcript the one the runtime's own
order produces, whatever the reducer assumes about order (an `agent-say` appends and records `atStep`, so applying
it before its steps puts it in the wrong place). A held event inside the page's range is the session's start, sent
ahead of a short ring, and is dropped by `pos`. A page from another epoch is discarded. When the ring holds no start
at all (`awaitingStart`), the store pages back on its own, at most `AUTO_PAGES` times, since the reducer shows
nothing until a start arrives. `FakeHost.ringLimit` (and `ringDropsStart`) script all of this.

Timestamps are moved onto this client's clock (`ts - clockOffsetMs`) on the way in, for `ts` only.

## Commands and failures

`ChatStore.send` never throws (the host never rejects) and turns a failure into a notice unless the caller passes
`quiet`. Side calls and highlights are quiet: a gloss that could not be fetched shows its own retry state, and a
highlight fires on every pointer move. The client never updates a transcript optimistically: approving sends
`approval.answer` and the gate closes when the runtime's resolved step arrives.

## Rendering by capability and grant

The page never branches on "is it local". A runtime without a `session.send` grant gets no composer and a sentence
saying so; an offline one says when it was last seen; one speaking another contract major is listed with a note and
its sessions are not shown. Grants are presentation only: the runtime checks every command itself, so a wrong answer
here costs a missing button or a `forbidden` notice, never access.

## The web build

`scripts/build-web.mjs` bundles `src/chat/web.tsx` into `dist-web/` (`chat.js`, `index.html`, `sidebar.css`,
`chat.css`, the KaTeX fonts). `npm run build` runs it after the extension, except for a variant built with `--outdir`.
It FAILS on any `chrome.*` reference in the bundle, and `tests/chat-web-bundle.test.mjs` runs the same check in memory
so `npm test` says so too. It builds two entries:

- `index.html` / `chat.js` (`web.tsx`): the DEMO, on `demoHost()`, exposed as `window.__chatFake` (and the pairing fake
  as `window.__pairFake`). What the specs and `chat-shots.mjs` drive.
- `client.html` / `client.js` (`client.tsx`): the STANDALONE CLIENT over a real hub, what the phone app and a desktop
  wrapper run. It is a remote and nothing else: no agents, no tabs, never a runtime. Its state is its keyring (this
  origin's IndexedDB); in no account it shows only the account panel (create one, holding the root, or join one), and
  in one it connects with `HubConnection` and draws the chat page over `HubHost`. Pairing others goes over that same
  connection (`HubConnection.hubClient`), because the hub refuses a second one from a connected principal. The host is
  `HubHost.reconnecting`, so a dropped connection comes back in place (the page keeps its open session), and waking or
  coming back online tries at once. The build also writes `dist-app/`, the client alone as `index.html`, for
  serving it as a site of its own rather than the demo world `dist-web/` opens on. That directory is INSTALLABLE:
  `installable()` (build-web.mjs) copies in the manifest and the icons from `src/chat/pwa/` and stamps that folder's
  `sw.js` with the built file list and a hash of their contents, and injects the manifest link, the Apple head tags
  and the registration into `index.html`. The injection happens there rather than in `src/chat/client.html` because
  that source is also served from `dist-web/` for the specs and the screenshots, and a worker a test run installs
  outlives the run. CI publishes the result to GitHub Pages from main, which is how a device Apple will not let you
  install to — an iPad, where a free certificate lasts seven days — runs the client at all. The worker caches the APP
  and nothing else: a session arrives over a WebSocket, which a service worker never sees, so there is no way for it
  to serve a stale transcript, only a stale bundle, which the content hash replaces on the next load.
  `tests/e2e/chat-pairing.spec.mjs` runs the whole loop against a real `wmlhub`: the client creates the account, the
  extension joins as a runtime, the client pairs it by code, and lists it.

The phone layout is the same component below `NARROW_PX` (760): one pane, the open session in the URL (`#s=<key>`) so
a reload stays put and a back gesture returns to the list, touch-sized controls, and `100dvh` so the composer is not
under a phone's toolbars. The step pill floats there instead of overlapping a turn's first line, which a panel's wide
first line leaves room for and a phone's does not.

## The local index

The background keeps one `SessionIndex` for the worker's life (`sw-sessions.ts`), fed from the places that already
feed the DevTools panel, so the index holds what a panel would show, for every tab at once:

- **A background-hosted run's own events** wherever `relayDebugEvent` fans them (`emitStep`, `fanEvent`, and
  `emitLifecycle` when the background is the one fanning). These are TRUSTED and bind the session to the run's tab.
- **A page's own events**, forwarded by the content-script shell: `ML_DEBUG_EVENT` in devtools mode (as before),
  `ML_SESSION_EVENT` in overlay mode (whose events otherwise never leave the page), and `ML_SESSION_EVENT` in off mode
  only with the `listPageSessions` setting. These are UNTRUSTED: the index accepts one only for a session the sending
  tab owns, or that no tab owns, and takes the page's URL from `sender.tab`, never from the event.

Off mode leaves each page's debug bus dormant, which is what makes it free, so waking it for the index is a setting
(default off, in DevTools Settings) rather than a default. When it is on, the corner card still takes only
background-tagged events: a console `ml.chat` must not put a card on the page.

**Ingest where the panel is fed, not everywhere an event exists.** A background-hosted run's start and result are
emitted by the page-side caller in overlay and devtools mode, and by the background in off mode or after a navigation
(`emitLifecycle`'s comment has the rules). Ingesting at the background's buffer point as well would have recorded both.
The index also de-duplicates by meaning (a second start unless `resumed`, a result identical to the one before with
nothing in between, a repeated `sayId`, a chat turn's id), which covers off mode with `listPageSessions`, where the page
and the background both report.

**Ownership.** A trusted event for a session a DIFFERENT tab created untrusted means the page squatted the hash: the
record is replaced and its generation (the epoch's suffix) is bumped, so subscribers reset. Once background-hosted, a
session accepts from pages only its owner tab's events, which is how a steer (`agent-say`, which only the page emits)
still lands. A closed tab releases its sessions; a page-hosted session left `running` by a closed tab or a new
document (`ML_DEBUG_RESET`) becomes `interrupted`.

**The ring.** Per session, bounded by count and by serialized size, plus a total size cap that trims the least
recently changed sessions first, and a session cap that forgets finished sessions first. Live output is coalesced as
it arrives: the newest `agent-stream` and `agent-turn` per step, the newest `chat-stream` per turn, the newest output delta per `seq`, and a finished step
or a result drops the deltas it supersedes. Each carries its accumulated state, so a client that applied a dropped
entry is not behind. Only a cap loses history, and `lostThrough` records how far, which is what `truncated` reports.

**Opening a subscription.** From a position under the current epoch that the ring still covers: only the tail. From
anything else: `reset`, the whole ring, `backfilled`. For a session the worker does not hold (never seen, or lost with a
previous worker): `backfilled` alone, truncated when the client held something, so the page keeps its transcript. The
epoch is `<spawn>.<generation>`, with a fresh spawn id per worker life, so no position from an evicted worker resumes.

**A list row** is derived by the index, not the sidebar reducer (which lives in the panel bundle with its signals): an
agent's status follows the reducer's seal (a straggler step from a finished turn does not reopen it), gates are counted
by the `seq` of steps pending with `awaitingApproval`, and a row whose only change is `lastTs` is reported at most every
five seconds, so a streaming run does not upsert the list on every delta.

**The client.** `LocalHost` takes `connect` (the extension entry passes `chrome.runtime.connect`), so it has no
`chrome` reference and its tests run it against the real server over an in-memory port. On a disconnect it answers
in-flight commands `unavailable`, marks the runtime offline, reconnects with backoff, asks for the index again, and
re-subscribes each open session from the last position it delivered.

### A tab whose content script is gone

A content script lives as long as the extension that injected it. Reload or update the extension and every tab already
open keeps its page and loses its listener, so the next `chrome.tabs.sendMessage` to it rejects with Chrome's "Could
not establish connection. Receiving end does not exist." Nothing is wrong with the tab, the message or the run: the
extension moved underneath them, and this is the ordinary state of every open tab after a reload.

That rejection used to escape `agent.start` and reach the person as Chrome's string, which names no cause and no
remedy. It also skipped the sentence already written for it in `session-commands.ts` ("the page did not answer; it may
still be loading, or the extension cannot run there"), because a THROW never reaches the branch that reads the
outcome. `askPage` (sw-sessions.ts) now puts the content scripts back from the MANIFEST's own list, waits for the main
world's `window.ml` rather than for the content script (the listener is registered before `injected.js` runs), asks
once more, and answers `undefined` on any further failure so the caller's sentence is reached.

What re-injection cannot give back: `shadow-patch.js` runs at `document_start` to record shadow roots as the page
makes them, so injected after a load it only sees roots attached from then on. A closed root created earlier stays
unreachable until the tab is reloaded.

The regression test is in `tests/e2e/chat-page.spec.mjs`, and it builds the condition by loading a bundle whose
content scripts match nothing rather than by reloading the extension: `chrome.runtime.reload()` leaves a Playwright
persistent context with no usable extension at all. It asserts both halves of the precondition (the tab IS scriptable,
and nothing answers) before driving anything, because a tab that could not be scripted would make it pass for the
wrong reason.

## The local commands

`src/session/session-commands.ts` maps each contract command onto a path the extension already has, over injected
dependencies (`sw-sessions.ts` supplies the browser's, `background.ts` the runs'), so every decision is tested without a
browser. Nothing new decides a gate, starts a loop or builds a request.

| Command | Path |
| --- | --- |
| `approval.answer` | the one `resolveApproval`, keyed `hash:seq`; `resolved: false` when the gate already closed |
| `session.send` | a RUNNING background loop: straight into its inbox (what a handle's `say` reaches through `INJECT_MESSAGE`), shown as an `agent-say` the loop marks seen. Anything else, or a message with images or an element: the session's page, through the composer's own handler |
| `session.cancel` | a background run: `cancelBackgroundRun` (the `CANCEL_RUN` body, factored out); otherwise the page |
| `session.continue` | only a `capped` session, through the page. A chosen `maxSteps` rides with it and replaces the run's cap from here on; a resume emits no start event, so the worker fans an `agent-cap` to say the number changed |
| `session.delete` | refused while running; forgets the stored chat (`ml_session_<hash>`), the resumable snapshot and pointer store, then the index row |
| `session.rename` | `capTitle` (session-title.ts), then `renameSession`: sets `title` and `renamed`, written to the store. Empty clears both and asks for a generated title again |
| `models.list` | `listAvailableModels` filtered by `modelFilterAllows` (the same half `LIST_MODELS` does, so a whitelisted-out cloud model never reaches a remote client), `kinds` from `modelCapabilitiesBatch` (cached for the worker's life), `default` on `config.model`, `where` (`local`/`cloud`) from Ollama's own list when the backend has one. With a filter set, `filtered: { hidden }` says that it is on and how many it hid, never the filter. An unreachable backend answers an empty list, not an error |
| `sessions.list` / `sessions.search` / `session.unarchive` | see `docs/dev/archive.md` § Reaching archived sessions: the index and the archive merged by `lastTs`; opening an archived session brings it back whole first |
| `session.pin` | pinning keeps the session first (`keepSession`, so the ring reaches the store), then sets `pinned` on the row, which `planEviction` never drops and a restarted worker restores. At most `MAX_PINNED` (100); unpinning leaves it saved |
| `page.highlight` | `ML_HL_REMOTE` to the session's tab with `anyMode`, since the shell otherwise draws remote highlights only in devtools mode |
| `side.call` | `fetchLLM` on the utility profile, `think: false`, `maxTokens` capped at 1024, the session on the hint; `unsupported` without a utility model, which `capabilities.sideCalls` also says (kept current from storage) |
| `tab.screenshot` | `captureVisibleTab`, only for a tab in front in its window; PNG, then JPEG at falling quality until it fits `maxBytes` (ceiling 4 MB); size read from the image header |
| `tabs.list` | `chrome.tabs.query`, http(s) tabs only, in strip order with the focused window first (`stripOrder`). Icons from each tab's `favIconUrl`, fetched by the worker without cookies, once per icon URL, images of 16 KB or less, as data URLs (`tab-favicons.ts`); a slow one is left out of this answer and cached for the next. `groups` from `chrome.tabGroups`, an OPTIONAL permission (install warning "View and manage your tab groups"), granted from Settings → DevTools; without it, `groupId` alone still groups. The `favicon` permission was not used: it carries a warning too, and `favIconUrl` needs none |
| `chat.start` | a chat the worker hosts itself: `sw-chat.ts` (below) |
| `agent.start` | the worker's run start (`sw-run-start.ts`), the one the HUD composer uses (below) |

**Retention** (`sessionRetentionDays`, 0 = keep): a saved, unpinned session that has done nothing for that many days
is deleted, measured from its last activity. `planExpiry` (session-store.ts) is the rule; the store applies it at
startup BEFORE the list is restored (so an expired session is never listed then removed), on every write, and when the
setting changes. It ignores the budget: retention is about a person's history, not space. Every drop, by retention or
by the caps, is a `sessions/evict` housekeeping record.

**Titles are the runtime's** (`maybeTitle`, sw-sessions.ts): a SAVED session with a `task`, no title and not `renamed`
is titled once, by the utility model through the same prompt the sidebar uses (`session-title.ts`), when a utility
model is set and `autoTitles` is on. The title lands on the row, so every device shows one name; the chat page's list
already reads `summary.title`. Ephemeral sessions are not titled (the sidebar still titles what it shows, per device).
The worker reads these settings at startup whether or not it has a store.

**Storage over time** (the Settings "Storage" section, `storage-section.tsx`; `storage.stats` on the contract): each
saved session's row keeps a running breakdown (`split`, from `measureEvents` on each written batch, sharing the one
serialization the budget already does), so a snapshot SUMS rows and reads no event. The worker appends a snapshot to
`ml_storage_history` (chrome.storage.local) at startup and on a six-hourly alarm, at most one a day, capped at a year,
with the top 20 tools and no session hashes. A session saved before breakdowns existed counts as `unmeasured` until it
ages out; "Measure exactly" is the full read (`SESSION_STORAGE_STATS`).

**The budget** (`sessionStoreBudgetMB`, default 256): the store's size cap, with the count cap (`STORE_MAX_SESSIONS`)
beside it; 0 removes both, leaving retention and pins. The store reads it at every eviction (`limits`), and a lowered
value applies at once. Until the worker has READ the setting there is no cap at all, not the default: someone who set
0 may hold gigabytes, and a write landing first must not evict them to 256 MB. The manifest asks for
`unlimitedStorage` (no install warning), so Chrome does not drop the store under disk pressure, which would be an
eviction nothing logs.

**What fills the store** (`session-storage-stats.ts`): from any extension page's console (the chat page, the DevTools
panel), `await chrome.runtime.sendMessage({ type: "SESSION_STORAGE_STATS" })` answers the store's bytes split into
images (`data:image/*` wherever they sit), tool output (an agent step's `result`/`streamOutput`/`output`, images
excluded) and the rest, with `imagesIfDeduplicated` (each distinct image once) and the ten largest sessions. A page is
refused: the answer lists session hashes, and a saved session is readable by any page that knows its hash. It reads
every session from disk, so it is for a person asking, never for a timer.

**The page says what it did.** The composer's page path was fire-and-forget, so the result could not say whether a
message steered a run, started a turn, or reached nothing (a reloaded page no longer holds an unsaved chat). A command
now carries a `reqId`; the shell relays it into the page and waits up to three seconds for the page's
`__mlSessionDone` (`steer`, `turn`, `cancelled`, `continued`, `busy`, `none`), and the command answers from that:
`none` is `not-found`, no reply is `unavailable`. The page's answer is its own claim about its own session and decides
nothing: the transcript still changes only through the session's events. The DevTools composer sends no `reqId` and is
unchanged.

**Who sent a command is the channel's, not the command's.** The handler takes a second argument, `CommandFrom`
(`session-host.ts`): `this browser` for the local port, `hub` for a command whose seal `HubRuntime` verified. A
`session.send` or `agent.start` stamps its message with `commandOrigin(from)`, the chat app here or the chat app on
another device (`PromptOrigin.remote`), on every path: a steer, a page's turn and a worker run's next turn. Nothing in
the command body can say it, and a page's own `RESUME_RUN` cannot either: `hostRun` takes a resumed turn's origin as
an argument only the worker passes. Before this, a steer carried no origin and inherited the HUD's.

**A screenshot of a background tab is refused, not taken with the debugger.** CDP could capture it, but attaching
puts the debugging banner on someone's screen for a look they did not start.

## Chats the worker hosts

`chat.start` makes a conversation with no page behind it (`src/sw/sw-chat.ts`). Every other session in the index belongs
to a tab: a console `ml.chat`, a page script, a background-hosted run delegating its tools back to the page it started
on. This one does not, because the person typed it into `chat.html`, and closing that page must not end the
conversation the phone will open later through the hub.

The turn is emitted here, as the same `chat` / `chat-result` / `chat-error` events `injected.ts` emits for a page's
chat, so the index, the session views and the exports read one shape and none of them has to know which side ran it.
The start and its result share an `id` derived from the hash and the turn number rather than drawn at random, so a
turn reported twice is recognised as one turn.

**The reply streams.** The turn calls `streamLLM` and emits `chat-stream` previews of the reply (and its thinking) SO
FAR, at most every `CHAT_STREAM_EMIT_MS`, with the start saying `streaming: true`. They are the chat counterpart of
`agent-stream` and handled where it is: the index keeps the newest per turn `id` and drops them on the turn's
`chat-result` or `chat-error`, the store batches them, a hub's `LivePreview` paces them and cuts them to a tail, and the
reducer puts the newest on the open turn (`Turn.live`), which `MessageTurn` draws as a streaming `ReplyBubble` until the
result replaces it. A cancel aborts the streamed fetch, and no preview goes out after it.

**This is the one place an event reaches the index without also going to `relayDebugEvent`**, and that is not the
double-feed the AGENTS.md trap is about. That trap is about recording a run twice because a background-hosted run's
lifecycle is emitted page-side on some surfaces and background-side on others. Here there is no panel to relay to at
all: a DevTools panel attaches to a tab, and this session has none.

Three things follow from having no page:

- **A message is simply the next turn.** There is no loop to steer and no page to relay to, so `session.send` checks
  for a worker-hosted chat BEFORE both run paths, which each end at a tab this session does not have. A message that
  arrives while the model is still answering is a `conflict`, since a chat has no inbox.
- **A saved chat survives the worker.** Each answered turn writes the same `ml_session_<hash>` record a page's
  `{ save: true }` chat writes, so `ml.resumeChat(hash)` picks it up from a page like any other, and the next message
  after an eviction rehydrates the history from it instead of reporting that the chat is gone. The turn counter is
  rebuilt from the answers in that history, or the turns after an eviction would reuse ids the earlier ones had.
  An `ephemeral` chat writes nothing and is therefore gone when the worker is.
- **A failed turn does not keep the message it could not answer**, so the next turn does not re-send a question the
  model never answered. The attempt is still in the transcript as its own `chat-error`.

The map of live chats is capped (`MAX_BG_CHATS`), dropping the chat idle longest; a saved one comes back from storage,
so the cap costs a round trip rather than a conversation. A chat mid-turn is never dropped.

## Starting a run from an extension page

`agent.start` starts the run in the WORKER (`sw-run-start.ts`), the same way the HUD composer's Send does. It used to
ask the tab's page to start one, through `ML_START_AGENT` → the shell → `__mlStartAgent` → `ml.createAgent().run()`,
which meant the page assembled a run the PERSON asked for, in its own world, and could rewrite its task, tools and
system prompt before it started (docs/spec/SITE_ACCESS.md, slice 0; attack 12 in `tests/e2e/site-access.spec.mjs`).

The worker assembles the run with the same function a console `ml.agent()` uses (`assembleRun`, run-assembly.ts),
handed `workerMl` instead of `window.ml`, so the two paths cannot drift. It then pushes the builtin toolset into the
tab (`ADOPT_RUN_NOW`, the same `_adoptRun` a navigation's re-adopt uses), and the page answers with its page context.
That answer is the only thing the page supplies; it leads the first user message under `PAGE_CONTEXT_HEAD` (`firstUserTurn`), never the system prompt.

**How the command learns which session it got.** The worker mints the hash before anything starts and returns it,
so the command answers as soon as the toolset is registered and the loop is running. A follow-up, Continue and
steering for a run the worker built go to the worker too (`userRunAction`): the chat page's `session.send` reaches it
before `toPage` would ask the page.

**A blank tab is a real page.** The browser's own new-tab page cannot host a run: the extension is not allowed to
run there, so an agent would open on a page it cannot see. `{ kind: "blank" }` therefore opens a tab at the
command's `url`, or at the `agentStartPage` setting, and refuses when it has neither. Having opened it, the worker
waits for **`window.ml` to exist in the new page's main world**, not for the tab to report `complete` and not for
the content script to answer: the content script registers its listener before `injected.js` runs, so a toolset
pushed on that signal reaches a page whose `ADOPT_RUN` listener does not exist yet, and the start is lost to a
timeout.

A tab whose URL is not http(s) is refused with `forbidden` before anything is started, for the same reason.

## The extension entry

`src/chat-ext.tsx` is `chat.html` as a tab of this browser: a `LocalHost` over a `ml-sessions` port, the
extension's `ClientPlatform`, and the same `ChatApp` the web build renders against a fake host. The popup's
**Sessions → Open** opens it, focusing the tab when one is already open, since two of them would each hold their
own port and their own scroll position.

**The extension's Settings, inside the page's.** Settings → Extension draws the DevTools Settings view
(`sidebar/settings.tsx`), and the page already has its own pill tabs above it. So the view takes a `layout`: the page
asks for `pills` on a wide screen (its five groups as a secondary pill row in the page's `chat-seg` style) and
`one-page` on a phone (`useNarrow`, `chat/narrow.ts`: no inner tabs, every group under its heading). `one-page` is the
layout a search already draws, so a search lands on the matching section either way. The DevTools panel and the overlay
keep the default `tabs`.

**`ml` in the page's own console** (`src/chat-console.ts`). An extension page gets no `injected.js`, so the entry builds
the members that need no page under them (`chat`, `createChat`, `resumeChat`, `schema`, the model and server members)
from the same `ml-*` modules and relays their messages itself, as `content.ts` does for a site: one-shot requests
through `HANDLE_MAP`, a streamed chat on the `LLM_STREAM` port. Both ends of the page channel are in this one world
(`page-world-isolated`, imported first). It opens nothing: the worker already treats an extension page as the person's
(`isExtensionSender`). `agent`, `step`, `fetch` and the DOM tools are absent, since a run never starts on a page we own.
Its chats are not recorded as sessions. `chat-page.spec.mjs` checks every member is window.ml's own.

It sits at `src/` rather than in `src/chat/` because it is the one file of the chat page that knows `chrome`
exists, and everything under `src/chat/` has to build for a phone. `sidebar/services-ext.ts` sits beside its seam
for the same reason.

**The extension's platform adapter is the web one with a different `kind`**, and that is worth stating rather
than dressing up: an extension page is a page, with the same `localStorage` (on the extension's origin, so
preferences are shared with other extension pages rather than with a site), the same anchor download and the same
clipboard. `kind` still earns its place, because a surface may offer something only where it can be done, and the
core asks the platform rather than inferring it from the runtime.

## Starting a session from the page

The START PAGE (`src/chat/start-page.tsx`) is what the page shows with nothing open, and what the compose button in
the list header and on the rail opens: one pill to type in, Gemini's empty screen without the greeting, because this
is a brainstorming tool and the first thing on it should be somewhere to put a thought. It replaced "Pick a
session." and a separate start form. Agent is the default kind; a Chat/Agent switch appears when some runtime offers
both. The pill's row holds what a start needs: where an agent runs (`useTargetPick`'s `inline` form: an open tab by
title, or a new tab with an optional URL) and, with more than one, which runtime. Enter starts; what starts is saved
(the start commands save unless told `ephemeral`), so it is in the list the moment the runtime answers. The model
picker is the chosen runtime's `models.list`, asked once per runtime: its default first and by name ("Default ·
qwen3:32b"), which sends no `model` so the runtime's own choice stands, and a model whose kinds include `embedding`
left out (absent kinds mean unknown, never "cannot chat"). Both pickers are one control, `usePickerPop`
(pop-picker.ts): a pill opening a fixed list that fits the window, a filter, arrows and Enter. The model rows are
the Commander's (A→Z, a `cloud` tag from `where`) without its ★, which writes this browser's config and has no
meaning for another machine. The tab list is asked again each time the picker opens, and again when the same runtime
re-announces itself (`useTargetPick` watches the runtime OBJECT, not its id: a worker restart keeps `local` and only
the announce is new, so a tab opened while the port was down reaches the list without anyone reopening the picker).
It is also asked when the page is shown again or its window takes focus back (`visibilitychange`, `focus`): opening a
tab means leaving this page, so coming back is when the list has to be current, with nothing opened.
All of these are refreshes, keeping the old list on screen until the new one lands: tabs open and close while the page sits,
and an icon still on its way the first time is there the second. A refresh never moves the choice. The FIRST list of a
runtime offers whichever is MORE RECENT, the last tab picked on it from this device (`view.target`, `lastTargets` in
view-mode.tsx, with `pickedAt`) or the tab last visited (the newest `TabInfo.lastAccessed`; `firstTab` in new-session.tsx;
a pick stored without `pickedAt` is older than any visit), or a new tab if that was the newer pick, while `rememberedTab` (new-session.tsx) still finds the pick: the same id on the same site, or a
tab at the exact address (a browser restart renumbers tabs, and an old id on another site is some other tab). Only a pick
from the list is remembered, never the first guess, and only on the start page: a resume is a question about one run. Tab group names and colours need the optional `tabGroups` permission; where groups arrive unnamed,
the list's foot offers "Show them" on this browser's own runtime (`ChatExtras.tabGroupsGrant`), which calls
`chrome.permissions.request` synchronously inside that click, the only place Chrome shows the prompt. It cannot be
asked on load. A remote runtime's list says it is granted in that browser's Settings instead. A named group is one box
with an ARM, a line in its colour from the heading's dot down beside its tabs, and its heading folds it (a grid row
animating 1fr → 0fr; folded tabs stay drawn but `inert`, and the arrows skip them). It starts as the browser's strip
has it (`TabGroupInfo.collapsed`), then as it was last left on this device (`view.tabGroups`, per `runtime:groupId`,
capped, since a group's id lasts only until the browser restarts). Typing in the filter opens every group.

**A worker restart must not redraw the page.** The browser stops an idle worker about every 30 seconds and
`LocalHost` reconnects in a quarter of a second, but for that moment the runtime is offline, and anything gated on
`online` unmounted and came back: the start page traded for "Pick a session." and back (typed text lost, models asked
for again), the Extension settings tab gone. The start page holds its runtime, kinds and lists for `START_GRACE_MS`
(`useHeldTrue`) and only disables sending ("Reconnecting…"); settings are not gated on `online` at all, since they
read this browser's storage and need no worker.

**Rename** (the row's `⋮`, `RenameDialog` in row-menu.tsx) sends `session.rename`; the title is the runtime's, so the
row changes when its upsert arrives, and an empty name hands naming back to the model, which the dialog says.

It is rendered by capability like everything else here: a runtime offers "chat" only where `capabilities.chat` says
it can, "agent" only where `capabilities.agent` does, and the tab picker only where `capabilities.tabs` does, with
`mayCommand` deciding whether this client may ask at all. A phone talking to a headless box gets a chat and no tabs,
and this file does not know what a box is. When no runtime can start anything, the page falls back to "Pick a
session."

**The start page is deliberately not in the URL**, unlike the open session. It holds what someone is part way through
typing, and a link to a half-written message is not a thing to share or to reload into.

**A refusal leaves the start page standing, with the text and the images still in it.** The store already raises the failure as a
notice, so the person changes the target or the wording and presses start again, rather than retyping a task
because a tab had closed.

**The start page takes images as the session composer does**: its `＋`, a paste into the box and the thumbnail strip
are the composer's own `useImageAttach` and `ThumbStrip`, and the images ride on `agent.start` and `chat.start`
(`images`, data URLs). An image alone is enough to start, as the backend accepts. They are kept under the `start`
draft key (`drafts.ts`, written through to IndexedDB), so they survive leaving the page, a refused start and a
reload. On a phone the `＋` sits at the foot beside send: the choices row has no room for a 40px target.

### Attaching files

The `＋`, a drop on the box and a paste take TEXT FILES as well as images (`useImageAttach` with its `files` option,
`FileStrip`; slice 1 of `docs/spec/FILE_ATTACHMENTS.md`). The rules, which have one copy in `src/attached-files.ts`:

- **A file is text if it decodes as UTF-8 with `fatal: true` and holds no NUL byte**, whatever its name or type; the
  picker's `accept` only offers the common ones. A PDF is refused with its own sentence ("PDFs come in a later change").
- **Sent whole, up to `FILE_INLINE_MAX` (32,000 characters per message, across its files).** Over it, a chat's file
  is refused with its size, never cut ("server.log is too large to send whole: 210 kB; a message takes up to 32 kB of
  files"; a run a page built adds where a large file can go). An agent run the worker built holds it as an `@file:`
  pointer and sends its outline instead, up to 20 MB with the message's PDFs (FILE_ATTACHMENTS.md, "Every attachment
  to an agent run as a pointer"). The composer refuses before
  sending, derived on every render (`pendingRefusals`), so switching the start page from a chat to a run changes the
  wording and removing a file frees the room it took. A refused file stays in the box as a pill with its reason, and
  is not sent. The RUNTIME checks again (`checkFilesField` in `session-commands.ts`): the client's check is a
  convenience, the runtime's is the rule.
- **The command carries `files: [{ name, type, text }]`** on `chat.start`, `agent.start` and `session.send`, decoded
  text, not base64: PDFs will need the bytes, text does not. A runtime that does not list `capabilities.attachFiles`
  would ignore the field and send the message without the files, so the composer never sends one there:
  `services().acceptsFiles(key)` is the runtime's capability, and a file attached to such a runtime is refused beside
  its pill ("does not take files yet"). The in-page composers (overlay, DevTools panel) answer false in this slice.
- **The model reads one `<file name type bytes>` block per file after the typed words** (`fileBlock`, built in
  `framePrompt` for runs and in `sw-chat.ts` for chats, so the history a resume loads holds them). A literal `</file`
  inside the text is written `<\/file` and counted in the tag's `escaped` attribute: deterministic, unlike a random
  closing tag, so the same message is the same bytes in an export or a diff.
- **The transcript keeps the words and the files apart** through the `display` an element context already uses
  (`PromptDisplay`, now with a `file` context: name, type, bytes, lines, never the text). Calm view: the words, then a
  `FilePill` under the message with the panel's tooltip ("Sent to the model in full."). Raw (the dev view's
  rendered/raw switch): exactly what the model got, the blocks included. Both exports carry that text; the Markdown one
  in a code block, since a bare `<file>` tag would vanish from a rendered page.
- **Drafts**: pending files persist like draft images, as records of the same `ml-drafts` store (`file:<key>`,
  `heldfile:<send id>`), and come back with a failed send.
- **The phone app** draws the chip (its transcript is this page's, in the WebView). Its composer is native and does not
  attach files yet.

The fake host starts sessions too, so the form is exercised at phone width in the web build before it is
exercised against a browser: `chat.start` mints a session and answers the first turn, `agent.start` mints a
running one, and `tabs.list` returns three demo tabs so the picker has something real in it.

### The dot field behind it

On a wide page the start page draws a FIELD behind the box (`src/chat/start-field.ts`, the water in
`start-water.ts`): a grid of dots on a slow swell, drawn in 2.5D, flattened toward the box by a ramp of its signed
distance, with a damped wave equation under it that a held press on open ground stirs. A dot becomes a pill along
the surface's slope, and where the WATER slopes its colour channels split (chromatic aberration), so a ripple shows in
colour and calm water never does. One WebGL `POINTS` draw a frame; the water is stepped on the CPU at 60 Hz.

- **Every knob is one object, `FIELD`**, read each frame; the web build exposes it as `__startField`, which is what a
  tuning panel binds to. Its defaults are the values chosen in one. The ink and its opacity are per theme, picked by
  the page's own background (`outline-color: var(--bg)` on the canvas), not by the theme setting.
- **The canvas is `position: fixed` over the whole window**, under the list, which draws over it frosted. Opening or
  closing the list slides over the field instead of resizing it (a resize rebuilds the grid and stills the water).
  Every pane draws over it by z-index, not by luck of tree order: the docked panels (`.chat-dock`, z-index 1) come
  BEFORE the start page in the tree, so at `auto` the field drew over the resource panel.
- **A press stirs it only on open ground** (`onOpenGround`, `NOT_GROUND`): never the box, a pill, a button or the list.
  While held, nothing on the page selects.
- **It stands still** (one frame, no clock, no water) for reduced motion, a battery at or under 20% and not charging
  (`navigator.getBattery`, Chrome and Edge only), frames slower than 25 fps for three seconds, or `FIELD.still`. Each
  lifts with its cause, except slowness. The reason is `data-still` on the canvas.
- **Never on a phone**: the narrow layout does not mount it. Leaving the start page unmounts it, and its drawing
  stops with it (`tests/e2e/start-field.spec.mjs` counts the draws).
- **What it costs** (M5 Pro, 1440×900 at 2×, Metal), over the same page with it still: at 60 fps about 5% of a core in
  the page and 7% in the GPU process; at 120 fps, which the display offers and the swell does not need, three times
  the GPU. Almost all of it is compositing a window-sized canvas; the simulation is about 0.14 ms a frame. So `fps`
  caps it at 60.

## Saved sessions

`src/session/session-store.ts` keeps a session's DEBUG EVENTS in IndexedDB, and `capabilities.persistence` says whether this
browser can (a worker with no IndexedDB reports `false` rather than hoping).

**Why the events and not a transcript rebuilt from them.** They are what the sidebar, the chat page and both
exports already render, so a saved run reads exactly like a live one and there is no second rendering path to keep
in step. The cost is size, which is handled where it belongs: a byte budget and a session count, evicting oldest
activity first, never a running session and never one a page is subscribed to.

Two object stores, so appending an event does not rewrite the session, and writes are batched (a streaming run
emits one every ~100 ms, and a transaction each would spend more time in the database than in the model).

**What a restarted worker does.** At startup it reads the rows and calls `SessionIndex.restore`, which puts the
sessions back in the list with no events in memory: their ring is empty and `lostThrough` says everything is on
disk. A session that was RUNNING when the worker died comes back `interrupted`, because the loop died with it and
a list still showing it as running would be waiting for an event that cannot arrive.

**The cursor is one counter across every session, not a count per session.** So `restore` advances it past the
saved events; without that, the next live event on a restored session is handed cursor 1, below events the client
has already been sent, which breaks the one thing a cursor promises. This is easy to get wrong because the symptom
is a transcript that repeats its beginning, which reads like a rendering bug.

**Serving a transcript from disk.** `SessionIndex.needsStored` says whether a subscription can be answered from the
ring. When it cannot, the server reads the saved events and, while it reads, holds live events for that
subscription rather than posting them: the client's reducer trusts the contract's order (`reset`, the backfill,
`backfilled`, then live) and a disk read is the one thing slow enough to break it. An event that arrives during the
read is in the ring by the time the backfill is built, so it goes out as part of the backfill and is skipped when
the queue drains — the ring and the disk overlap, and sending an event twice would show the same step twice.

**Screenshots are shrunk after they are saved.** A PNG is written as it arrives; once the store has been quiet for
15 s (`COMPACT_QUIET_MS`), and again at worker start and on the six-hourly storage alarm, `sw-image-compact.ts`
re-encodes each settled session's PNG data URLs as lossless WebP and `SessionStore.compactImages` rewrites those
events in place. Measured on 264 real run images: 41.6% of the PNG bytes, every pixel equal. The rules:

- **Lossless, and checked.** The image worker (`image-worker.ts`, in the offscreen document) decodes its own WebP and
  compares every pixel with the PNG's; an image that is not opaque, not smaller, or not identical stays PNG.
  Chromium's built-in `convertToBlob("image/webp")` is not used: its lossless effort came out LARGER than the PNG on
  half of the measured images, so the encoder is libwebp in WASM (`@jsquash/webp`).
- **Only the events.** They are what a transcript and the exports show. A row's `history` is what a resume sends
  the model, and the running loop's own array, so it stays PNG: no model is ever sent a WebP it never saw, and
  Ollama's runners may not decode one.
- **Under the write lock, against the same row.** The encode runs outside the lock (seconds); each rewrite inside it,
  only if the row is still the one that was read, so a session deleted or evicted meanwhile is not written back.
  `row.bytes` and `row.split` move by what the images saved, and `row.compacted` records how many events were gone
  over. A row without it (saved before this existed) is compacted whole.
- **Committed in chunks, so a closed browser loses little.** A session is rewritten `COMPACT_CHUNK_IMAGES` (8) new
  images at a time, each chunk one IndexedDB transaction that also advances `row.compacted`. A browser closed during a
  pass loses the chunk in flight; one closed before the pass ran loses nothing. The worker's start schedules a pass,
  which carries on from each row's `compacted` (`tests/e2e/image-compact.spec.mjs` closes and reopens a profile).
- **In the housekeeping log**, subsystem `sessions`: `compact-pass` when a pass with work starts, `compact-images` per
  session (bytes saved, images found and compacted, `from` above 0 when it carried on from an earlier pass), and
  `compact-pass-done` with the totals. A pass the browser stopped has no `compact-pass-done`. A failure stops the pass
  (`compact-images-failed`, a warning) and the next write or alarm tries again.

## What a session is CONTINUED from

The saved events are a transcript. Resuming needs the model's own history, and the two are not interchangeable: a
reader wants the steps and their outputs, a loop wants the message array. So a row carries a `history` beside its
events (`SessionHistory` in `session-store.ts`), and `putHistory` OVERWRITES — the newest is the whole of it, and
the older ones are worth nothing.

**It is written from one place per kind, in `sw-sessions.ts`.** `saveChatSession` writes both halves of a chat: the
`ml_session_<hash>` record `ml.resumeChat` rehydrates from, and the row's history. `SAVE_SESSION` (a page's
`{ save: true }` chat) and `sw-chat.ts`'s own `persist` both call it, so the record on disk and the saved session
cannot disagree about what a chat is. `saveRunHistory` writes the one half a run has, at each checkpoint and at
settle.

**Why not the run's own snapshot.** A live run is already mirrored to `ml_bgrun_<runId>` (`persistRun`), and that
looks like the same thing. It is not: that snapshot exists to survive an eviction MID-run, it is deleted the moment
the run settles, and a hydrate rejects one older than `STALE_BGRUN_MS`. Resuming a session is a question asked of a
run that finished yesterday, which is the case the snapshot is built to forget.

**`{ save: true }` now means kept.** A chat that persists itself is a session the store holds, so `saveChatSession`
marks it. The two spellings of "saved" were separate before, which left a `{ save: true }` chat with its record on
disk and no row to hang a history on. A RUN is the other way round: `saveRunHistory` never marks anything, because
whether a run is kept was already answered by `ephemeral` or `persistUiRuns`, and a history must not become a second
way to answer it. A history for a session the store does not hold is dropped.

## Resuming a saved run on another page

`session.resume` makes a saved run live on a tab. It does NOT take a turn: the person's next `session.send` is the
turn, which is why resuming something still running is a `conflict` rather than a no-op.

**It is the cross-page machinery, not a second one.** A run that navigates already re-adopts on the new document:
`_adoptRun(hash, rebuild)` rebuilds the builtin toolset from the carried `RebuildConfig` and registers the run by
hash, and `__mlSessionSend` already routes a message for a registered hash to `agentRegistry` rather than to the
chat path. Resuming reuses all of it. The only thing that was missing is that `RESUME_RUN` reads `bgRuns`, which is
worker memory, so a run that settled yesterday was not in it.

So the worker hydrates `bgRuns` from the saved history before relaying the adopt, and `RESUME_RUN` needs no change
at all. That is why the stored history carries the whole `StartRunPayload` rather than just the messages: the system
prompt, the tool descriptors and the rebuild config are what make a run continuable, and none of them can be
reconstructed from the transcript.

**A page that does not take it leaves nothing behind.** If the adopt is refused or unanswered, the worker deletes
the hydrated `bgRuns` entry and untracks the run, because the next thing to read that map would otherwise believe
that tab owns the session.

**The note is written only after the page has it.** `session-resumed` says where the session is now, where it was,
how long it sat and what it lost — a fact about the session, so a note for a resume that did not happen would be a
lie. It is for the person (the transcript divider and both exports) and is not shown to the model, which reads its
run's policies through `ml.current.policies`. `RESUME_DROPS` (session-commands.ts) is the list, kept beside the
command that causes the loss so the divider and the exports cannot disagree; the run's policies survive a resume
and are listed in the note's `kept`.

**Its `id` identifies the RESUME, not the session.** The index de-duplicates a note by id, because two surfaces can
report one resume. A note identified by the session would mean a session that moved page twice showed one divider
for both, with the second silently dropped.

**The index rebinds itself.** A resumed run's events reach the worker trusted and carry the new tab, and a
background-hosted session takes its owner from a trusted event, so nothing has to move the binding by hand. The
worker's own note (trusted, from the tab that holds the run) also sets the row's `page` to the new url and tab, which
is what clears the resume bar below; a page's copy of a note moves no row.

**Where the page offers it.** `resumableHere` (grants.ts) decides, and the condition that matters is
`page.tabId` being absent — the index drops it when a tab closes and keeps the url, so that is the tell that the
run has nowhere to live. It is also exactly when `session.send` would end at a closed tab, so the resume REPLACES
the composer rather than sitting beside it: two ways to continue one run is one too many, and one of them would
always fail.

**A run with no tab says so, in the resume bar's place.** When the row's `background.noTab` is set (the worker holds
the run with no open tab, ASYNC_CALLS.md "A session with no tab shows it"), a banner replaces the "tab closed" bar:
`noTabText` (`src/chat/no-tab.ts`) says it has no tab, what is still running or waiting (`taskMarkText`, the HUD
card's words), and that a result is read at its next turn. Two gates, each on what is actually there. "Bring it here"
opens the resume form above and asks the `session.resume` grant directly (`mayBringHere`), not `resumableHere`, which
is false for such a run once the worker holds it (the composer reaches it). The sentence "A message sent here starts
its next turn, with no page" is added only when the composer is drawn under the banner, so the banner never points at
a composer that is not there. The banner's buttons are a row at its end, where the release's Stop will sit. The phone
draws the same banner from `SessionChrome.noTabText`/`canBringHere`.

**A runtime that resumes with no tab keeps the composer** (`capabilities.detachedResume`, TABLESS_RUN.md §As built,
part 4). There the "tab closed" bar is not drawn and the banner has no "Bring it here": a run whose tab closed keeps
its composer, and its first send is `session.resume` with a `detached` target and then the `session.send`
(`resumesOnSend`, in `sendToSession`). A refused resume returns `ok: false` before anything is sent, so `sendHeld` puts
the text back in the composer. The page chip beside send (`PagePick`, page-chip.tsx, through `composerTools`) is the
way to a tab: `page: none ▾` opens `ResumeSession` with `attach` ("Pick a tab": no step budget, no turn taken, the
next message is the turn), and on a run with a tab it is that tab's title, read-only. It works between turns only:
while the run is going it says that picking a tab waits for the turn to end. A device without the `session.resume`
grant reads `page: none` with no picker. `detachedResume` is its own flag because `detached` shipped meaning
`agent.start` only, and a runtime from then refuses the resume; such a runtime keeps the bar and "Bring it here". The
phone keeps the bar for now (`SessionChrome.canResume`).

The WHERE picker is one component (`useTargetPick`), shared with the start page. Resuming is a navigation from the
agent's side, so offering it a different set of places to go than a fresh run would be a difference with nothing
behind it. The form has no message box, because resuming takes no turn, and it says what the resume will LOSE
before it happens rather than only reporting it in the transcript afterwards — a person deciding where to resume
wants that first.

**A chat with no page is refused**, and that is not a gap: it is already this worker's wherever it is, and
`sendChat` rehydrates it from storage on its next message. Giving it a tab would give it a page it does not use.

## Which sessions are kept

Three routes to the same flag, and they are not the same question:

- **A command that started the session** (`chat.start`, `agent.start`) keeps it unless it said `ephemeral`. The
  worker decides, from its own command handler.
- **A run this browser's own UI started** (the Commander HUD) is kept when `config.persistUiRuns` is on. The shell
  passes `keep` into `__mlStartAgent`, the run reports its session through the same `_onSession` the chat page's
  commands use, and `sidebar/shell-session-relay.ts` hands the hash to the worker. The run's events do NOT carry a
  `save` flag of their own: that would be fourteen emit sites to keep right instead of one message, in a file that
  is split often.
- **Code** keeps nothing unless it asks: `ml.createChat({ save: true })` as before, and `ml.agent()` not at all.

**A keep request can arrive before the session does.** The hash is minted just BEFORE the run's first event, so the
worker holds a request for a hash it has not seen and applies it when the session appears. Assuming the other order
is easy — `markSaved`'s own docstring assumed it, correctly for the command path and wrongly for this one — and it
fails silently, as a run that simply is not saved.

The request reaches the worker from a page, so the pending set is bounded: a page can name a hash that never
arrives. What it costs to claim one is a session row, which the store's budget already bounds — the same standing
a page's own `{ save: true }` chat has always had.

## This device's own views: the box's panel and the Python bench

The resource panel and the bench are the extension's own UI — they talk to this browser's worker over `chrome.*`,
which `src/chat/` may never do. So the core does not import them. It asks for them, through `ChatExtras`
(`src/chat/extras.ts`), and the entry that has them fills it in (`src/chat-ext.tsx`); the web entry passes none and
the bundle never sees them.

**Each is asked PER RUNTIME, and that is the whole point of the argument.** A resource panel drawn from this
browser's worker describes THIS browser's box; rendering it beside a session running on someone's lab box would be
a lie told confidently. The extension entry answers for the runtimes its `LocalHost` reports and null for the rest,
so a `HubHost` runtime arriving later gets nothing without a line changing here.

**Both are asked twice**, which is the rule the rest of the page follows in a second place:

- the RUNTIME reports the capability (`resourcePanel`, `pythonBench` in `src/sw/sw-sessions.ts`), and
- this DEVICE holds something to draw it with.

A phone reaching the same runtime over the hub reports the same capabilities and draws neither, not because it is a
phone but because it holds no implementation — and nothing in the page asks which it is.

`pythonBench` is MEASURED, not declared: `pythonBundlePresent` (`sw-python.ts`) opens the bundle's own Pyodide core and
the wheel of every start-up package, once per worker life, and the capability is false until it has. The wheels are
gitignored and the build only warns without them, so a declared `true` would offer a bench on a fresh checkout that
then fails with `ModuleNotFoundError: No module named 'numpy'`.

Where they go: the panel is the first tenant of the PANE ON THE RIGHT, which is the shape the state inspector wants
(§The state inspector in the spec), and the bench is a full-width drawer in the grid's second row, as it is in the
sidebar — it is a workspace, not a sidecar of whatever is beside it. The panel's dragged height does not follow it
into the pane: it carries one because in the DevTools panel it fights the session list for room, and in a pane of
its own there is nothing to fight.

Not done: `services().bench` stays false here, so a python code block in a transcript does not offer to open in the
bench. That flag is one boolean for the whole surface, and a session on another runtime would be offered a bench
that runs somewhere else — it wants to become a question about a session before it can be turned on.

## Finding one session among many

**The search page** (`search-page.tsx`) is the one place to find a session: Gemini's, in the main pane — a pill to
type in, then EVERY session newest first with its date at the right (the time for today, the day this year, the
year before that), drawn 40 at a time as the end scrolls into view. The list's search button, the rail's, and the
list's "Older sessions" row all open it. It matches what a person would use to name a session out loud: the title,
the task, the page it is on, and the runtime. It replaced an inline filter over the list and a slide-over "older"
view, because two ways to find a session is one more than anyone remembers. The runtime is named on a row only when
the results span more than one runtime.

Past what the page holds it asks the runtimes: `sessions.list` (live and archived merged, newest first) a page at a
time as the end scrolls into view, and, once typing pauses (250 ms), `sessions.search`, which reads every word an
ARCHIVED session holds and answers with a snippet, drawn as text with the «match» picked out. The snapshot is still
filtered locally, so a runtime without these commands finds by title. An archived row is marked, and opening it sends
`session.unarchive` first. The fake host keeps a demo archive (30 sessions) so all of this runs in the web build.

**A runtime's group folds**, by id, stored per device. A folded head draws no count: the list is not where a number
of sessions helps anyone, and an open group with nothing recent says so in words.

**Recent and pinned** (`SessionList`, `row-menu.tsx`). The list shows the last `RECENT_DAYS` (30) of each runtime,
under a **Pinned** group that spans runtimes, and ends in an "Older sessions" row with a count that opens the search
page. A session that is RUNNING or WAITING is recent however long ago it started: the list never files away
something that wants you.

**A pin is held twice** (`setPin`, row-menu.tsx). This device's copy (`pinned`, `view.pinned`) orders the Pinned
section at once; the runtime's (`session.pin`, `SessionSummary.pinned`) is the one that keeps the session from
retention and eviction, and it reaches every device as an upsert, so a pin made on the phone shows here too
(`isPinned` is either). A runtime past its limit answers `conflict`, said as a notice, and the device's pin is taken
back rather than left claiming a pin the runtime refused. A runtime with no `session.pin` keeps the device's pin
alone.

**A session with news you have not seen is UNREAD** (`read-marks.ts` `isUnread`, `readState`, `view.read`): its title is
bold in the list, and nothing else changes (the dot slot says what the run is doing, and an accent dot there was the
same colour as a running one; there is no count, because the number of events a run emits is not one anybody wants read
to them). Unread means the session's `lastTs` is later than BOTH this device's baseline and the newest event of it that
has been on screen here, and it is not the session open now. The BASELINE is the moment this device first loaded its
state, stored once (`{ since, seen }`) and never moved: a naive stored "unread" would mark every session the first time
the page opens, and a mark on everything teaches nobody anything. So a session that last moved before the baseline is
never unread, and what happens after it is news: a session that moved while you were in another one, a run that
finished while the app was closed, a session started on another device. The baseline is on THIS device's clock and the
marks on the runtime's, so the list compares `lastTs - clockOffsetMs` to the baseline and the raw `lastTs` to the mark.
Opening a session marks it seen up to its newest event, when the open pane is at the end of the transcript in a visible
tab (on the phone, when it is open over the list: `mobile/src/read-marks.ts`); a run resumed that moves again is unread
again. A bad ending is unread news like any other, and once seen keeps its words ("failed", "stopped at its step cap")
and loses its dot in calm view. That dot ignores the baseline (`endingSeen`): a failure is worth one look on every
device, so on a fresh device an old bad ending keeps its dot until it is opened there, though its title is not bold. A
RUNNING session is never unread (its dot says it is working, and a title that went bold on every step would be the mark
that is always there); when it ends, or stops to wait on you, its newer event is news then. A running or waiting session
keeps its status dot whatever you have seen. Storage hears of a mark at most every 2 s while a session streams and at
once on leaving it, hiding the page or a status change (`throttledWriter`, `flushReadMarks`); the screen has it
immediately. The marks keep the newest `READ_MARKS_MAX` sessions. Per device, like a pin; the first version stored the
marks alone (a flat key to stamp map), and that loads with a baseline of now and its marks kept, so an upgrade marks
nothing.

**Earlier events** (`EarlierEdge`, chat-app.tsx) draw the store's `earlier` state at the top of a transcript that does
not reach its start: an older page is fetched as the edge scrolls into view, with the reading position held from the
bottom so the text does not jump; a failed page says the runtime's reason there with "Try again"; and TRUNCATED (the
events are gone) is its own sentence, never drawn like "there is more".

**A row's `⋮`** (Pin / Delete…) arrives with the pointer in the corner the timestamp used, shows on keyboard focus, and
is always shown on a touch screen. Row and `⋮` are SIBLINGS in `.chat-row-wrap`, because a button cannot hold a button.
The menu is `position: fixed` from the button's rect, because the list scrolls and clips. In calm view a row draws no
timestamp at all: with the menu taking that corner on hover, a hover-revealed time would never be seen, while its
invisible width cut every title short. **Delete** is offered only where `session.delete` may be sent, and goes through
one modal confirmation (`DeleteConfirm`, focus on Cancel). The row leaves when the runtime says the session is gone,
not when the button is pressed. **Rename is absent on purpose**: a title is the runtime's, and a rename kept on one
device gives a session two names on two screens. It arrives with a `session.rename` command.

## Which tab a run is driving

`SessionSummary.page` has carried the URL, title and `tabId` since the index existed, and nothing rendered it: the
header read `Work laptop · qwen3:32b`, which names the machine and the model and not the document being acted on.
On a page whose whole point is that an agent owns several tabs at once, that is the missing half of a session's
identity. The host now sits in the list row and in the header's sub-line, with the title and the full URL in the
tip, because a URL is long and both places ellipsize.

It is deliberately NOT a link. Opening the URL would make a second tab showing the same document, which is exactly
not the tab the run holds, and the contract has no command for bringing an existing one to the front.

**The peek** (`PagePeek`) sends `tab.screenshot` for the session and opens the result in the same full-size view an
image in a transcript opens in. Three conditions, and each one is a real case rather than defensive coding:

- `page.tabId` absent means the tab it worked in has closed — the same tell `resumableHere` reads — so there is
  nothing to capture and nothing is offered.
- The runtime must report `capabilities.screenshots` and this client must hold the `screen` scope.
- The browser can only capture the tab its window is SHOWING. A run working in a background tab is refused with
  `conflict`, and the store puts the runtime's own sentence on screen. Capturing it anyway would mean attaching the
  debugger, which puts a banner on someone's display for a remote look; `src/session/session-commands.ts` refuses on
  purpose, and the demo world keeps the rule so the UI is developed against it.

## Calm view, and the list pane

Two device preferences, both in `view-mode.tsx`, both stored through `ClientPlatform.prefs` and seeded by the entry
before the first render so the page never paints one mode and then the other.

**Calm is the default, and it is why this page exists.** The DevTools panel's transcript rendered at page scale is a
log viewer: a step counter on every turn, a model pill, a raw-argument toggle, a token footer, a hash in the
header's most prominent corner. None of that is wrong in a 360px drawer beside the page being driven — it is what
someone debugging a run came for. It is wrong in a tab someone is thinking in.

Calm sets `data-focus`, the same root attribute the panel's own focus mode uses (`src/sidebar/prefs.ts`), and then
`chat.css` adds what only a whole page needs: a reading measure (`--read-log`, 708px, for the transcript, a little
wider than `--read`, 672px, which the composer and everything standing where it stands keep), a bubble for your own turn and no
container at all around the reply, and provenance that appears under a pointer instead of sitting above every
paragraph. The brain glyph is the panel's, deliberately: same idea, different default.

Three rules it follows:

- **Everything is a hide, never a restructure.** The document is the same one the export, the search and the toggle
  see, which is the standing rule that a run's raw, model-facing view may be quiet but never unavailable
  (AGENTS.md §Showing a run). The approval gate never quiets, because it is the one thing in a transcript that is
  waiting on a person.
- **The page reads its OWN preference, not the panel's `focusMode`.** They share an origin, so writing that signal
  from a tab would silently reconfigure the DevTools panel docked beside a page. The two chat entries call
  `installViewPrefs` where they used to call `applyFocus`.
- **Hover-reveal lives behind `@media (hover: hover) and (pointer: fine)`.** The same rules on a touch screen would
  hide the timestamps, the copy button, the counters and the hash with no gesture that brings any of them back, so
  a phone gets them dimmed and a mouse gets them on demand.

**What calm does one level in**, all of it CSS over the same document:

| | |
| --- | --- |
| a tool step | no chevron (the row is the button and its cursor says so), no `In:` / `Out:` labels, no `rendered \| raw` switch, no `Out` at all while it waits on a person, no rail while it is collapsed, room between what ran and what came back, and the pointer and the clock on one line |
| a message with an element folded in | the typed words and the element's chip, with no `rendered \| raw` switch (`PromptDisplay`; docs/dev/export.md) |
| a step opening | animates from `height: 0` to `auto` (needs `interpolate-size`), so a long body does not shove the page down in one frame. The close is not animated: the component unmounts the body, and keeping every step's body mounted for a whole run to animate its removal is an expensive way to buy a fifth of a second |
| a dataframe | its controls appear when the pointer is on the table, bottom right — the top left is where the column names are |
| a citation | the tip belongs to the CAPTION, not the whole embed: an embed is something you read, and a tip that fires anywhere over it explains the frame on top of the contents. The link form drops the accent colour for the citation green under ordinary text |
| a reply | copy and the timestamp move UNDER it (they are what you want after reading, not on the first line), the status dot goes unless it is saying something other than "this worked", and the collapse control moves into the gutter |

### Grouping a run's tool calls

A long run is mostly machinery, and calm's default rule for it is deliberately CONSERVATIVE, because it is
guessing: it folds only a run of ADJACENT turns that called the SAME tool, at least three of them, which has
ENDED, where nothing was said and nothing revised (`step-streak.tsx`, every clause argued there and in
`tmp/design-tool-streaks.md`). The honest condition is "a run of rows that say nothing a reader could tell
apart", and in this view — where a collapsed row's output preview is hidden as spam — the tool's name is exactly
that set.

**"Group all tool calls" (Settings → This page, beside the other display preferences; `view.groupAll`) is the reader answering every one of those
arguments at once, and it is ON unless a device turned it off** (`installViewPrefs`: an absent answer means on, a
stored `false` stays off; `tests/chat-core.test.mjs`). So the clauses that protect a legible row go: a different tool, fewer than
three, a tail still growing, a revision's header. Two do not, and neither is about legibility —

- **a gate is never grouped.** A decision waiting on a human is not machinery, and no display preference may hide
  one. (An ANSWERED gate is ordinary work again and folds with the rest: the refusal is about the decision, not
  about the tool or about it having needed approval.)
- **prose is never grouped.** What the model SAID is the thing this view exists to show. A turn that said something AND called tools is split (`splitProse`, `step-streak.tsx`): the remark stays where it is and its calls fold with the neighbouring run; a split whose calls folded with nothing is rejoined, so an unfolded turn looks as it always did.
- **the thinking after a group's last call comes out of it.** With a final answer directly after the group, the thinking turns after its last tool call lift to just before that answer (`splitTrailingThinking`, `step-streak.tsx`), so they open without opening the group; a block under `MOVE_THINKING_MIN_TOKENS` (20) or with no text stays in, thinking between calls stays in, and a run with no final answer (stopped, failed, running) keeps all of it in the group.

Two consequences worth knowing before changing it. The minimum is counted in CALLS, not turns, which is the only
counting that answers both halves of the question — one lone step is not a group, while ONE turn whose model call
decided on five tools is. And the group folds a LIVE tail, unlike the default rule: because a group of two exists
almost at once, every later call joins a row that is already closed, so nothing collapses out from under a reader
and the toggle does something while a run is going (the row says `running…` while any member is pending).

The signal lives in `src/sidebar/store.ts`, not here, for the same reason `focusMode` does: the shared session
views render on three surfaces and may not import from `src/chat/`. The page's toggle drives it, exactly as calm
drives `focusMode`.

**A FOLD MAY NOT SPAN A BOUNDARY** (`breaks`, both rules). Answers — a run's cap seam among them — and the
reader's own mid-run messages are placed into the transcript BY POSITION, after the fold has been computed. A
streak that merged across one left that item rendering below the whole block: a "stopped at its step cap" seam
appeared under the seven steps it sat in the middle of, which says the opposite of what happened. A demo caught
it, because a finished transcript shows a plausible-looking order and nothing throws.

**Nothing is dropped, as always.** The busy view keeps the whole trace, both exports keep it, and a citation into
a folded group opens it (`holdsSeq` + `revealSeq`) — a jump that silently did nothing would be a new way to break
what `scrollToStepSeq` exists to prevent, so it has a test on both sides.

### A step cap that was continued past

A capped run someone pressed Continue on keeps its "stopped at its step cap" answer, and the next stretch is
appended under it. Read top to bottom that is a run announcing it has ended and then going on, and the question it
provokes — "did I ask for that?" — is a question about a budget. So the answer is replaced by a SEAM
(`CapDivider`, the `.nav-divider` motif the page already uses for a navigation and a resume) saying what it
stopped at and what it was then given.

Two things that look like details and are not:

- **The trigger is "the run has gone PAST this answer", not "is this the latest answer".** The latter stays true
  for the whole continued stretch, so the collapse would happen only when the run finally ended — long after the
  reader met the version that reads as a contradiction.
- **The budget comes from `capRaises`, not `maxSteps`.** `maxSteps` is only the budget NOW; a run continued twice
  asks the question twice, and the first seam would be labelled with the second grant. The reducer keeps every
  `agent-cap` with its stamp, and a seam takes the raise falling between its own answer and the next one.

The answer it replaces is boilerplate the runtime wrote, and the seam says strictly more — but it is kept in the
seam's tip and both exports still carry it whole, which is the standing rule (AGENTS.md §Showing a run).

**NO HEADER BAND on the wide layout.** What a header held has gone where each part belongs, because the four
things in it had four different scopes and only one of them was about the page:

- the session's TITLE, the runtime, the model and the page are the transcript's first line (`.chat-lede`) — there
  when you arrive, gone as soon as you scroll, which is exactly as long as they are worth the room;
- navigation lives at the left edge: with the list hidden, a RAIL (`nav.tsx`) keeps `☰`, a new session and search
  there, Gemini's shape, and the list's column narrows to the rail's width (`--rail-w`) instead of to nothing;
- the view toggle, the box, the bench and Settings are the PAGE's, so they live in ONE menu behind a gear at the
  bottom-left — of the rail, or of the list when it is open (on a phone, in the list's header). It opens as a sheet
  of rows with a glyph each. It replaced a `⋮` floating bottom-right, which had to push the composer and a form's
  last button out of its way; the left edge has nothing to fight. The box and the bench are asked for PER VIEW:
  the open session's runtime where it offers one, otherwise the first online runtime that does, so reading a session
  from a machine with no graphs does not take this browser's out of the menu (the label names whose they are).

A phone keeps its header: it holds the way back, and there is no room to float anything over a 390px column.

**What hides, and what does not.** Anything you go LOOKING for stays put — the toggles, the reply's copy, the
composer's counters, quiet but present. Only what belongs to a thing you are READING arrives with the pointer: a
table's controls, a code block's, a citation's tip. The rule exists because five separate hover-reveals turn
finding a control into a memory game.

**Panels dock to an edge** (`dock.tsx`), DevTools' way: the resource panel and the Python bench, each to the top,
right, bottom or left of the reading column, picked from the region's `⋮` (which also maximizes, until Escape, and
closes). Left and right run the column's height and top and bottom sit between them; the frame is the grid's second
column, so the list and its rail keep the page's full height. Panels on one edge are TABS, and the tab bar is also
the visible panel's header: a panel wraps its header row in `PanelHead` (sidebar/panel-head.tsx) and the dock renders
it into the bar, so there is one bar rather than tabs over a row of controls. Elsewhere (the DevTools panel) there
is no dock and the row renders in place. Regions resize from their inner edge down to a 64px strip, and the layout
(the tree per edge, size per edge, where each closed panel goes back to) is a device preference (`dockLayout`). A phone draws every
open panel as one full-screen region. Two traps: `PanelHead` portals with Preact's own `render`, never
`preact/compat`, whose global hooks turn `onChange` into `onInput` for every text input in the bundle; and context
does not cross that portal, so a header row reads signals and props only. Docked panels read at their own base size
(`--panel-fs`, "Panel text size" under Settings → This page, default the DevTools panel's 12px), because they size
everything off `--fs` and inherited the page's 15px. In a dock the resource panel's plots drop their 72px height and
44px floor and fill the region, so a region dragged to a strip shrinks the charts before anything scrolls. Each tab
has an ✕ that arrives with the pointer.

**A region holds groups, and a tab moves by dragging it** (`dock-layout.ts` for the data, `dock.tsx` for the
drawing). Each region's content is a tree: a GROUP of tabs, or a SPLIT laying groups side by side (`row`) or stacked
(`col`) with a draggable divider between each two. Dragging a tab by its title shows a translucent block where it
would land: the whole group when it would join that group as a tab (its bar, or the middle of its body), the half
when it would split off on that side (the outer quarter of the body), a strip when it would start a region on an
empty edge of the column. Escape abandons a drag, and a drop that would change nothing is no target. The group's `⋮`
makes the same moves in two steps ("Move next to…", then a row per group with "as a tab" and the four sides), so none
of them needs a pointer. How deep splits nest is one number, `MAX_SPLIT_DEPTH` (1: a region is a row or a column of
groups); every operation takes the limit as a parameter and the renderer is recursive, so a deeper layout is that
number and nothing else, which `tests/dock-layout.test.mjs` keeps true by running the operations at 2. A split the
limit refuses is shown in the menu and refused there, and a drag toward it shows the tab block instead.

The tree holds OPEN panels only (`reconcile`), and `home` keeps where a closed one was: its edge, the panel it sat
beside, on which side or as a tab, and the share of the split it had. That is not a nicety: the page does not keep
the bench open across a reload, and the page's first render after one has NO panel open, so without it every split
holding the bench came undone on every reload. The homes of everything closing in one pass are read before any of
it leaves, for the same reason. A layout stored in the first format (an edge per panel, a tab per edge) opens as one
group per edge with the tab it was showing; one saved deeper than the limit folds the too-deep split into one group.

**Code has its own size** on this page, `--code-fs` (12.5px by default, the device's "Code size" setting,
`codeSize` in view-mode.tsx): transcript code, the Python bench's editor and what it prints. It used to be a fraction
of the prose, and the bench, built for the panel's 12px base, inherited the page's 15px and came out a size and a half
too big. The extension's "Panel font size" sizes the DevTools panel and the overlay, never this page, and says so.

**Settings** open as a SHEET in the main pane, always, because the page's own display settings need no runtime. Its
tabs: "This page" (device preferences), "Runtimes" (each runtime's facts, models and storage, read-only, over the
contract), "Extension" (the extension's configuration, only where a runtime reports `localSettings`) and
"Housekeeping" (the DevTools panel's housekeeping log, through `ChatExtras.housekeeping`, extension build only). The
gear that opens it reads "Views & settings", because its menu also holds the view toggles and an item called
"Settings" inside a button called "Settings" read as a loop. The sheet's head is `SheetHead`: the title with a round back button hanging in the gutter. Settings
open as a SHEET in the main pane, the search page's shape (`settings-page.tsx`: one column, a title, a
back arrow, Escape from anywhere via `useEscapeCloses`): the extension's own settings view (`settings.tsx`, the DevTools panel's), supplied
through `ChatExtras.settings` and offered where the runtime reports `localSettings` — so only the extension build
has it, and it edits the same `chrome.storage.sync` the popup and the panel do.

**This page's theme** is its own (`pageThemeMode`, `view.theme`, per device): a page for thinking may want light
while the DevTools panel and the HUD stay dark. `pageTheme` in sidebar/prefs.ts overrides the extension's Theme in
`resolveTheme` (and an uploaded VS Code panel theme) while set; `installPageTheme` (page-theme.ts, the entries only,
since it touches `matchMedia`) applies it and redraws on any change. "Like the extension (…)" is offered only while the
extension's Theme is not Auto, since otherwise it means System. The chat entry loads the extension's config at start
and follows it; it used to load only inside the Settings view, so the page drew the default theme until then.

**The attention list** (`attention.ts`, `attention-page.tsx`) is what needs someone's hand before a runtime works
fully: no model, an unreachable backend, site access on "on click", a lapsed archive folder, a build without Python's
wheels, and two suggestions (a utility model, tab group names). It is opened from an inbox above the gear, which is
absent when the list is empty and counts problems only, never suggestions. Nothing is stored: every item is derived,
so fixing a thing is what removes it, and only a suggestion can be dismissed (per device, `view.dismissed`).

Items are CODES, turned into sentences here. Nearly all of them are facts about a runtime rather than the viewer (a
phone driving a laptop needs to know the laptop has no model), so a runtime is meant to report its own as
`capabilities.attention` (`sw-attention.ts`: the model, the backend, site access, the permissions, the archive folder,
the Python wheels, and two suggestions, `archive-off` and `archive-folder-none`), read defensively: strings of at most
64 characters, and a code this page does not know is shown in general words. Codes and not prose, because a remote
runtime's text is untrusted and the sentence depends on where it is read. The page checks nothing itself: the worker
follows permissions and settings, so a fix clears its item through the runtime's own description. A fix is offered
only where this device can apply it: `ChatExtras.fix`, started synchronously by the click (a permission prompt and the
folder picker open only inside one; "Keep them" writes `sessionArchive`, "Pick a folder" and "Reconnect" are the
Settings section's own `pickFolder`/`regrantFolder`), or Settings opened on its Extension tab; anywhere else the item
says on which runtime it is fixed. The archive codes wait until the worker has read whether the archive is on.

**The page chip brings its tab to the front** with `tab.focus`, a contract command (tab and window both), so a phone
driving this browser over a hub gets the same button. It started as a device-local `ChatExtras.focusTab` stand-in
and was deleted when the command landed (#183).

**The list pane hides** (Gemini's move): the pane stays mounted and slides, so its scroll position survives, the
grid column animates rather than the body jumping a column's width, and `visibility: hidden` takes it out of the
tab order while it is off screen. Only on a wide layout — a phone shows one pane at a time either way, so there the
list is a screen you go back to. The way back is a `☰` in the header of whatever pane is left, including the empty
one, because a control that moves when nothing is open is a control you hunt for.

## Not yet

- `CompositeHost.events` attaches to the host that owns a runtime when it subscribes, and does not move if a
  higher-priority host reports that runtime later.
- The panel's tooltips (`cursorTipOn`) are pointer-only, so on a touch screen their prose is unreachable.
- The standalone web client has no way yet to know that the browser it runs in is also one of its hub runtimes, so
  `isLocal` is answered only by `LocalHost` (the extension's own page, which lists that one runtime).

## The phone's cache of seen sessions

`src/chat/event-cache.ts`. A phone whose app the OS killed would otherwise refetch every session it reopens, so the
store (given an `EventCache`, which only the phone's page passes) keeps, per session, the events its SUBSCRIPTION
delivered and the feed's position (`SessionFeed.snapshot`). On a later launch it replays the copy and then subscribes
FROM that position: the runtime sends only what is new, or `reset` if the history changed while the app was closed,
which clears the copy through the store's ordinary reset path. No new rule was needed for correctness; the contract's
resume and reset already are the reconciliation.

- **Never the truth.** A copy of what the runtime said, replaced whenever the runtime says otherwise. It does not
  contradict "a transcript changes only when the runtime says so": everything replayed, the runtime said.
- **What is saved is the subscription's history, not `applied`.** A page of older events REWRITES `applied`, and a
  copy saved from it would claim a history the saved position does not start at. `seen` records only what the
  subscription delivered, and where that history began (`earlier`), which older pages never move.
- **Bounded, by TRIMMING.** A session over `CACHE_MAX_BYTES` is cut down to its newest events rather than dropped,
  and past `CACHE_SESSIONS` the least recently saved goes. It used to be dropped whole, on the reasoning that half a
  session is worse than none — true of a copy that lies about where it starts, and not true here, because
  `earlier.from` exists to say that history continues before what is held and is already persisted. The old rule
  also inverted what anyone wants: the biggest sessions are the most annoying to refetch over a hub, and they were
  the only ones kept at nothing. Trimming takes WHOLE EVENTS off the old end, which is what keeps it safe — `feed`
  is the subscription's position at the new end, so it stays as true as it was. Nothing is taken out of an event:
  dropping a screenshot-heavy run's images would fit far more and would make the copy misrepresent itself, with no
  way in the format to say the captures were left behind. Two honest floors remain — a single event over the cap,
  and events that cannot say their `pos`, since a copy that cannot state where it begins would have to claim the
  session starts there.
- **A slow cache is an empty cache.** An open waits at most `CACHE_LOAD_MS` for the copy, then opens normally: the
  page outside the app, where nothing answers the store, used to sit on "Loading…" for the store's 15 s timeout.
- **Where the phone keeps it:** the app's DOCUMENTS (`mobile/src/store.ts`, names starting `ev`, under
  `Documents/events/`). It was the cache directory, out of backups and purgeable by the OS, which is the right
  promise for an optimisation and the wrong one for history a reader relies on with no signal. What makes that
  affordable is that the copies bound themselves (above), so this is an archive with a ceiling rather than a folder
  that grows until the phone is full. Anything left under the old cache path is simply not found and refetched once.
  Joining or leaving an account clears it (`native-embed-app.tsx`), so a device never replays the last account's
  sessions.

## Traps

- **A `:has()` anchored on a large element restyles everything under it whenever its subtree changes** (`.chat:has(…)` and `.chat-main:has(…)` did, re-matched on inserts and class writes under the page: removing them took a streamed run's style recalc from 827 to 732 ms over 1.5 s at 4x CPU). Set a class from the component instead (`start-field`, `has-corner`, `has-waiting`, the code block's `finding`); keep `:has()` to anchors whose subtree is small. `tests/chat-restyle.test.mjs` refuses one on `.chat`, `.chat-main` or `.code-block`. The measurement: `notebooks/ui/chat-restyle.ipynb`.
- **An open animation must not change what its box contains.** `chat-step-open` clips with `overflow: hidden`, which makes the body a block formatting context: it holds a float (the `@tool:` chip) and keeps its last child's bottom margin, and when the animation ends `overflow` reverts and both fall out in one frame (a step lost 22px, a group 29px). The bodies are `display: flow-root` so both states agree, and the room under a group is padding, not a margin. A row title (`.astep-said`) inside a group does not fade in: its rows mount with the group. Guarded by `tests/e2e/chat-expand-snap.spec.mjs`.
- **One design language across the surfaces.** The phone app and the chat page's CALM view are the same product on two
  screens: same palette, same glyphs, same order, unless a device fact (a thumb, a sheet, a back gesture) makes one
  wrong. A change to the page's colours or icons is a change to `mobile/` in the same breath. The rule and how the two
  drifted the first time: `mobile/AGENTS.md`.
- **Notifications.** The certificate's deadlines are handed to the OS **in advance** (one pure plan, `src/chat/reminders.ts`),
  which is why they reach a closed app and a push could not; an approval is posted only while this device is already
  running, and only while nobody is looking at it. Only the DURABLE half of a certificate may reach a reminder
  (`notAfterMs`, `mayRevoke`, `renewable`) — `issuerOnline` and `canRenew` are readings of now, and a sentence
  scheduled for next month must still be true when it arrives. Nothing about a session, a task or a page ever goes on
  a lock screen. `expo-notifications` is installed but deliberately NOT in `app.json`'s plugins: its iOS plugin writes
  a push entitlement a free signing certificate cannot grant.
- **Who can renew this device is a runtime that MAY PAIR, not any runtime online** (`canSignRenewal`, `renew.ts`). A
  runtime paired with `may_pair` off (the phone's default since #815) cannot sign another device's renewal, so the
  inbox, both auto-renew starters and `renewSelf` all read it from `RuntimeInfo.mayPair`, which comes off the runtime's
  VERIFIED presence leaf like `mayRevoke`. Absent is "not known" and counts as able, which keeps an older list working.
  With a browser awake that cannot sign, the inbox names it and names the ones that can (`noSignerOnline`), instead of
  "open one of your browsers". A runtime's refusal for this reason, #817's `unsupported` or the older "an intermediate
  may not pair", becomes that same sentence, because it can name the browsers that can sign and the runtime's cannot.
  Nothing on the root device renews another device: `device.renew` is answered by runtimes only.
- **Chat page.** `src/chat/` never reaches `chrome`: the web build fails on a `chrome.*` reference. Events reach
  `sessionMap` only through `SessionFeed` and `onDebug`, never written by hand, and a transcript changes only when the
  runtime says so (no optimistic updates). The background's session index (`session-index.ts`) is fed where the DevTools
  panel is fed, never at a second point: a background run's start and result are emitted page-side on some surfaces and
  background-side on others, and feeding both records a run twice. A page's forwarded event is untrusted and bound to
  its tab. The ONE session with no such pair is a chat the worker hosts itself (`chat.start`, `sw-chat.ts`): it has no
  tab, so no panel can be attached to it, and its events reach the index and nothing else. A run the USER starts
  (the HUD Commander, `agent.start`, a follow-up or Continue on such a run) is ASSEMBLED IN THE WORKER
  (`sw-run-start.ts`), never by the page it acts on: the page used to build it, and could rewrite its task and prompt.
  Both hosts call one `assembleRun` (run-assembly.ts), so a console `ml.agent()` and a Commander run cannot drift. The extension-only views (the resource panel,
  the Python bench) reach the chat page through `ChatExtras`, asked PER RUNTIME: the runtime says the capability
  exists and the device says it can draw it, and a page that answers only one of the two shows nothing.
