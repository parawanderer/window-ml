# Moving a run to another tab

**Status: shape (a) built in the worker (`move-run.ts`), with its two callers; shape (b) in two slices, both built: the turn's tab cell, then moving a running turn (2026-11-22).** Written 2026-11-12 by the async lane, assigned by the coordinator as the lane
closest to it. Shane confirmed the decisions below in the coordinator's session on 2026-11-12 (a move, not a fork; the
same runtime only; started only by the person). The build is the `[window-ml move-run]` lane's, started after this note
and the page-health change land; the chat page's "move to tab…" entry is the Chat Page lane's afterwards. Revised the
same day on the move-run lane's findings against main b7153df8 (the two shapes of a move, per-run re-keying, the grants
that stay behind, a page-built run, the point tokens, the origin consent), and again on its second read (the arrival
watcher, the start-origin rule, what `settle` already released, the sender check).

## Why

Two cases, both Shane's:

1. **From the HUD or the sidebar.** A person is talking to a run about one page, opens another tab themselves and finds
   a document, a paper or a page they want the model to see.
2. **From the chat page.** The model is on some page; the person opens a new page in another tab and wants the run to
   be on that one instead.

Today the only way is to tell the model "go to this page yourself". That is a round trip the person did not need, the
model has to be given the URL, and a page the person reached by scrolling, searching or filling a form is not the page
that URL opens. The person has already done the navigating: the run should follow them there.

## The decisions

- **A move, not a fork.** The use case is the same as asking the model to open the site, minus the round trip; the run
  keeps its id and its transcript, and leaves the old tab. A fork onto the new page (the original staying where it
  was) was considered and rejected for this: it answers a different question.
- **The same runtime only, at first.** A move re-homes a run between tabs of the browser that hosts it. Moving a run to
  a tab of another runtime (another browser, through the hub) is out of scope until this one exists.
- **Started only by the person**, from one of two surfaces they own:
  - **The HUD on the destination page** (the off-mode card and its composer, `hud-card.tsx`): "bring a session here",
    listing this browser's paused and finished sessions (shape (a) below): all of them, this tab's site's first
    (Shane, 2026-11-12).
  - **The chat page**: a session's "move to tab…", picking from the runtime's open tabs (`tab-tree.ts`).

  Never by the model (no tool moves a run), and never by a page.

## Two shapes of a move, and which ships first

`hostRun` (`sw-run-host.ts`) binds the run's `tabId` ONCE PER TURN: every page send (`toPage`, `delegateSend`), the
run's inbox (`runInboxes.set`), and the turn's `settle` (`untrackRun`, `releaseDebugger`, `watchBetweenTurns`) close
over it, about a hundred uses. Re-keying a map does not redirect a turn that is running. And `settle`, at the end of
EVERY turn, deletes the run's inbox, lets go of its tasks (`closeTurnTasks`: a detached task runs on, and its result waits
for the next turn, `ASYNC_CALLS.md` rule 4b) and ends the turn's Python state (`endPythonTurn`; the run's own namespace
stays, it lives per run). So:

- **(a) A move BETWEEN TURNS. Ships first.** The run is paused or finished; its in-memory `bgRuns` entry's tab is re-homed, and
  its next turn is hosted on the new tab from the start. It is cheap, and it covers both headline cases. It covers the
  crash case once the turn has ended: on a crashed tab a page tool fails at once (`PageUnreachable`, "crashed") and the
  run goes on, so the turn ends when the model stops calling page tools or the person stops the run, and the person
  then brings the session to a live tab.
