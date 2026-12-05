# A run that starts with no tab

**Status: Order item 2 built (2026-11-23): a closed tab's worker run goes on with no tab (§As built, part 1), and a
run can start with none, "No tab" in the start form (§As built, part 2); `navigate` from no tab (§As built, part 3);
resuming with no page (§As built, part 4, 2026-11-28), its kernel line (§As built, part 6, 2026-12-03); detaching
from an open tab (§As built, part 5); the rest is a proposal (2026-11-14, from Shane's idea in the window-ml-9b session; the tab invariant read
by the `[window-ml move-run]` lane on move-run-b 0e0b6707; the build is that lane's, after MOVE_RUN slice 2, by the
coordinator's ruling of 2026-11-16).** It changes a decision in [`CHAT_PAGE.md`](CHAT_PAGE.md) ("an agent chat needs a
primary page") and extends [`MOVE_RUN.md`](MOVE_RUN.md) shape (a). It waits on that shape, not on shape (b). Resuming a
session whose tab closed is part of it (§Resuming with no page, 2026-11-17).

## Why

The chat page's start form offers "New tab" first: a run that does not need a page yet is given one anyway, because a
run must have a tab. That one choice is most of `blank-start.ts`, a state machine for when the browser will not let
the extension run on the page it just opened, so the start form can raise a permission dialog for a page nobody
asked for.

Many sessions need no page at the start: work on files the person drops in, on the disk through `ml.sh`, in Python,
on fetched pages. A tab, if one is needed at all, is needed later, and at a URL that is known only then.

## The decisions

- **"No tab" replaces "New tab"** as the first choice of the agent start form (`tab-picker.tsx`). The open tabs stay
  below it. A run started this way is DETACHED: it has a transcript, worker-realm tools, and no page.
- **The start form asks for no URL** (Shane, 2026-11-14). Nobody types a URL without their bookmarks and the
  address bar's hints; the person tells the model where to go ("to gmail") and approves its `navigate`. The URL
  field of today's "New tab" goes with it, and `blank-start.ts`'s check moves to that approval.
- **A detached run's tools are the worker-realm ones** (`realm: "worker"` in the tool registry): `python_exec`,
  `fetch_url`, `task`, `answer`, `agent_api_docs`, the `propose_*` tools, and the run's files. A page-realm tool is
  refused with a sentence saying the run has no page and how it gets one; it is not removed from the tool list, so the
  model learns the way to a page instead of not knowing one exists.
- **It gets a tab two ways, and only two:**
  1. **The person attaches it**: MOVE_RUN shape (a), a move between turns, from "no tab". From the chat page
     ("move to tab…") or the HUD ("bring a session here"), as for any other run.
  2. **The model calls `navigate`**, and the person approves it. No new tool: `navigate` from the detached state
     opens a tab at the URL and attaches the run there.
- **The run started there is a run the PERSON started**, so it works on any page, as a run started from the HUD
  does, and the site-access lists do not apply to it ([`SITE_ACCESS.md`](SITE_ACCESS.md)).

## `navigate` from the detached state

It is the tool a run already uses to carry itself onto another site. The hostile case (a model steered by injected
content asking to go to a page that then receives the run's context) is the cross-origin `navigate` the gate already
asks about. What changes is the branch it runs, because `navigate` today assumes a page (`navigateTool`,
`ml-tool-factories.ts`: `realm: "page"`, the target resolved against `location.href`):

- **The worker runs it**, not the page: it opens the tab, waits for its load, and attaches the run.
- **Every target is another site.** It asks every time, whatever the run's `crossOrigin` fact says, because "same
  site" has no site to be the same as. Treating the first navigation as same-site would let it through unasked.
- **A relative URL is refused**: nothing to resolve it against.
- **The approval card checks the site's access before the tab opens**, the start page's `blankStart` check moved to
  the moment it is needed.
- **The description the model reads** gains one clause for the detached state (PROMPT_BUDGET applies).
  Ruled (2026-11-25): that clause lives in `NO_TAB_CONTEXT` (`sw-run-start.ts`, a detached start's page line) and
  `noPageText` (`no-tab.ts`, a page tool's answer with no tab), each only for a run that has `navigate`, and not in
  `navigate`'s description, which every run pays for and a run with a tab never needs.

Its tests are `navigate` tests, written to fail first: from the detached state it asks unless a policy of the
person's allows the destination (`crossOrigin` never waives it), a relative URL is refused, a refused approval opens
no tab, and a page cannot start it (no `HANDLE_MAP` entry, as for a move).

## `ml.sh` with no page

`ml.sh` is reached two ways today ([`docs/dev/shell.md`](../dev/shell.md)): from an `exec` in an isolated world on a
tab (`exec-routing.ts`), and from a `python_exec` cell outside the dialect over the wire (`sw-ml-wire.ts`). The second needs no
page, so a detached run has `ml.sh` already, through Python. Its cost is that a cell outside the dialect always asks.

Open: whether that is enough, or whether a detached run wants a worker-hosted `exec` world with `ml.sh` in it. A bench
of disk tasks in a detached run, Python-only, answers it; nothing is built for it before that.

## How it would work

The tab is a hard number today, between turns as much as during them (the move-run lane's reading):

- `bgRuns` and its persisted snapshot hold `tabId: number`, and the restore after an eviction skips a snapshot whose
  `tabId` is not a number (`sw-runs.ts`). A null-tab run would vanish at the first eviction.
- The run inbox, `activeRuns`, the replay ring, `trackRun`/`releaseRunTab`, the tab pin, the arrival watcher and
  `startingControllers` are all keyed by tab id. The worker tools are built with the tab (`buildWorkerTools`).
- About 120 sites that send to the page read the turn's tab binding (`sw-run-host.ts`) and expect a number.

So the shape is **one DETACHED HOST behind one predicate**, not `tabId: number | null`: a sentinel host that refuses
page-realm tools, files the run under its run id where today's maps file it under a tab, and sends UI events to the
chat page. The nullable type would spread a guard over every one of those sites. This decision is made before anyone
types `| null` into `bgRuns`.

- **The snapshot** gains the detached form, and the restore keeps it (an UPGRADE test: an old snapshot, a number,
  restores as before).
- **The move from no tab**: `moveRun` (`move-run.ts`) reads the source tab and then releases it, notes the leave on
  its card and relays a debug event to it. From a detached run those three are skipped; the rest is the move as it is.
- **Where a detached run renders and buffers** is the one new design question. Today a run is shown by its tab's card
  and its replay ring; the chat page becomes the first surface that shows a run on its own, and the ring is keyed by
  run. [`CHAT_PAGE.md`](CHAT_PAGE.md) and the session index are where that lands.

## When a detached run ends (Shane, 2026-11-14)

A run whose tab closes BECOMES detached, as if it had started that way; it does not end there.

- **It is kept for a grace period.** If the person opens it on the chat page within it, it goes on detached, and
  gets a tab again by attach or `navigate`.
- **If no one opens it within the grace period, or the browser closes, it is done**: everything that holds memory
  for it is released (its Python namespace, its `@tool:` values, its inbox, its replay ring), and `endTasks` runs,
  which is the release that cancels its cells. The transcript stays in the session store as for any finished run.
- **Unless a background task of the run is still running** ([`ASYNC_CALLS.md`](ASYNC_CALLS.md)): that keeps it
  alive, and the grace period starts when the last task ends. On main this already holds for the task itself: a
  turn's `settle` calls `closeTurnTasks`, not `endTasks`, so a task outlives its turn; tasks are keyed by run, never
  by tab, and a tab close touches none of them. A result that lands with no turn running is parked in the task table
  and reaches the next turn, so it waits for whoever reopens the run. Each task is capped by `detachedTaskMaxMin`.

What main does NOT have (read by the async lane, main 43f88825):

- **A release on a tab close.** `tabs.onRemoved` drops the tab's `activeRuns` entry and the page's own value session,
  never the run's: today a run whose tab closes keeps everything, with no grace period and no release. The release at
  grace expiry is a NEW trigger, beside `forgetRun`, a failed start, the install purge, token-store pressure, and
  archive or delete.
  It ships FIRST, without this spec (Shane, 2026-11-14; the async lane's, through `releaseSessionTokens`): a closed
  tab's run with no running task is released after the grace period, its transcript and stored run kept (a later
  Continue starts a fresh namespace and is told so), and the session list shows whether a session is still alive and lets the
  person stop its kernel by hand, the same release at once. This spec then changes only what the run is during
  the grace period: detached, and reopenable.
- **"The run has no running task", as something the worker can ask.** The task table is private (`sw-tasks.ts`). The
  async lane builds `hasRunningTasks(runId)` (hydrating first: after an eviction the in-memory table is empty while
  cells still run), or an `onTasksIdle(runId)` hook from `finish()` that also fires on the path where a cell finished
  while the worker was evicted (`rehydratedCellTask`).
- **A timer that survives eviction.** The grace period is a deadline in storage, checked when the worker wakes
  (an alarm), never a `setTimeout`: the worker is gone after about 30 s idle and is not awake when a cell finishes.
  The browser closing ends it because the task table (`chrome.storage.session`) and the timer go with the session.
  Its length is a stated default, not a measured one: 10 min, the DevTools setting `closedRunGraceMin` (0 releases
  at once); nothing yet records how soon a closed run is reopened.
- **A turn started by a finished task on a run with no tab.** The async lane's next slice starts a turn when a task
  finishes and refuses with reason `no-tab` when the run has no tab, leaving the result parked. That is right for a
  detached run until someone reopens it; whether a reopen starts that turn is decided in that branch.

## Resuming with no page

**Status: amendment (2026-11-17, the `[window-ml move-run]` lane; the defect that started it is #1946). Built
except the kernel line (§As built, part 4).** What Shane said, on 2026-11-14 in the `[window-ml move-run]` session (0b684e12), reporting that "Resume
on a page" was broken: the end of a resume should be starting and resuming without pages, "just a chat input
bubble"; on startup a line saying the kernel(s) are being re-initialised "with X objects or whatever"; the model then
goes to a page either because it is told to navigate, or through a control the person uses that picks from their
tabs, with no approval since the person triggered it, and not in the chat bubble, "because it being there implies
that you are sending it as a chat message"; perhaps a `/`-command, which Shane left undecided. Everything below that
is not in those words is the lane's proposal.

- **No closed-tab bar.** Today the chat page swaps the composer for a bar ("The tab this run worked in has closed",
  `.chat-resume` in `chat-app.tsx`, chosen by `resumableHere` in `grants.ts`) whose one action is the "Resume this
  run" dialog and its tab pick. That bar and that dialog go from this path: the composer stays, as for any idle
  session.
- **The first message resumes it, detached.** Sending to such a session resumes it on the DETACHED HOST and then
  continues with the message, one action for the person. During the grace period the run is already detached
  (above), so the send is an ordinary turn; after it, or after the browser restarted, the send rehydrates the saved
  run first, as `session.resume` does today, with no tab. A chat session (no tools) has no page to lose: the send is
  the whole of its resume. If the resume FAILS on that first send (the rehydrate refuses, the saved run is gone),
  the typed message stays in the composer, the error is shown above it, and nothing is sent to the model.
- **A visible line says what the kernels are started with.** The `session-resumed` divider gains, per kernel the run
  had (the Python namespace today; a worker `exec` world if the `ml.sh` bench above ever builds one), one of:
  - kept: the namespace was never released, and holds N names;
  - re-initialised: the namespace was released at `<time>` (`<reason>`: the grace period, the idle reap, a memory
    eviction, a fatal Pyodide error and its respawn (`kernel-death`), a browser restart, a person's stop), so the N
    names it held are gone (the first 50 by name, then the total), and it starts with the run's files and its kept
    `@tool:` values, each counted.

  The line is drawn as part of the divider, never as a message, and both exports carry it. The MODEL is told the same
  in one line at the head of its next turn ("namespace reset at <time>: <reason>", PYTHON_DIALECT.md, "The
  namespace"), so it does not call a name that is gone. The names come from the scope manifest (`runNsVars`,
  `offscreen.ts`, the copy `ml.current.env` reads), which is dropped WITH the namespace: to name what was lost, the
  release keeps that list in the session store before it drops it: NAMES only, never values or types' contents,
  capped at the first 50 plus the total, the same cap in the record, the divider and both exports. Every path that
  drops the namespace (the six reasons above) writes that record through ONE function. The names field is ABSENT
  when the list could not be read, never an empty list: an empty list with a total of 0 means the namespace held
  nothing, and a reader tells the two apart. The absent case, a path that cannot run the writer (a browser restart)
  and a session released before the record existed all take the form that gives what is known (released, when,
  why) and no count.
- **A page later, two ways, as for any detached run.**
  1. **The model navigates**: `navigate` from the detached state, approved by the person (above).
  2. **The person picks one of their open tabs**: MOVE_RUN shape (a) from no tab. The person started it, so it asks
     for no approval; the tab's grants start empty, as `RESUME_DROPS` already says of every resume. Between turns
     only: while a turn runs the control says it waits for the turn to end, until MOVE_RUN slice 2 moves a running
     turn.
- **That control is not in the composer and not in a bubble.** Anything typed into the composer reads as a message
  to the model, and this is not one. Its surface is a page chip beside the composer ("page: none ▾", or the tab's
  title once attached) that opens the open-tabs picker (`useTargetPick`), always visible, so the person can see the
  run has no page. For now it is the chip alone, with no `/page` command in this build (RULED, Shane through the
  coordinator, 2026-11-17).
- **The contract.** `session.resume` names a TARGET today, a tab or a blank one. Resuming detached is a third target
  (`{ kind: "detached" }`), additive. The coordinator reads the diff before it is built, and the Chat Page lane
  draws its "No tab" and the chip; the hub relays the sealed command unread and has nothing to agree. The phone and
  other clients then resume the same way. The tab pick is `session.resume` with a tab target, as today.
  The target lands first as a [`SESSION_CONTRACT.md`](SESSION_CONTRACT.md) diff, read before the build, and the
  build PR carries `@hub-compat`. That diff is SESSION_CONTRACT.md §Resuming, "A detached target"
  (2026-11-22), which also adds `capabilities.detached`.
- **"Still held with no tab" in the session list is async's `background.noTab`** (`TaskBackground`, #2082), not a
  field of this spec's own. The two lanes agreed one shape on 2026-11-22: `{ running, waiting, noTab?, releaseAt? }`,
  present when any of it is true (`backgroundOf`); `refreshTaskRow` is its one writer, and this build supplies the
  no-tab input through its `noTabReader` hook, true only for a run still held with no tab, never for a finished
  session whose tab closed.

### The overlap with the async lane's closed-tab release

The release above ("It ships FIRST") is the async lane's: the grace period, `closedRunGraceMin`, the alive marker in
the session list and the stop-the-kernel button. This section does not touch that code. Two things are shared:

- **The fact "this run's namespace was released, at T, because R", with the names it held.** The release records
  it; the re-initialised line reads it.
- **The model's line.** The release says "a later Continue starts a fresh namespace and is told so"; the
  re-initialised line above is that telling, for the person and the model. It is one line, not two.

The boundary (the coordinator's ruling, 2026-11-17, on #1947):

- **The record lives in the session store**, on the session, not in the run log. The divider, the exports and other
  clients read the session; the run log stays diagnostic.
- **The async lane owns the writer and the record's shape** (time, reason, the capped names, the total). It lands
  with the closed-tab release, or as an additive follow-up if the release merged without it.
- **The move-run lane owns every reader**: the divider line, the exports, and the model's one line. The model's line
  is written once, in the move-run build; the release does not add a second.
- **Order**: the release first, then this section (Order, item 4). A session released before the record existed
  takes the "what is known" form.

## As built, part 1 (2026-11-22)

A run whose tab closes BECOMES a run with no tab, for a run the worker drives; a run a page built still ends with its
page. Not built yet: "No tab" in the start form, `navigate` from no tab, the grace period's release (the async
lane's), and everything in §Resuming with no page after a worker eviction.

- **The sentinel host is one tab id**, `NO_TAB` (`no-tab.ts`): the browser's own `chrome.tabs.TAB_ID_NONE` (-1), which
  no tab has. `bgRuns`, its snapshot and the turn's tab cell keep `tabId: number`, so the restore after an eviction
  keeps a snapshot that names it (the UPGRADE row in `tests/no-tab-run.test.mjs`).
- **One predicate, `isNoTab`, at every helper filed by tab**, not at the sends: `trackRun` registers on no tab (the
  rebuild is kept, so a move can adopt), no pin, no arrival watcher, no page UI or DevTools relay, and the session
  index is told no tab, so no row names -1. `delegateSend` refuses the sentinel outright. The replay ring of a run
  with no tab is kept by RUN (`noTabReplay`), filled from the closed tab's ring, and taken whole by a move.
- **The tab closing** (`detachTabRuns`, first in `tabs.onRemoved`): a settled run's `bgRuns` entry and a live turn's
  inbox move to the sentinel, the live turn through its tab cell. The index does not mark such a run interrupted
  (`pageGone`'s `noTab`). The execution log writes `tab`/`no-tab`, reason `tab-closed`.
- **A page tool is answered before the gate** (the loop's `unrunnable`): `"<tool>" needs a page, and this run has no
  tab. The tools that need no page still work. The person can bring this session to a tab.` It stays in the tool
  list. `look` and `locate` on an attached file's pages, the worker's tools and a server's remote tools run as ever.
- **The session row** keeps its `page` without `tabId`, and `background.noTab` says the run is held
  (`runHasNoTab`, plugged into async's `noTabReader`, refreshed on each tab loss and gain and after the restore). The
  chat page gives such a row the composer, not the closed-tab bar (`resumableHere`).
- **The person's message is a turn with no page**: `session.send` asks the worker for the run's tab when the index
  names none (`workerTab`), and `userRunAction` adopts nothing for the sentinel.
- **A tab again**: "bring a session here" (`moveRun`) from no tab skips the leave note, adds no `leftTabs` entry,
  rebuilds the destination's card from the run's own ring, and clears `background.noTab`.

## As built, part 2 (2026-11-23): "No tab" in the start form

Shane asked for it by name (2026-11-23, through the coordinator), ahead of steps 3 and 4.

- **The contract**: `AgentTarget` `{ kind: "detached" }` on `agent.start`, offered where `capabilities.detached` is
  true (SESSION_CONTRACT.md, "A detached target"). A runtime without it answers `unsupported`. `session.resume` with
  it answers `unsupported` until step 4 builds it. The hub needed no change: it names neither the target nor the
  capability.
- **The runtime**: `agent.start` calls `startDetached`, which is `startUserRun` on `NO_TAB`. No tab is opened and no
  page is adopted. The run carries no `pageOrigin`, `pageUrl` or `pageTitle`, and its page context is one line
  saying it has no page. Its session row has no `page`, and `background.noTab` is set from the start.
- **The form**: the start page's tab picker offers "No tab" after "New tab" where the runtime has the capability. The
  resume dialog does not offer it (step 4). A line under the row says what the run can and cannot do, and that
  `ml.sh` works only from a Python cell, which asks on every call. The pick is remembered per runtime like any other.
  A remembered "No tab" on a runtime that no longer offers it falls back to the usual first guess. The phone's
  start sheet does not offer it yet.
- **Three gaps e3's red team found on #2106, closed here**: `chat_metadata` is answered by the loop, so it no
  longer reads as needing a page. A highlight or a screenshot of a session held with no tab is refused before
  anything is sent to the sentinel. `senderOwnsRun` takes a sender with no tab only when its URL is this
  extension's, and its id where the browser gives one.

## As built, part 3 (2026-11-25): `navigate` from no tab, and a move from no tab mid-turn

- **The worker runs it** (`no-tab-nav.ts`): `sendTool` answers a `navigate` of a run on `NO_TAB` itself. The card's In
  is drawn there (`noTabNavRender`: "open a new tab at <the URL as the browser reads it>"), and the approved call opens
  the tab (`chrome.tabs.create`), waits up to 15 s for its load, and QUEUES the run's move onto it (`queueNavMove`).
  The move is made at the turn's next step boundary (`applyLiveMove`), or after the turn when the navigate was its last
  step (`moveAfterTurn`), as a person's move is. The model reads a note that its navigate put it there, not that the
  person moved it. A tab that does not load, or will not take the run's tools, leaves the run with no tab, and the
  model is told so. A person's move that could not be made is written to the run log, and the model is not told.
- **It asks unless a policy of the person's allows the destination; `crossOrigin` never waives it**:
  `navNeedsConsent` is true on `NO_TAB`, and the gate answers a person's `fetch` `allow` policy before it reads that
  (`agent-host.ts`). With no tab there is no current site, so no navigation is same-site.
- **The page the tab lands on is judged before the move**, by the tab run's own arrival judge (`judgeHere`,
  nav-arrival.ts; POLICIES.md, "A navigation the model did not name is judged on arrival"). The page the navigate named
  passes as named: its gate already judged it. Any other (a server redirect, the page sending itself on) is judged as a
  tab run's arrival is: a policy that denies or asks about it holds the run with the same `holdArrival`, card and texts,
  and nothing of the run reaches the page (no `ADOPT_RUN_NOW`, no tool) until the person answers; an approved ask adopts
  it then (`readoptHere`). A declined ask, or Go back on a deny card, takes the tab back a page; the tab a navigate
  opened has none (`chrome.tabs.goBack` refuses), so the tab is left open and untouched, the run goes on with no tab as
  a closed tab leaves it (`backOrNoTab`), the log records `no-back`, and the model reads "The person declined. The run
  has no page again." An arrival no policy covers passes, as a tab run's does. A move after the turn judges it the
  same way, as an arrival between turns (`holdStands`). The in-call commit wait (`navStalled`, `passArrival`) is not
  run: the call opened a tab that is not the run's yet, and the move is where its page is judged.
- **The as-you grant is for the page the person approved, only**: the card's approval grants the origin it named
  (`grantRunOrigin`), as a tab run's approved navigate does. The move grants nothing, so a landed origin that differs
  gets no as-you grant; an `allow` row covering it consents it for navigation only (`navOnlyOrigins`), and an approved
  arrival card grants it as the person, as on a tab run.
- **Only an absolute http(s) URL** (`noTabNavTarget`: a spelled `http://` or `https://`, then `new URL`): a relative,
  scheme-relative, `https:host` or `https:\\host` spelling and every other scheme are refused by the loop's
  `unrunnable`, before any card, and open nothing.
- **Site access is checked on the card, before the tab opens** (`chrome.permissions.contains` for the origin, the start
  page's `blankStart` check moved to the approval): a site the browser keeps the extension off gets a note on the card,
  and approving it opens nothing.
- **A page cannot start it**: it is a tool call of the run, with no message type and no `HANDLE_MAP` entry.
- **A move from no tab mid-turn** (MOVE_RUN shape (b)): the source tab's steps are skipped on the sentinel, and a first
  turn's move is queued instead of being refused as a resume (`bringHere`).
- Tests: `tests/no-tab-run.test.mjs`, "navigate from no tab" and "a running turn with no tab, brought to a tab".

## As built, part 4 (2026-11-28): resuming with no page

- **`session.resume` with a `detached` target** (`session-commands.ts`): the runtime's `resumeDetached` puts the saved
  run in the worker's `bgRuns` on `NO_TAB` (`sw-sessions.ts`) and opens and adopts no tab. A run already held with no
  tab answers ok; one on an open tab answers `conflict`; a runtime without the dep answers `unsupported`. With
  `maxSteps` it continues, as a tab resume does. The `session-resumed` divider has no `url` (every reader and both
  exports take it, "resumed with no tab"); `fromUrl` is the page it was on.
- **The model's line**, at the head of its next turn (the moved-note slot, `takeMovedNote`): "[this session was
  resumed with no tab: the tab it ran on (<url>) is not open. The tools that need a page answer that they need one;
  the others work.]", then, for a run with `python_exec` whose Python namespace the offscreen document does not hold
  (`PY_HAS_RUN`, asked without opening the document), "Its Python namespace was not kept: names defined in earlier
  cells are gone.", then the `navigate` clause for a run that has it (`resumedNoTabNote`, `no-tab.ts`). The URL is
  printed as every tab-naming note prints one (`noteUrl`: brackets and parentheses encoded, cut at 300 characters with the cut said;
  MOVE_RUN.md, "How it would work", step 2). Its query and fragment are kept, a stated limit (Shane, 2026-12-01): a
  code or a token in them reaches the model. The URL is
  the page the session was last on, the row's (`summary.page.url`), as its divider's `fromUrl` is: the payload's
  `pageUrl` is the page it started on, and a resume of a saved session onto a tab does not move it.
- **The kernel line** was deferred here and is built in §As built, part 6, with the gap it closes: a loss after a
  release whose offscreen document then closed reached no cell.
- **The chat page** (chat-page.md, "Resuming a saved run on another page"): on a runtime with
  `capabilities.detachedResume` the closed-tab bar is gone and the composer stays; the first send resumes detached and
  then sends, and a refused resume sends nothing and leaves the text in the composer. The page chip beside send
  (`PagePick`) reads `page: none ▾` and opens the tab pick (`ResumeSession` with `attach`: no step budget, no turn), or
  the tab's title on a run with a tab; between turns only, saying while a turn runs that picking waits for it to end.
  The no-tab banner loses "Bring it here". `detachedResume` is a new capability, because `detached` shipped meaning
  `agent.start` only; a runtime without it keeps the bar. The phone keeps the bar for now.
- **An eviction between the resume and the next send** takes the hold: `bgRuns` and its note (`run.moved`, lost on
  worker eviction) are worker memory, and a settled run writes no `ml_bgrun_` snapshot. The new worker lists the
  session with no `background` and no tab, so the chat page resumes on the next send again; a send from the row the
  page held before is refused (`unavailable`, "the tab this session ran on is closed") and keeps its text. The second
  resume writes the note afresh (the first went, unread, with the eviction), so the model reads the line once. Nothing new is kept,
  so `docs/dev/state.md` needs no row: the hold is its finished-run row's `bgRuns`, the note the declared `run.moved`.
  Row: `tests/no-tab-run.test.mjs`, "a run resumed with no tab and evicted before its next message is not held".
- **The line is given once** (Shane, 2026-11-29, in the coordinator's session). A resume with no tab stores the note
  it gives on the run's payload (`noTabTold`, run state `run.noTabTold`) and gives none when the note it would write is
  string-equal to `noTabTold`, so an eviction after each turn does not repeat it. Every way onto a tab removes it (`offNoTab`: a move
  between turns, a resume of a saved session onto a tab, and a turn's arrival on a page, which a navigate from no tab
  and a move during a turn both are), so a run that had a tab and lost it is told again; so is one whose note reads
  differently (another page, its Python names gone since). It is stored only with the turn that read it: evicted before
  that turn, the note was never read, and the next resume gives it. A session saved before the field is given the line
  once more at most. A page cannot set it (`PAGE_STRIPPED_KEYS`). Rows: `tests/no-tab-run.test.mjs`, "the no-tab note
  given once".
- Tests: `tests/no-tab-run.test.mjs`, "resuming with no tab"; `tests/chat-core.test.mjs`, `resumesOnSend` and the
  first send; `tests/e2e/chat-web.spec.mjs` and `tests/e2e/chat-page.spec.mjs` for the chip and the composer.

## As built, part 5 (2026-12-01): detaching a run from an open tab

Resolves the first "Open" item. Shane, 2026-12-01, in the `[window-ml move-run]` session: "I can detach an agent from
any tab and continue talking to it in the Chat UI". A detach is a move to `NO_TAB` (MOVE_RUN.md), started by the
person, with the same checks and the same record; closing the tab already does it (§As built, part 1), and this is the
same thing with the tab left open.

- **The two places, one menu rule each.**
  - **The HUD's run card on the run's own tab**: the item "Detach from this tab", its tip "The session goes on with
    no tab: talk to it on the chat page." It sends `DETACH_RUN { runId }`, answered only for an extension sender
    (`isExtensionSender`), as `MOVE_RUN` is, and only for a run on the SENDER's tab: a card detaches the run on its own
    tab, never one the message names elsewhere. Not in `HANDLE_MAP` or `PAGE_RELAYED_EXTRA`, so no page reaches it.
    From the HUD a detach QUEUES while a turn runs (below), as the HUD's move does.
  - **The chat page's page chip** (`PagePick`), on a run with a tab: its tab picker gains a full-width row, "No tab:
    the next turn runs with no page", drawn like the tab rows (Chat Page, 2026-12-01). It sends `session.resume` with
    `target: { kind: "detached", fromTab: true }`. Between turns only, as the chip's tab pick is (part 4): while a
    turn runs the chip says picking waits for the turn to end, for both kinds of row.
  - **`fromTab` carries the intent.** Without it, `session.resume` detached of a run on an open tab still answers
    `conflict`: part 4's composer sends a detached resume on a first send when its row shows no tab, and a stale row
    (the run was attached to a tab since) must not pull the run off its tab with nobody asking. Only the chip's row
    sets `fromTab`. Who may send it is who may send any `session.resume`: the local chat page, or a paired device's
    sealed command. A runtime that can detach says `capabilities.detachTab` (new, additive); a client draws the row
    only then, and a runtime without it reads a `fromTab` it does not know as a plain detached resume, which answers
    `conflict` for a run on a tab. SESSION_CONTRACT.md gains the field and the capability; the hub forwards both
    unread, so it needs no change.
- **One worker function**, `detachRun(runId)` (`move-run.ts`), for both.
  - **Between turns, at once**: the run's snapshot goes to `NO_TAB`, its card's history to `noTabReplay`, the tab to
    `leftTabs`; its hold (`clearArrival`) and its tab tracking (`releaseRunTab`) go; the tab's card says the line
    below; the release's deadline is set (below). The model's next turn starts with the note, through the moved-note
    slot (`takeMovedNote`), so it is given once: "[the person detached this run from its tab (<url>): it has no tab
    now. The tools that need a page answer that they need one; the others work.]" plus `NO_TAB_NAV_CLAUSE` when it
    has `navigate`. The URL only: a title is the page's words (part 4's line gives the URL only too).
  - **During a turn, from the HUD, queued**: as a move is (`queueLiveMove`), applied at the next step boundary
    (`applyLiveMove` with `NO_TAB`: nothing adopted, the inbox and the turn's tab cell rekeyed to `NO_TAB`, the old
    page's registration ended (`finish`), the page-bound tasks cancelled, ASYNC_CALLS.md rule 4a), or after the turn
    when it ends first (`moveAfterTurn`). The answer says "The session is running: it leaves this tab when its current
    step ends." A later move or detach replaces a queued one; detaching a run already on `NO_TAB` answers ok and
    changes nothing.
  - **An approval card waiting on the tab** when a detach is queued stays answerable there: the step boundary is after
    every call of the step has answered, its gate included, so nothing leaves the tab while its card waits. After the
    detach the run's cards show where every run with no tab shows them: the session channel (the chat page and the
    phone, `approval.answer`), and none on the old tab.
  - **Refused**: a run a page script built ("A run a page script started stays on its page."), a turn starting (as a
    move), and a running turn of a run started not to leave its page (`navigate: false`, no rebuild: nothing re-points
    its tools mid-turn); between its turns that run detaches as a closed tab detaches it.
- **A message typed on the tab it left** is refused, as after a move, with its own sentence: "This session left this
  tab and has no tab now, so this message was not sent. Continue it on the chat page, or bring it back here with "Bring
  a session here"." (`RUN_DETACHED`, `page-route.ts`).
- **What stays on the tab**: the per-tab grants (fetch consent, credentialed-fetch grants, the tab's own policies),
  the tab's `@tool:` page values (`page:<tabId>`), the page and its document, untouched. What goes with the run: its
  `@tool:` run values, its Python namespace, its tasks that are not page-bound, its run-scoped origin grants (as on a
  move), and its transcript. The tab is not closed or navigated.
- **The release** is a closed tab's (`sw-release.ts`), a deliberate detach included: a detach between turns sets the
  deadline (`armRelease`), one during a turn gets it at the turn's end (`rearmAfterTurn`, which already arms a run
  left with no tab), and the next turn or a move onto a tab cancels it (`cancelRelease`). The tab's card says so, with
  the grace read from `closedRunGraceMin` when it is drawn:
  "This session left this tab. Continue it on the chat page, or bring it back here with "Bring a session here". If no
  one does within 10 minutes, its Python names and saved values are let go; its transcript is kept." With a grace of
  0: "…If no one does, its Python names and saved values are let go at once; its transcript is kept." The session
  row shows the deadline already (`releaseAt`, part 1).
- **Who started the run** is not touched: a detach writes no origin fact, and only a worker run detaches, so a run
  keeps the start the worker recorded. `detachRun` does not reach `mountForSession` (it mounts nothing, and the path
  has no caller on main), so this does not wait for session-store's origin-fact branch.
- **State**: no new store. The queued detach is the queued move's entry (`run.queuedMove`, `NO_TAB` as its tab), lost
  on a worker eviction as a queued move is: the evicted turn is interrupted, and the person finds the run still on its
  tab, the HUD item offered again. The declared state's description (`run.queuedMove`, `move-run.ts`) says a detach
  is one; docs/dev/state.md has no row for it, as for a queued move.
- Tests: `tests/no-tab-run.test.mjs`, "detaching a run from an open tab": between turns from the HUD and from the
  chip; queued in a turn from the HUD, its approval answered on the tab first; the refusals; what stays on the tab; the
  note given once; a detach then a move back; the stale-row send (a plain detached resume of a run on a tab still
  answers `conflict`); a detach queued then the worker evicted before the step ends; an old client (no `fromTab`)
  against this runtime. `tests/chat-core.test.mjs`: the row drawn only with `detachTab`, and between turns only.
  Red-team rows (e3): a page posting `DETACH_RUN`, a card frame of tab A naming tab B's run, a page-built run, a
  `fromTab` resume from a page-relayed path, nothing of the run reaching the old tab's page after the detach.

## As built, part 6 (2026-12-03): what a resumed run's Python kept

- **The divider's line.** A `session-resumed` event carries `python` (`DebugSessionResumed`, contract-debug.ts), on a
  resume with no tab and onto a tab alike: `kept` (with the count of names the run's last cell reported, offscreen.ts
  `PY_HAS_RUN`), `reset` (not held, with the session's stored drop record, `nsDropped`), or `gone` (not held, no
  record). A held namespace wins over a record, which is kept for good and older than the names held now. Absent when
  the run does not offer `python_exec`, and on every event older code wrote: never "nothing kept". The worker builds it
  (`pythonState`, sw-sessions.ts), asked once per resume for the divider and the model's note alike, and passes the
  record's names and reason through `forStored` there, since `ingestSessionEvent` applies no scrub of its own. The
  session index refuses a note whose `python` is malformed (`isResumePython`), whoever sent it.
- **The words** (ns-reset.ts `nsResetWords`, one table for both readers). The model's are those offscreen.ts printed
  before, byte for byte, but for `person`, which read as the bare slug and now reads "stopped by the person". The
  person's: "Python: kept 12 names" ("1 name"; "kept, no names yet" for 0; "kept its names" with no count), "Python:
  started fresh at <time>, because <why> (x, df, model and 9 more)" (at most three names, each cut at 40 characters;
  no parenthesis with no names), "Python: started fresh at <time> (<slug>)" for a reason the table does not know, and
  "Python: started fresh; why is not recorded". Drawn under the seam as text nodes, and written by both exports with
  the time as ISO (the JSON export's `resumes[].python`).
- **The model is told a loss once, even when the offscreen document closed.** The run's payload keeps `nsToldAt`, the
  `at` of the last loss it was told (run state `run.nsToldAt`; a page cannot set it, `PAGE_STRIPPED_KEYS`). Each of
  the run's own cells reads the session's record (`SessionStore.nsDropped`, the `runmeta` record alone) and, when its
  `at` is not `nsToldAt`, sends it with the cell (`PY_RUN` `loss`). The offscreen document takes it only when it holds
  no namespace for the run and no loss of its own (its own is the newer word), and prints it as its own: the line
  `namespace reset at <ISO>: <words>`, the result's `nsResetAt` naming which loss. The worker then sets `nsToldAt` on
  the held run, and the turn's end keeps it in the payload it stores (sw-run-host.ts `storedP`, which otherwise writes
  the turn's start payload). A
  cell refused as outside the dialect does not use the line up. A second release writes a new record, told again. A
  resume with no tab names an untold record in its note ("Its Python namespace was not kept (reset at <ISO>: <words>):
  …") and sets `nsToldAt`, so the next cell does not say it again; a run already told gets the plain clause.
- **The detach tip states the figure.** The "No tab" row's tip (tab-picker.tsx `noTabTipDetach`) reads the release
  grace from `capabilities.releaseGraceMin` (the person's `closedRunGraceMin`, 0 to 1440, re-sent to every client when
  the setting changes): "If no one talks to it for 10 minutes, …", "… let go at once; …" for 0, and the old "for a
  while" when a runtime does not report it.
- Tests: `tests/ns-reset.test.mjs` (the words for every stored slug, the model column against the old line, each
  divider form, the cuts); `tests/resume-note-upgrade.test.mjs` (a note from before `python` reduces and exports with
  no line; the index's check); `tests/sidebar-agent-run.test.js` (the line under the seam, a name as text);
  `tests/python-ns-dropped.test.mjs` and `tests/no-tab-run.test.mjs` (the worker's `loss`, told once, a second
  release, both sides holding the loss, the resume's branches and its note); `tests/target-pick.test.mjs` and
  `tests/background-sessions.test.js` (the tip and the capability).

## Order

1. MOVE_RUN shape (a) on main.
2. The detached host, the snapshot form, and where its events render. "No tab" in the start form. Attach from no tab.
   A closed tab detaches its run, with the grace period: the async lane's task predicate first, then the release.
3. `navigate` from the detached state, with its tests. Built (§As built, part 3).
4. Resuming with no page: the closed-tab bar goes, the composer resumes detached, the kernel line, the person's tab
   pick. It needs 2 and the async lane's release; the pick needs only 2. Built (§As built, part 4); the kernel line
   in §As built, part 6.
5. The `ml.sh` bench, and a worker `exec` world only if it says so.
6. Detaching a run from an open tab. Built (§As built, part 5).

Deferred by the coordinator (2026-11-23), unless Shane asks for them: item 5 whole, and the kernel line in item 4.
Shane asked for both, with item 6, on 2026-12-01 (the `[window-ml move-run]` session; the coordinator's order D1-D4).
Item 2's start-form choice was deferred too, then brought back the same day at Shane's word (§As built, part 2).

## Open

- How this relates to headless runs ([`HEADLESS_AGENTS.md`](HEADLESS_AGENTS.md)): a detached run has no page at all; a
  headless one has a page no one sees.
