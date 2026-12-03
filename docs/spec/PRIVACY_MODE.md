# Spec: privacy mode, a switch that keeps every run off the person's pages

**Status: confirmed (2026-12-03), nothing built.** Asked for by Shane on 2026-12-03. The three rulings, the opener
rule and what a covered page reads (gate 9) were confirmed by Shane in the coordinator's session on 2026-12-03. One point
is PROPOSED, pending a measurement: how a "this tab" entry survives a browser restart ("Lifetime"). Written from an
inventory of every path a run takes to a tab, read at main 8726ded0c and re-checked by name at a6005a17.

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

- One `chrome.storage.local` key, `privacyMode: { all: boolean, tabs: number[] }`, declared with `defineState`. No
  key means off. The restart point below adds a salted URL hash to each entry, if the measurement holds it up.
- The gate reads a copy kept current by `storage.onChanged`. On a cold worker it waits for the first read before it
  answers any gated call. A gate that answers "open" while the copy loads is the bug this switch exists to prevent.
- `tabs.onRemoved` drops a closed tab's id.
- `tabs.onReplaced` moves an entry from `removedTabId` to `addedTabId`. Chrome swaps a tab's id when it puts in a
  prerendered page or one restored from a discard; without this the cover would end at that swap, though the tab is
  the same tab to the person.
- Only extension surfaces write it (`sender.tab` null, our own origin). No page-started type reads or writes it.

### Lifetime