- **(b) A move BETWEEN STEPS of a running turn.** Needs `hostRun`'s tab to become a mutable cell that every send reads
  at the moment it sends, and the inbox re-keyed. Two slices, in this order:
  1. **The tab cell, built.** `hostTurn` registers a setter for the turn (`turnTabCells`, `sw-runs.ts`) that re-points
     the turn's `tabId` binding, which every send in the turn reads as it sends, and moves what held the old tab by
     value: the arrival judge (`watchArrivals`), the CDP attach (`releaseDebugger` on the old tab), python_exec's media
     (`pyMediaFor` reads the tab at each call). A run the WORKER built registered its worker tools once, at its start,
     and a turn finds them there: `retabWorkerRun` (`worker-tools.ts`) points them at the turn's tab at each turn's start
     (a move between turns) and from the cell. `rekeyRunInbox` is the cell's one caller: it moves the inbox and calls the
     cell. Its first flow is a replaced tab (`retabRuns`, below).
  2. **Moving a running turn, built.** `moveRun` on a run with a live turn moves nothing at once: a call of the
     current step may be out on the old page, or waiting at a gate there. It checks the destination, QUEUES the move
     (a later ask replaces it; asking for the tab the run is on cancels it) and answers so ("it moves to this tab when
     its current step ends", `MOVE_QUEUED`). The turn takes it at its next step BOUNDARY, at the start of its next model
     request (`applyLiveMove`, called from `hostTurn`'s `callModel`): every call of the previous step has answered and
     the next has not been asked for. There, for the one run: the destination page is adopted (`adoptOnTab`); then
     the tracking entry and pin, the replay ring, `rekeyRunInbox` (the inbox and the tab cell), the old page's hold
     dropped (`clearArrival`), the start origin and the turn's own page fields and consent (step 4 below, for the
     turn), the tabs it left (`leftTabs`; in a first turn, `firstTurnLeftTabs` until its end), the old page told to end
     the run's registration and its card told it moved (step 5), the page-bound tasks cancelled (rule 4a), and a
     `tab`/`moved` record with `live: true`. The model is told in a SYSTEM message before that request, the between-turns
     note with the new page's context as an arrival gives it. A destination that is no longer an ordinary page, or whose
     page does not take the run's tools, DROPS the move (`tab`/`move-dropped`, with the reason) and the turn goes on
     where it was. A turn that ends before its next boundary (its last step, a stop) makes the move after `settle`,
     as a move between turns (`moveAfterTurn`). Refused while a turn is STARTING, for a run a page script built (its
     page waits on the turn's result) and for a run started not to leave its page (`navigate: false`: nothing
     rebuilds its tools elsewhere). `session.resume` of a run whose turn is running is refused as a `conflict` before
     it adopts anything: a running run is moved, not resumed.

## What a move carries

For shape (a), the turn has already settled, so most of what a turn holds is gone before any move, and the move takes
nothing away from it:

| Carried to the new tab | Already ended by the turn's `settle`, move or not | Stays behind with the old tab |
| --- | --- | --- |
| the transcript and the run's messages (its snapshot) | the run's inbox (`runInboxes`) | whatever the model made in the old page's world: `exec` variables, DOM edits, form input it filled |
| the `@tool:` pointers and values of a worker-held run (`tokensByRun`, memory, as a follow-up keeps them) | the turn's hold on its tasks (`closeTurnTasks`) | the per-TAB grants: `fetchConsent` and `credFetchGrants` are consent for the old tab's page and do NOT follow the run (`@security`) |
| `ml.current` | the turn's Python state (`endPythonTurn`) | a CDP attach (already released at `settle`, `releaseDebugger`) |
| its detached tasks, filed by run and still running (`ASYNC_CALLS.md`, rule 4b; none is page-bound yet, rule 4a) | its tracking entry and the tab's pin (`untrackRun`; the tab is unpinned and `tab`/`released` logged when it was the tab's last run) | |
| the run's Python namespace (it lives per run) | | point and box tokens: see below |

