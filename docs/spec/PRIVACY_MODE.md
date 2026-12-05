# Spec: privacy mode, a switch that keeps every run off the person's pages

**Status: confirmed (2026-12-03); the state and gates 1 to 9 built, no control or badge yet.** Asked for by Shane on
2026-12-03. The three rulings, the opener rule and what a covered page reads (gate 9) were confirmed by Shane in the
coordinator's session on 2026-12-03. The restart rule ("Lifetime") was measured and confirmed by Shane on 2026-12-03.
Written from an inventory of every path a run takes to a tab, read at main 8726ded0c and re-checked by name at
a6005a17.

## The problem

A run can now be woken with nobody at the screen: an event, a detached call's answer, a message from the hub or the
chat page ([`ASYNC_CALLS.md`](ASYNC_CALLS.md)). Its next step may read or act on any tab it is placed on. Someone who
opens their bank, a medical record or a private conversation has no way to say "not now" short of stopping every run.

## The switch

Three positions, set by the person:

- **Off.**
- **This tab.** No run sees or acts on the tab it was set on.
- **All tabs.** No run sees or acts on any tab, and no run uses the person's browser session: no rendered fetch (it
  opens a tab), no credentialed fetch, no Sheets read with the person's cookies. A fetch without credentials, sandboxed
  Python and `ml.sh` still run.

It is enforced in the WORKER, at the choke points below, never in the agent loop: a page-hosted loop is the page's
own code, and a worker-driven loop is woken by things the person does not see.

## Rulings (Shane, 2026-12-03, confirmed)

1. A covered call is **refused at once**. The model reads one fixed text ("The fixed text") with no URL, title or tab
   id. The run goes on with what needs no page, or ends. The call does not wait for the switch, and the run is not
   paused.
2. "All tabs" also covers **the person's session**, as above.
3. The switch lasts **until it is turned off**: across the worker's eviction and across a browser restart (it fails
   closed). "This tab" follows the TAB through its navigations, and ends when the tab closes.

## State

- One `chrome.storage.local` key, `privacyMode: { all: boolean, tabs: number[], urls: { [tabId]: hash }, pending:
  hash[] }`, declared with `defineState`, with its salt in `privacyModeSalt` and the browser-session marker in
  `chrome.storage.session` (`privacyModeSession`). No key means off. The hashes and `pending` are the restart rule
  below.
- The gate reads a copy kept current by `storage.onChanged`. On a cold worker it waits for the first read before it
  answers any gated call. A gate that answers "open" while the copy loads is the bug this switch exists to prevent.
- It has two more forms, both closed by one queue. The worker's own writes (a closed tab, a swapped id, a tab opened
  from a covered tab, a URL change, a restored tab matched by URL) are queued in the tab event's listener, before
  anything is awaited, and every gate waits for the queue before it reads the copy: a gate asked after the event that
  covers a tab answers covered, never "open" for as long as the write takes. And a queued write on a cold worker runs
  the restart match first, so an event that arrives before any gate cannot fill the copy from storage and skip the
  match. A listener queues nothing when the copy is loaded and covers no tab and matches no URL, so with the switch
  off a tab event reads no storage.
- Turning the gates on changes no ordering on a run's path while the switch is off or the tab is not covered. A gate
  waits on the queue only while a write is in it; with none, it settles in the turns of the read alone, the same turns
  as before the queue existed. A run's start and end are ordered in microtasks (the send that arrives as a turn ends
  answers "busy", `run-start.test.mjs`), and a gate that waited on an empty queue moved that send past the turn's end,
  where it started a new turn instead. Row: `privacy-mode.test.mjs`, "with no write queued a gate settles in the turns
  of the read alone". The ordering rests on that turn count. With a write IN the queue as a turn ends (the person
  covers another tab just then) the order holds too: the person's message (`USER_RUN_ACTION`, not page-started) meets
  no gate before its busy check, and the gates that wait for the write are on the run's side, which keeps the turn open
  longer, never shorter. Row: `privacy-run-order.test.mjs`, the write held in the queue across the message.