- **A browser restart.** Tab ids do not survive one, so a "this tab" entry would cover nothing afterwards, and dropping
  it would uncover the page it was set for when session restore reopens it under a new id. Turning every entry into
  "all tabs" was considered and rejected by Shane (2026-12-03): it covers far more than the person chose. PROPOSED,
  pending the measurement below: the restored tab is matched by its URL.
  1. Each "this tab" entry also keeps a salted hash of the tab's current URL, updated on each navigation. The salt is
     in `chrome.storage.local`; the URL is never stored in the clear.
  2. After a restart, a tab whose URL hashes to a kept entry's is covered under its new id, and the entry is bound to
     that id as before. Two tabs with the same URL are both covered.
  3. An entry with no match stays PENDING for that browser session, so a late restore (the crash bubble, "restore
     window", a lazily loaded tab) is still caught. A pending entry is dropped at the next startup. The match is taken
     on the restored URL before the page navigates, so a page that redirects to its sign-in page after a restore is
     still caught.
  4. The cold-start gate waits for this matching as it waits for the first read.

  To measure before this is written as fact: whether any Chrome API ties a restored tab to its old identity
  (`chrome.sessions` included); when restored tabs appear relative to `runtime.onStartup`, and whether `tab.url` or
  `pendingUrl` holds the restored URL on a lazy tab; and what a marker the page could read would cost.
- **A tab opened from a covered tab** (`openerTabId`): it inherits the cover. A link opened from the bank's page is the
  bank's page.

## The choke points

Every path a run takes to a tab's content or identity ends in one of nine places. Gates 1 to 5 cut a run off from the
tab; 6 to 8 close what is left (its URL and title, where a run is placed, the person's session); 9 is the router.

| Gate | Where | What it covers |
| --- | --- | --- |
| 1 | `delegateSend` (`src/sw/delegate-send.ts`) | The one `RUN_TOOL_IN_PAGE` send: every page tool through `sendTool`, `worker-page-read` (python_exec's page tables, a session render's live HTML), `worker-vision-host` (geometry), `adoptOnTab`. In `sendTool` a covered tab takes the shape of the existing no-tab branch and answers with the fixed text. |
| 2 | `ensureDebuggerAttached` (`src/sw/sw-cdp.ts`) | Every CDP click, type, eval, screenshot and shadow resolve, and the CDP isolated world. Turning the switch on detaches the debugger from covered tabs. |
| 3 | `captureOwnTab` (`src/sw/sw-capture.ts`), and `CAPTURE_TAB` in `background.ts` | Pixels without the debugger. `CAPTURE_TAB` with no sender tab calls `chrome.tabs.captureVisibleTab`, which shoots whatever the window shows: it is gated too, or removed. |
| 4 | `runIsolatedExec` (`src/sw/sw-isolated-exec.ts`) | The userScripts world. |
| 5 | `injectRunTools`, `injectPageScripts` (`src/sw/sw-presence.ts`), `restoreContentScripts` (`src/sw/sw-page-restore.ts`) | Putting a run's scripts into a tab. Nothing is read here, but it is how a run reaches a page it has not reached yet. |
| 6 | `currentEnv` (`src/sw/sw-current-env.ts`), `workerPageContext` (`src/agent/site-instructions.ts`), `execRoute` and the `tabPageUrl` reads that reach a prompt or a result | A covered tab's URL and title, where the MODEL would read them: it reads as no page. A wake payload carries nothing of a covered tab, and a tab list handed to a model leaves covered tabs out. The person's own tab picker (`listTabsForPicker`) keeps them. |
| 7 | `startUserRun` (`src/sw/sw-run-start.ts`), moving a run (`moveRun`, `bringHere`), `navigateFromNoTab` (`src/sw/no-tab-nav.ts`) | No run is placed on a covered tab. A run the person starts on one is refused with a visible "Privacy mode is on for this tab". In "all tabs" no run opens a tab. |
| 8 | `fetchUrlFor` (`src/sw/sw-fetch-url.ts`), `fetchSheetCsv` (`src/sw/sw-fetch.ts`), the Sheets title read in `background.ts` | "All tabs" only: `rendered` and `credentials` are refused, and so are both Sheets reads. |
| 9 | The router (`HANDLE_MAP`, `src/page-relay.ts`) | Every page-started type from a covered tab is refused by `sender.tab.id`. The page gets the refusal an unapproved origin gets, byte for byte, never the fixed text, which is written for a model and would tell the page the switch is on. A page-hosted loop reads its own DOM without the worker; the worker can only refuse to carry anything for it. Enumerated as the origin gate is, so `tests/redteam.test.js` covers a new type without an edit. This also covers `ML_SESSION_REMOTE`. |

Two paths are not yet classified and are read before the gates are built: how python_exec's image media
(`worker-media.ts`) reaches a capture, and what the isolated world's `serve` callbacks reach. Each ends as a gate or as
a one-line reason it needs none.

What a covered page can still infer: an origin that was approved and is now refused. It cannot tell the switch from
the person taking the approval away, and a page that is not covered sees nothing change.

## What it does not do

It covers a TAB, not a site, in "this tab": another tab on the same site is not covered, and a rendered or credentialed
fetch of that site's URL is decided by the fetch gate as today. Only "all tabs" closes the person's session.

It stops NEW reads. What a run already read stays readable: a `@tool:` pointer, the transcript, an export. A run that
is on a covered tab stays there (detaching it is the person's choice, [`TABLESS_RUN.md`](TABLESS_RUN.md)); each page
call it makes is refused.

## In flight when it turns on

- A page call already sent: its answer is dropped and the model reads the fixed text. The check runs again when the
  answer arrives, in `delegateSend` and on the CDP path.
- The debugger is detached from covered tabs. An approval card held on a covered tab stays up, but approving it sends
  nothing to the page.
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
- Gate 9: every `HANDLE_MAP` type from a covered tab, enumerated; each answer is byte-equal to the unapproved-origin
  answer for that type.
- A wake payload and a tab list handed to a model carry nothing of a covered tab.
- A page cannot read or change the switch: every page-started type, through the router's enumeration in
  `tests/redteam.test.js`.
- A cold worker: the first gated call after an eviction, with the switch on, is refused.
- The upgrade: a profile with no key reads as off, and nothing changes for it.
- A restart (per the PROPOSED point): a restored tab is covered under its new id; two restored tabs with the same URL
  are both covered; a pending entry is caught by a late restore; an entry still unmatched is gone after the next
  startup; `chrome.storage.local` holds no covered URL in the clear.

## Build order (the coordinator, 2026-12-03)

1. This spec, docs only.
2. The state and gates 1 to 9, with NO control that sets the switch. The two unclassified paths are read and closed.
3. LAST: the popup and DevTools Settings control and the badge. A switch that covers five of nine paths is not
   shipped.

The red-team rows are written on the build branch by a red-team session the coordinator assigns when the first build
PR opens. Labels: `@security @ui @agent`. When it is built: a line in `docs/dev/site-access.md` and a security
invariant in AGENTS.md.