For shape (b) the middle column is live, so a move between steps also carries the inbox and the tracking entry, and
cancels the page-bound tasks (`ASYNC_CALLS.md`, rule 4a; none exists yet, so the cancel is the scaffolding's).

**Point and box tokens.** A page-world `@pt`/`@box` token lives in that page's `pointRegistry` (`util.ts`); on another
tab it does not exist and fails as "Unknown point token … may be stale" (`builtin-tools.ts`). A worker-held shot is
stamped with its `documentId` (`worker-tools.ts`, `imageDocument`; `python-tool.ts`'s `mintVia` pins it). Either way a
token from the old page fails on the new one and never resolves against it.

**A page-built run.** Its `@tool:` values sit under `pageValueSession(tabId)` (`"page:<tabId>"`, `sw-runs.ts`), keyed by
the tab. A move first hands such a run to the worker (`makeWorkerRun`, as `nav-handover.ts` does at a navigation onto a
site that may not use window.ml), then moves it as a worker-held run. Its custom function tools do not survive, as on a
cross-page navigation: only the BUILTIN toolset is rebuilt (`_rebuildToolset`).

## How it would work (shape (a))

The re-keying is PER RUN, between two LIVE tabs. `chrome.tabs.onReplaced` is not a template for it: it is per TAB
(`retabRuns` in `sw-runs.ts` moves every run under the tab, with the replay ring, `readoptPageInfo` and `tabPageUrl`;
`background.ts` moves `fetchConsent`, `credFetchGrants` and `debugBuffer`; `moveTabKey` in `tab-replaced.ts` OVERWRITES
the destination's entry), and it also calls `sessionServer.pageGone` and `navBarrier.forget`, which are wrong for an old
tab that stays open. A move needs its own per-run function, `moveRun` (`move-run.ts`). It has two callers, and both run the same checks and
write the same record: the HUD's `MOVE_RUN`, and `session.resume` (`session-commands.ts` → `adoptSession` in
`sw-sessions.ts`) when this worker holds the run on ANOTHER tab, which before this hosted it on the new tab with none of
the bookkeeping below. A resume of a held run on the tab it is already on stays a resume, not a move:

1. **Re-home one run.** Between turns a move changes exactly these, and nothing else filed under the old tab moves or
   is overwritten under the new one:
   - the `tabId` of its in-memory `bgRuns` entry (`sw-runs.ts`): `settle`'s `deleteRun` already dropped the durable
     copy (`ml_bgrun_<runId>`), so between turns that entry is the only one, and rewriting what `persistRun` wrote
     changes nothing;
   - the run's replay ring (`runReplayBuffer`), which is kept between turns only while the tab still holds a
     background run (`tabHasBgRun`);
   - the between-turn ARRIVAL WATCHER: `settle` arms `watchBetweenTurns(tabId, runId)` (`nav-arrival.ts`) on the old
     tab, whose commits would otherwise go on holding or clearing the run, and the next turn's start judges
     `holdStands(tabId, runId)` against that tab's URL. The move re-arms the watcher on the new tab and DROPS any hold
     the old tab's page set;
   - a page-built run's `@tool:` values, through `makeWorkerRun` (above).

   There is no tracking entry to move: `untrackRun` removed the run at `settle`. The per-tab grants stay where they are.
2. **The model is told** in the next turn's messages, since a settled run has no inbox: a SYSTEM message, once, before
   the turn's first step, as the archive's notice is (`takeArchiveNotice`), so it never reads as the person's words:
   `[the person moved this run from the tab at <old url> to the tab at <url>; the previous page's state is not
   carried]`. Without it the model acts on a page it thinks it is still on. Each tab is named by its URL only, never its
   title: a title is the page's own words, and inside a note in the worker's words a page could write text the model
   reads as ours, or close the bracket and open its own (a defect until 2026-12-01). The URL is the browser's, its `[`,
   `]`, `(` and `)` percent-encoded so it ends neither the note nor a `(…)` the note puts it in, cut to 300 characters
   with the cut said ("…(N more characters)", never inside an escape; `noteUrl`, `no-tab.ts`), since a query string is
   the page's words too. "Never its title" is about the note: after a move the destination's title still reaches the
   model in the turn's page context, as `Title: …` cut to 80 characters (`workerPageContext`, `site-instructions.ts`),
   on its own line labelled as the page's, as on any turn on a tab. A stated limit, not a repair (Shane, 2026-12-01): a note's URL is the
   browser's, whole up to the cap, so a code in a query or a token in a fragment reaches the model
   (`tests/redteam-signin-chain.test.mjs`, the two STATED LIMIT rows). The same holds for every note that names a tab: a navigate's from no
   tab and the no-tab resume line (TABLESS_RUN.md). The person's surfaces carry no title either: the leave note on the old tab
   names no site, and the resume divider carries URLs only and is never sent to the model.
3. **The destination need not be approved for `window.ml`.** A run the person starts works on any page; the
   worker-hosted path the hand-over already uses (`nav-handover.ts`) covers a site that may not use it, with the
   isolated-world routing `exec` already has (`exec-routing.ts`).
4. **The person choosing the tab is the consent the cross-domain gate asks for** (docs/dev/agent-tools.md, "Variant B").
   `consentedOrigins` is turn-local, seeded from `runOrigins(runId)` and the run's stored `pageOrigin`; the move
   calls `grantRunOrigin(runId, <destination origin>)` (`worker-tools.ts`), which outlives the turn, and REWRITES the
   stored `pageOrigin`, with the stored `pageUrl` and `pageTitle` (`run-assembly.ts`), to the destination. That also
   moves the START-ORIGIN read rule (`startLeftWhy`/`startOriginRead`, `sw-run-host.ts`): after the move the
   destination is the origin whose uncredentialed reads ask once the tab leaves it, and the old origin stops counting
   as the start. An origin the run was granted by an earlier consent stays granted, as it does today. A run that did not opt in with `crossOrigin` is
   moved anyway: the gate exists to stop a PAGE sending the run elsewhere, not the person. (`@security`)
5. **The old tab is left as it is.** Its page is not reloaded or closed. The move does not re-pin it and sends no
   `pageGone` for it; its pin was already released at `settle` if this was its last run. The next turn's `trackRun`
   pins the new tab. Its card and panel still show the session, so they are told once that it moved (an `agent-note`
   naming no site, sent to that tab's surfaces only, never its replay ring, which its page can read back), and a
   follow-up typed there is refused with that sentence (`RunMoved`, `page-route.ts`) instead of "the page that started
   this conversation is no longer open", said on that tab and never into the run's own history. The bgRuns entry keeps
   the tabs it left (`leftTabs`); a run brought back to one is that tab's again. Every rewrite of the entry keeps
   them (`keptOnRebuild`: the turn's snapshot, the durable checkpoint, a resume onto the run's own tab). A saved
   session's history does not carry them: once the worker no longer holds the run, a message from a tab it left is
   refused as before ("no longer open").
6. **The run log records the move** (a `tab` record naming both tab ids and the run), so the person sees where the run
   went and when.

## `onReplaced` during a live turn (the tab cell's first flow)

A `chrome.tabs.onReplaced` while a turn runs left the turn sending to the removed tab id, since `hostRun` closed over
it, so its next page call was refused rather than sent to the restored tab. `retabRuns` now moves each live turn on
the tab through `rekeyRunInbox`: the inbox, so the person's answer to a gate (SET_APPROVAL) and their steer
(INJECT_MESSAGE) from the restored tab reach the run (`background.ts` checks both against it), and the turn's tab cell,
so its next page call, its events and its settle go to the restored tab. `tests/move-run.test.mjs` pins all of it.

## Security

- **A page can never start a move.** Not a page that wants a run's context pulled onto itself, and not one that wants a
  run pushed off it. The move is a message only the person's own surfaces (the HUD, the chat page) send, decided in the
  worker from the sender, never from anything a page says. The HUD runs `sidebar-app` in an EXTENSION iframe
  (`services-ext.ts`), so the worker proves the sender by `isExtensionSender` (an extension-origin `sender.url`,
  `sw-site-access.ts`), as `SET_START_APPROVAL` does;
  and the move's message type is never listed in `HANDLE_MAP` (`page-relay.ts`), so no page's message is relayed to it.
  Those two are what make this hold. The red-team row is e3's: a page's message that names a run and a tab moves
  nothing and is answered with nothing. It lands in the feature PR as e3's own commit on the move-run branch,
  touching only e3's file, before that PR merges (AGENTS.md: the change lands with its red-team tests passing).
- **The per-tab grants stay behind** (step 1), and the old origin is not carried as the run's start (step 4).
- **Moving a run to a page discloses the run to nothing.** The destination page learns no more than it does when a run
  the person started there runs on it: the presence rules (`docs/dev/site-access.md`, "Presence") hold unchanged.
- **The model's text never names the old tab's URL to the new page.** The note to the model is model-facing only.

## Open

- Whether a crash ends the turn, or offers a move (the hook: the crashed branch in `delegate-send.ts` and
  `page-reachable.ts`'s watch). To be decided on how models behave against the failing tool.
- A move between runtimes (another browser through the hub), after this exists.
- ~~A move from NO tab~~ **Built** (2026-11-25; [`TABLESS_RUN.md`](TABLESS_RUN.md), §As built, part 3): from the sentinel
  `NO_TAB` a move, between turns or between steps, skips the source tab's three steps (the leave note to its card and
  DevTools, the old page's `finish`, a `leftTabs` entry) and takes the run's own replay ring (`noTabReplay`). A first
  turn's live move is queued as any other (`bringHere` no longer sends it to `session.resume`).