- A bad value fails closed. A `privacyMode` that is present but not the switch's shape (`parsePrivacy`, sw-privacy.ts)
  reads as "all tabs", and the worker never rewrites it: it stays so until the person sets the switch. A read of
  storage that fails reads as covered, for every tab, until a read succeeds. A path that cannot wait (a stream's chunk)
  reads the copy, and before the first read it answers covered.
- `tabs.onRemoved` drops a closed tab's id.
- `tabs.onReplaced` moves an entry from `removedTabId` to `addedTabId`. Chrome swaps a tab's id when it puts in a
  prerendered page or one restored from a discard; without this the cover would end at that swap, though the tab is
  the same tab to the person.
- Only extension surfaces write it (`sender.tab` null, our own origin). No page-started type reads or writes it.

### Lifetime

- **A browser restart.** Tab ids do not survive one (measured in 14 restarts, clean and crash: no id after a restart
  equalled one from before; each browser session's ids start from a new base, not from the last one), so a "this tab"
  entry would cover nothing afterwards, and dropping it would uncover the page it was set for when session restore
  reopens it under a new id. Turning every entry into "all tabs" was considered and rejected by Shane (2026-12-03): it
  covers far more than the person chose. The rule, measured and confirmed by Shane (2026-12-03), matches the restored
  tab by its URL:
  1. Each "this tab" entry keeps a salted SHA-256 hash of the tab's LAST COMMITTED URL, refreshed on every URL change
     of that tab (`tabs.onUpdated` with `url`), not only when the cover is set: session restore brings a tab back at
     the URL it last committed, not the one it was opened on (measured: a tab opened on a redirecting page came back
     at the redirect's target). The salt is its own `chrome.storage.local` key; the URL is never stored in the clear.
  2. A NEW BROWSER SESSION is told by a marker in `chrome.storage.session`, which lives in memory and is empty after a
     restart. With no marker the worker sets it and runs the restart match; with one, it is a worker eviction or a
     second start in the same browser session and nothing is matched. A read of the marker that fails counts as a new
     browser session (the coordinator, 2026-12-05): skipping the match would leave a restored tab uncovered. A match after a failed read
     also keeps the entries already pending, so a session that was not new loses nothing (every entry whose id is open
     is kept, point 5); at worst a pending entry lasts one browser session longer.
  3. The match: ONE `tabs.query` at worker start, then `tabs.onCreated` (`pendingUrl`, else `url`) and
     `tabs.onUpdated` (`url`). Every tab whose URL hashes to an entry's is covered under its id, and the entry is
     bound to it as before. Two tabs with the same URL are both covered. Measured: at a startup restore every restored
     tab is already listed at worker start with `tab.url` holding the restored URL, background tabs still `unloaded`,
     so the match comes before the page runs; a tab brought back later by `chrome.sessions.restore` arrives at
     `tabs.onCreated` with the URL in `url` and in `pendingUrl` when it loads at once.
  4. An entry with no match at the query stays PENDING for the rest of that browser session, so a late restore (the
     crash bubble, "restore window", History) is still caught. At the next new browser session a pending entry from
     the one before is dropped: a pending entry lasts one browser session.
  5. An entry whose tab id is still open at that query is kept on its id, not made pending: an extension reload or
     update also empties `chrome.storage.session` while every tab keeps its id. An entry kept on its id takes no part
     in the match of point 3, so a reload covers exactly what was covered before it: another tab on the same URL that
     was not covered stays uncovered. It rests on tab ids not recurring across a restart (measured above). If one
     did recur, this is the rule's one fail-open case: the entry would stay on that id and cover whatever tab now
     holds it, and the restored page it was set for would be uncovered. Re-matching an entry whose id is open but
     whose URL hash differs was not taken: the cover follows its tab through navigations, and one made while the
     worker was down (during the reload) leaves the stored hash stale, so a differing hash does not mean a different
     tab, and re-matching would move the cover off the tab the person chose.
  6. The cold-start gate waits for this query and match as it waits for the first read.

  The two costs, accepted by Shane (2026-12-03): every tab on the covered URL is covered, since two restored tabs on
  one URL cannot be told apart (no API ties a restored tab to its old one: `tab.sessionId` is absent on live tabs,
  `chrome.sessions` gives closed entries with a URL and a title only, and Chrome has no `setTabValue`); and while an
  entry is pending, a tab the person opens on that URL themselves is covered as if it had been restored, because
  `tabs.onCreated` does not say which it is. A page-readable marker (`sessionStorage`, which a clean restore keeps)
  was ruled out: the page can read and delete it, it is per origin, and it was lost on `chrome.sessions.restore`.

  Not measured: when `runtime.onStartup` fires against the restored tabs for an INSTALLED extension (the probe loads
  it unpacked, which is a fresh install at every launch, so only the worker's first line was timed, about 0.5 s
  after the first restored page loaded); the crash bubble itself (native UI; after a SIGKILL nothing was restored
  without it, in Chrome for Testing 151); the `restore_on_startup` setting. The match does not lean on the first:
  the query at worker start plus the two tab events catch a restored tab whenever it appears.
- **A tab opened from a covered tab** (`openerTabId`): it inherits the cover. A link opened from the bank's page is the
  bank's page.

## The choke points

Every path a run takes to a tab's content or identity ends in one of nine places. Gates 1 to 5 cut a run off from the
tab; 6 to 8 close what is left (its URL and title, where a run is placed, the person's session); 9 is the router.

| Gate | Where | What it covers |
| --- | --- | --- |
| 1 | `delegateSend` (`src/sw/delegate-send.ts`) | The one `RUN_TOOL_IN_PAGE` send: every page tool through `sendTool`, `worker-page-read` (python_exec's page tables, a session render's live HTML), `worker-vision-host` (geometry), `adoptOnTab`. In `sendTool` a covered tab takes the shape of the existing no-tab branch and answers with the fixed text. |
| 2 | `ensureDebuggerAttached` (`src/sw/sw-cdp.ts`) | Every CDP click, type, eval, screenshot and shadow resolve, and the CDP isolated world. Turning the switch on detaches the debugger from covered tabs. |
| 3 | `captureOwnTab` (`src/sw/sw-capture.ts`), and `CAPTURE_TAB` in `background.ts` | Pixels without the debugger. `CAPTURE_TAB` with no sender tab calls `chrome.tabs.captureVisibleTab`, which shoots whatever the window shows: it is gated too (`captureShowingTab`, the tab in front, checked before and after the shot). The check is the first line of each, before the tab's `active` is read: a refusal after it would say whether the covered tab is in front. `captureRunTab` and `workerShot` (`worker-vision.ts`) check first as well, so a refusal is never folded into "the debugger failed and the tab is not showing", and the shell of a covered tab is not sent `SHOT_RECTS` (a send of its own, outside gate 1). |
| 4 | `runIsolatedExec` (`src/sw/sw-isolated-exec.ts`) | The userScripts world, and the CDP world. An exec already running when its tab is covered: see "In flight". |
| 5 | `injectRunTools`, `injectForRun`, `injectPageScripts` (`src/sw/sw-presence.ts`), `restoreContentScripts` (`src/sw/sw-page-restore.ts`) | Putting a run's scripts into a tab. Nothing is read here, but it is how a run reaches a page it has not reached yet. `PAGE_PORT_ARM` is sent inside `injectPageScripts`, after the check; `showInOpenTabs`' `PRESENCE_*` sends are about the page's own `window.ml` (the router refuses a covered page's every call, gate 9), and its injection goes through `injectPageScripts`. |
| 6 | `currentEnv` (`src/sw/sw-current-env.ts`), `workerPageContext` (`src/agent/site-instructions.ts`), `execRoute` and the `tabPageUrl` reads that reach a prompt or a result | A covered tab's URL and title, where the MODEL would read them: it reads as no page (`shownUrl`, sw-privacy.ts). That covers the turn's page context, `ml.current.env`, the URL a relative `fetch_url` resolves against (`tabUrlNow`, so neither the resolved URL in a result nor a free same-origin fetch of the covered page), the `ml` of a worker survey and of the worker's tools (`workerReadonlyMl`, `workerMl`, `buildWorkerTools`), and the arrival judge (`nav-arrival.ts`, whose text names the page). The "user focus" line (`sw-focus.ts`): with a covered tab in front, the browser's focus reads as unknown, so there is no line, as when the browser will not say, the person is on the run's own tab, or the setting is off; a covered tab cannot be told from no information. `execRoute` reads the URL to route an exec only, and a covered tab's exec is refused by gates 1, 2 and 4. A wake payload carries nothing of a tab's URL or title, and no tool, prompt or result hands a model a list of tabs (both read, below). The person's own tab picker (`listTabsForPicker`) keeps them. |
| 7 | `startUserRun` (`src/sw/sw-run-start.ts`), moving a run (`moveRun`, `bringHere`), `navigateFromNoTab` (`src/sw/no-tab-nav.ts`) | No run is placed on a covered tab. A run the person starts on one is refused with a visible "Privacy mode is on for this tab". In "all tabs" no run opens a tab. |
| 8 | `fetchUrlFor` (`src/sw/sw-fetch-url.ts`), `fetchSheetCsv` (`src/sw/sw-fetch.ts`), the Sheets title read in `background.ts` | "All tabs" only. A `rendered` or `credentials` fetch answers the fixed text as its error, and nothing is fetched; a plain fetch still runs. A Sheets read (`fetchSheetCsv`) fails with the fixed text. The Sheets title read (`FETCH_SHEET_TITLE`, extension pages only, for the approval card) makes no request and answers null, so the card names the sheet "Google Sheet", as it does when the title cannot be read. |
| 9 | The router (`HANDLE_MAP`, `src/page-relay.ts`; `pageRefusal`, sw-site-access.ts) | Every page-started type from a covered tab is refused by `sender.tab.id`. The page gets the refusal an unapproved origin gets, byte for byte, never the fixed text, which is written for a model and would tell the page the switch is on. A page-hosted loop reads its own DOM without the worker; the worker can only refuse to carry anything for it. Enumerated as the origin gate is, so `tests/redteam.test.js` covers a new type without an edit. This also covers `ML_SESSION_REMOTE`: the person's message for a page-hosted loop is not handed to a covered tab, where it would set the loop reading the page again. |

The two paths left unclassified were read (2026-12-03):

- python_exec's image media (`worker-media.ts`) ends at gates 1 to 3: geometry and page tables go through `delegateSend`,
  pixels through `workerShot` (gates 2 and 3, and its own check before `SHOT_RECTS`). `worker-page-read.ts` checks before
  it compares the tab's URL with the one a read expects, whose refusal ("the tab is not on that page any more") would
  otherwise say whether a covered tab is on a given URL.
- The isolated world's `serve` callbacks (`iso-channel.ts`: `pipe`, `cols`, `sh`, `fs`) reach the run's stored values,
  the host's process through `ml.sh`'s own gate, and the session's files; never a tab or the person's session. Each is
  bound to one call's tab, frame, document and nonce, and is gone when the call ends, so none can be invoked for a
  covered tab except by a world already running there ("In flight").

The person's message for a run a PAGE hosts (`ML_SESSION_TO_PAGE`) is gated with the router (gate 9) on both of its
paths: the DevTools composer (`ML_SESSION_REMOTE`, background.ts) and the session commands' `toPage` (sw-sessions.ts,
through `askPage`), which the chat page, the phone and the hub all reach. Only a person's surface can start either; no
model and no run can. A covered tab is sent nothing, and the person is told privacy mode is on for that tab; a CANCEL
still goes, since stopping the loop is the safe direction.

Paths that read or write a tab for the PERSON, never for a run, need no gate: the state inspector's read of a
page-held run (`DUMP_RUN_STATE`, extension pages only), a right-click's element (`ML_ELEMENT_CONTEXT`), and a cancel
sent to a page tool.

Wake payloads and tab lists, read (2026-12-03). A turn a finished task starts (`sw-tasks.ts`) is told "Turn started by
task <id> (<status> after <time>)" and the task's own result, and a prompt's origin (`PromptOrigin`) carries a surface,
scopes and UI names: none carries a tab's URL or title. What the woken turn reads of its page is `ml.current.env` and
the turn's page context, both behind gate 6. No tool, prompt or result hands a model a list of tabs: `chrome.tabs.query`
is called only for the person's picker (`listTabsForPicker`), the badge, presence, redirects, session housekeeping,
the screenshot of the tab in front (gate 3) and this switch's own restart match.

What a covered page can still infer: an origin that was approved and is now refused. It cannot tell the switch from
the person taking the approval away, and a page that is not covered sees nothing change.

## What it does not do

It covers a TAB, not a site, in "this tab": another tab on the same site is not covered, and a rendered or credentialed
fetch of that site's URL is decided by the fetch gate as today. Only "all tabs" closes the person's session.

It stops NEW reads. What a run already read stays readable: a `@tool:` pointer, the transcript, an export.

It does not stop a script already running in a user-scripts world on the tab when the switch covers it. Until that
script ends (it has no time bound of its own; a navigation or closing the tab ends it), it can still click, type,
submit and send requests from the covered page. The bound: it was approved before the switch, it is served nothing from
that moment (no `ml.sh`, no `ml.fs`, no pointer read), its stream is dropped, and its result is replaced by the fixed
text, so the run learns nothing of what it did. No cheap stop exists. `chrome.userScripts.execute` has no cancel, and
unregistering a script affects only later injections. Reloading or navigating the tab would end it, but it would also
throw away the page the person covered (a half-filled form, the very page they are protecting), so it is not done. A
script in the CDP world ends when gate 2 lets go of the debugger.

A run that is on a covered tab stays there (detaching it is the person's choice, [`TABLESS_RUN.md`](TABLESS_RUN.md));
each page call it makes is refused.

## In flight when it turns on

- A page call already sent: its answer is dropped and the model reads the fixed text. The check runs again when the
  answer arrives, in `delegateSend` and on the CDP path.
- The debugger is detached from covered tabs. An approval card held on a covered tab stays up, but approving it sends
  nothing to the page.
- An isolated exec already running on the tab: its RESULT IS DROPPED, and the model reads the fixed text. From the
  moment the switch covers the tab, the world is served nothing more (no pointer read, no `ml.sh`, no `ml.fs`) and its
  streamed output is dropped. The script is not stopped: a user-scripts world cannot be stopped from outside (the CDP
  world ends when gate 2 lets go of the debugger), but nothing it reads reaches the run.
- A detached call or a pending wake is not cancelled. Its next page call is refused like any other.

## The fixed text

The model reads, for every call refused by gates 1 to 8, whatever the gate:

> Privacy mode is on: the person has paused your access to this. Do not retry it or reach it another way. Continue
> without it, or finish and say what you could not do.

It names no tab, URL, title or gate, so it says nothing about which pages are open or which one is covered. "Do not
retry" is there because a refused page call otherwise reads as a failure worth retrying, or worth routing round
through another tool. No line is added to the system prompt: the text is a tool result, paid for only in a run that
meets it, and it explains itself ([`PROMPT_BUDGET.md`](PROMPT_BUDGET.md)).

The run log records each refusal (`subsystem: "privacy"`, `kind: "refused"`) with the tab id and the gate, never the
URL; the transcript shows the step as refused by privacy mode.

A refusal decided after the call left (the answer arrived once the tab was covered) is the fixed text ALONE, never
wrapped as "could not reach the page": that reads as a passing fault and invites the retry the text forbids.

What the PERSON reads is their own switch, named (`placementRefusal`, sw-privacy.ts): "Privacy mode is on for this
tab: no run can use it until it is turned off." or "Privacy mode is on for all tabs: no run can use a tab until it is
turned off." The sentence names the switch as it was at the refusal: one said after the person has turned it off
again still reads "is on" (`placementText`). Every surface that refuses on their behalf says it, with its own type (`PlacementRefused`,
privacy-placement.ts) so no catch turns it into a reachability failure:

- a message from the composer or the HUD to a run on a covered tab: not sent, and the sentence is noted in the run's
  step list as a refused turn (and answered as `refused` to the shell, so it is not handed to the page);
- a session command (the chat page, the phone, the hub): `forbidden`, with the sentence, never "not reachable";
- a finished task whose wake is refused: no turn, the model is told nothing, and the person's step list reads
  "task <id> <status>; it did not start a turn. <the sentence> Its result is read at your next message." The run log
  records `{ subsystem: "task", kind: "not-started", reason: "privacy" }`.

None of these reaches a page or names a URL.

## Surfaces

- **The popup:** a three-way control at the top (off / this tab / all tabs). "This tab" is the tab the popup opened
  over.
- **DevTools Settings:** the same control (every flag is there, AGENTS.md).
- **The toolbar badge**, while it is on: on every tab for "all tabs", on that tab for "this tab". Its state is never
  hidden.
- A keyboard command (`commands`) toggling "all tabs": proposed.
- Later, not in this build: the phone turning it ON from the chat page (the safe direction only).

## Rows (the red-team pass, each failing first)

- For each of gates 1 to 8: a woken run, with nobody present, that reaches a covered tab is refused, and its result
  carries no URL, title or tab id.
- "This tab": a run on another tab works; a navigation inside the covered tab stays covered; closing the tab clears
  it; a `tabs.onReplaced` swap (prerender, a discarded tab restored) keeps it covered under the new id.
- A page's answer that arrives after the switch is dropped, on the `delegateSend` path and on the CDP path.
- An isolated exec running when its tab is covered: its result is the fixed text; an `ml.sh` call, an `ml.fs` read and
  a pointer read it asks for from that moment are each refused; and its stream after that point reaches nothing.
- A bad value: a malformed `privacyMode` covers every tab and is never rewritten by the worker; a storage read that
  fails covers every tab.
- "All tabs": a rendered or a credentialed `fetch_url` and a Sheets read answer the fixed text; the Sheets title read
  makes no request and answers null; a plain fetch runs.
- The focus line with a covered tab in front: no line, the same as unknown focus.
- `ML_SESSION_TO_PAGE` to a covered tab, from the DevTools composer and from a session command: not sent, the person
  told; a cancel is sent.
- A woken turn on a covered tab, and the wake payload that starts it, carry no URL or title of it.
- A covered tab is not sent `SHOT_RECTS`, and a page read that expects a URL is refused before the URL is compared.
- A relative `fetch_url` from a run on a covered tab is not resolved against the covered page.
- Gate 9: every `HANDLE_MAP` type from a covered tab, enumerated; each answer is byte-equal to the unapproved-origin
  answer for that type.
- A page cannot read or change the switch: every page-started type, through the router's enumeration in
  `tests/redteam.test.js`.
- A cold worker: the first gated call after an eviction, with the switch on, is refused.
- The upgrade: a profile with no key reads as off, and nothing changes for it.
- A restart: a restored tab is covered under its new id; two restored tabs with the same URL are both covered; a
  pending entry is caught by a late restore; an entry still unmatched is gone after the next new browser session; an
  entry whose tab is still open after an extension reload stays on its id, and an uncovered tab on the same URL stays
  uncovered; a covered tab's hash follows its navigations; `chrome.storage.local` holds no covered URL in the clear.

## Build order (the coordinator, 2026-12-03)

1. This spec, docs only.
2. The state and gates 1 to 9, with NO control that sets the switch. The two unclassified paths are read and closed.
3. LAST: the popup and DevTools Settings control and the badge. A switch that covers five of nine paths is not
   shipped.

The red-team rows are written on the build branch by a red-team session the coordinator assigns when the first build
PR opens. Labels: `@security @ui @agent`. With step 2, since the gates exist from its merge: a line in
`docs/dev/site-access.md` ("Adding a tool, a member or a message") and a security invariant in AGENTS.md, so a path to
a tab added before step 3 does not land without a gate.
