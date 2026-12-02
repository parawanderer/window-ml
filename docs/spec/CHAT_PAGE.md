# Spec: the chat page, a full-tab view over the same sessions

**Status: agreed direction, in progress** (2026-09-15; architecture added 2026-09-17; slice 1 built 2026-09-17). Slices 1 to 6 are built since (saved sessions
and resume: `docs/dev/chat-page.md`; the phone app: [`NATIVE_SHELL.md`](NATIVE_SHELL.md)), and pairing a device and the
devices list (slice 7) are in `src/pairing/`; slice 8, remote control, is not built. Decisions below are Shane's unless marked as a proposal.

## What it is

A third surface for the one sidebar app, beside the in-page overlay and the DevTools panel: an extension page in its
own tab, laid out like a chat product (Claude.ai, Gemini). The sessions list is the left sidebar, a session's detail
view is the main body, and the composer sits at the bottom. It is another view over the same data, for a different
way of working: long-form discussion and brainstorming rather than a drawer beside a page.

Everything the app already has comes with it unchanged: themes and colours, the Python bench, the resource panel and
event lane, exports, approvals.

## Sources

The page consumes session events from two kinds of source and renders them the same way:

- **Local**: this extension's own sessions, over its own messaging.
- **Remote**: agent runtimes registered with the runtime hub ([`RUNTIME_HUB.md`](RUNTIME_HUB.md)): another
  browser, a phone-driven setup, later a headless runtime.

So the page is written against one store interface from the start: subscribe to a source's events, send it commands.
That interface is `SessionHost` ([`SESSION_CONTRACT.md`](SESSION_CONTRACT.md), `src/session/session-host.ts`).
Local is the first implementation; the hub transport is a second, not a rewrite. Sessions are keyed by source (a
runtime) and hash, and what the page offers for a session follows what its runtime can do.

## Decisions

- **Where a chat's agent runs.** An extension page is not a web page, so an agent chat needs a primary page. When
  starting one you choose: attach it to a tab you already have, or give it a blank tab. A "blank tab" is a new tab at a
  URL you give (prefilled from a start-page setting or the last one used), because a content script cannot run on a
  new-tab page or `about:blank` (2026-09-17). The agent runs as a
  background-hosted run (the loop in the service worker, DOM tools delegated to the bound tab). A third option,
  headless, is shown disabled as a placeholder: headless agents and subagents are deliberately deferred.
  Proposed (2026-11-14): "No tab" replaces "New tab", a run with no page that gets one later
  ([`TABLESS_RUN.md`](TABLESS_RUN.md)).
- **Plain chats live here too.** A conversation with no page tools needs no tab at all.
- **One index across tabs.** The overlay and the DevTools panel show one tab's sessions; this page shows every session
  from every tab, plus saved ones. The background holds the index.
- **What the index captures** (2026-09-17). Always: runs the background hosts, and every session on a tab whose debug
  panel is in overlay or devtools mode. With the debug panel off, a page's own sessions (a console `ml.chat`, a page
  script's agent) are listed only when the `listPageSessions` setting is on (DevTools Settings, default off), because
  reporting them wakes every page's debug bus, which off mode otherwise keeps dormant and free.
- **Persistence.**
  - Ephemeral sessions stay a valid concept (a console `ml.agent(…)`, a page script).
  - Every session started from this page is saved (`save: true`), chats and agents alike.
  - Sessions can be deleted from this page.
  - The Commander HUD gets a per-session persist toggle, and a setting for its default, defaulting to yes. Per the
    settings rule in AGENTS.md, that setting goes in the DevTools Settings panel.
  - Agent history survives a browser restart only for a saved session. That means storing agent sessions (IndexedDB),
    not only `{ save: true }` chat histories: background runs and the DevTools replay buffer live in service-worker
    memory, which MV3 evicts.
- **The page opens CALM, and the panel's detail is a toggle** (2026-09-18). This surface is for thinking out loud, and
  the DevTools panel's transcript rendered at page scale is a log viewer: a step counter on every turn, a model pill,
  a raw-argument toggle, a token footer, a hash in the header's most prominent corner. Calm sets the same `data-focus`
  the panel's focus mode uses and adds what only a page needs — a reading measure, a bubble for your own turn, no
  container around the reply, provenance under a pointer. It is presentational only: nothing leaves the document, so
  the export, the search and the toggle all see one transcript. Implementation: `docs/dev/chat-page.md` §Calm view.
- **The session list pane hides**, Gemini-style, on a wide layout only.
- **Approvals are reused exactly.** Inline approval decisions are already accepted only from extension-origin senders,
  and this page is one. Nothing new to build.

## Resuming a saved session on a new page

From the agent's side, resuming on a different page is a navigation: everything in its context describes the old
page. So it reuses the cross-page machinery rather than inventing a second one.

- **The model is told, in the transcript**: resumed on `<new url>` (was `<old url>`) after `<time>`; earlier
  references to page elements no longer hold. The log shows the same as a divider.
- **Kept**: the messages, the config, the answer text, and the captured outputs, so a `@tool:` pointer from before
  the resume still resolves. Images are capped in size.
- **Dropped, and said so**: live element references, the page's `state` object, cached fetches, custom tools a page
  script defined (functions cannot be stored; the model is told which are gone), and approval grants (consent is per
  page and is asked again).
- **The same session hash**, so it stays one conversation on every surface.
- **The picker is shared** with a new chat: choose a tab or a blank one. (`useTargetPick`, one component both forms use.)
- **Proposed to change** (2026-11-17): a session whose tab closed resumes from the composer with no page, and gets
  one later; [`TABLESS_RUN.md`](TABLESS_RUN.md) §Resuming with no page.
- **Later**: a long session may not fit the model's context on resume; that needs compaction.

**What slice 4 did NOT give this, and it was the whole of the work.** Saved sessions store their debug EVENTS, which
is what a reader needs. Resuming needs the model's HISTORY — the message array the loop continues from — and that
lived somewhere else and did not outlive the session's bookkeeping:

- A background run's history is in `bgRuns` (worker memory), snapshotted to `chrome.storage.local` and rehydrated at
  startup, but kept for the run rather than for the session: `STALE_BGRUN_MS` bounds an auto-resume at five minutes,
  and `forgetRun` drops the rest.
- A page-hosted run's history is in the page's handle and dies with the document.
- A chat's history is the one thing that already persisted properly, as `ml_session_<hash>` — which is why
  `ml.resumeChat(hash)` worked and nothing equivalent worked for a run.

So a saved session now carries its history beside its events, written when a turn settles, and it carries the whole
`StartRunPayload`: the system prompt, the tool descriptors and the `RebuildConfig` are what make a run continuable,
and none of them can be reconstructed from the transcript. That is an addition to the store rather than a new
subsystem, which is why the rest of this slice IS "call the cross-page machinery from a button" — the worker
hydrates `bgRuns` from the saved history and the existing adopt path does the work. How, and what it refuses:
`docs/dev/chat-page.md` §Resuming a saved run on another page.

Two more things it needed, both additive to the contract and therefore agreed with the hub session before building. Both have shipped (`session.resume`, `session-resumed`):

- **A command.** `session.send` cannot be it: it reaches a page that no longer holds the session. Resuming names a
  TARGET the way `agent.start` does — a tab you pick, or a blank one — so it is its own command with the same
  target type.
- **A way to say it in the transcript.** The note is not prose the model invented; it is a fact about the session,
  so it is an event the log renders as a divider rather than a message someone could mistake for the model's.

### What a resume does not say yet: the environment changed (proposal)

**Status: raised 2026-09-18 (Shane), unbuilt.** Three questions, which are one question:

- What happens to the tools list when a session is resumed on a build whose tools differ?
- What happens when it is resumed onto a new page?
- What happens when the agent's system prompt has changed?

The middle one is answered: `RESUME_DROPS` (`src/session/session-commands.ts`) is written into the transcript divider
and both exports for the person, and it already names the tools a page script defined, because functions cannot be
stored. The model does not read the note: it reads its run's policies through `ml.current.policies`, and those are
kept across a resume and listed in the note's `kept`.

The other two are SILENT. A resume rebuilds the toolset and the system prompt from whatever the current build
offers — the page builds both — and nothing records what the session originally ran under. Two concrete failures:

- A tool that is GONE still appears in the history as a `tool_call`. The model imitates it, and a strict provider
  returns a hard 400 on a name that is not in `request.tools` (AGENTS.md records exactly this from the Groq job).
- Worse, a tool that kept its NAME and changed its ARGUMENTS: nothing fails at the boundary, `validateArgs` rejects
  a call the history taught the model to make, and the model has no way to learn why.

The fix is smaller than it reads, because the provenance is already stored: a saved run's history carries its whole
`StartRunPayload`, `systemPrompt` and tool descriptors included. So it is a DIFF of two things that exist — the stored
payload against the one the new page builds — at resume, with the difference reported INSIDE the existing
`session-resumed` note rather than as a second event kind, since that note is already telling the reader what the
resume cost. Build id (`build-info.gen.ts`) is the one field worth adding to the payload. "3 tools are gone: … · `fetch_url` takes different arguments · the
system prompt changed." The existing rule is that everything a resume LOSES is said before it happens; this extends
it to everything a resume CHANGES. The same stamp is what the state inspector shows for "what is this session
running under right now".

## Architecture: one core, two sources, two places (proposal)

The page is one UI that runs in two places and reads from two kinds of source. Each difference is behind an interface
chosen at startup, so the core never branches on where it is.

```
              ┌──────────────────── the chat core (src/chat/, no chrome.*) ────────────────────┐
              │  layout · session list · detail view · composer · approvals · client store      │
              └────────────┬───────────────────────────────────────────────┬───────────────────┘
                   SessionHost (the contract)                     ClientPlatform (device-local)
             ┌─────────────┼──────────────┐                    ┌───────────┴───────────┐
        LocalHost     CompositeHost     HubHost           extension adapter      web adapter
     (extension port) (merges hosts)  (relay client)
```

### Two sources: every source is a `SessionHost`

- **`LocalHost`** talks to this extension's background worker over a dedicated `chrome.runtime` port. The background
  holds the cross-tab session index and each session's event ring, with the epoch and cursor the contract asks for.
  It never goes through a page: a page's main world is hostile, and the page may be closed.
- **`HubHost`** talks to the relay. Signing and encryption sit beneath its `send`, so the UI never sees them. It is a
  thin adapter over the hub's own client library (transport, pairing, keys), which the hub session owns because it
  must match the server exactly.
- **The UI takes exactly one host.** To show local sessions and hub runtimes on one page it takes a **`CompositeHost`**,
  which is itself a `SessionHost` over several:
  - `runtimes()` concatenates the hosts' lists; `status()` stays per host, so the page can say the hub is offline
    while local sessions keep working.
  - `sessions()` forwards: the contract sends one index snapshot per runtime, so merging needs no reconciliation.
  - `events()` and `send()` are routed to the host that owns the session's or command's `runtime`.
  - **The same browser seen twice** (locally, and through the hub once it is paired): when two hosts report the same
    runtime id, the composite uses the direct path (the local host) and hides the other. This needs the local host to
    report the extension's key-derived id once it has a key, as the contract says; until then the extension page does
    not also connect to the hub.
- **Below the hosts, one path**: one client store keyed by `runtime:hash`, the one existing reducer
  (`debug-reducer.ts`), timestamps corrected by each runtime's `clockOffsetMs` on the way in (zero for local), and the
  untrusted-input rules applied to local events too, so no code forks on "it is local".

### Two places: a portable core and platform adapters

- **The core (`src/chat/`) references no `chrome.*`.** It holds the layout, the session list, the detail view, the
  composer and approvals, and reuses the existing renderers (agent detail, output cells, code, tables). The build fails
  if the web bundle references `chrome`, so the rule cannot erode. Shared renderers that still call `chrome.*` today
  (session titles and block summaries, sheet titles, host-permission checks, prefs) are routed through the host
  (`side.call`) or the platform.
- **`ClientPlatform`** holds what belongs to the device, not the runtime, which is why the contract leaves it out:
  - prefs and theme storage (`chrome.storage.local`, or IndexedDB on the web);
  - downloads and exports (a file download, or the share sheet on a phone);
  - clipboard, and the image lightbox;
  - asset URLs (the CodeMirror bundle and KaTeX fonts are found with `chrome.runtime.getURL` today);
  - notifications (Chrome notifications, or web push).
- **Two entry points:**

  | | Extension page (`chat.html`) | Standalone app (`dist-web/`) |
  | --- | --- | --- |
  | Host | `LocalHost` (a `CompositeHost` with `HubHost` later) | `HubHost` |
  | Platform | extension adapter | web adapter |
  | Panels | the bench, the resource panel, Settings, highlight on the page | none, unless a capability offers one |

- **Extension-only panels register into slots.** The core shows a slot only when the runtime's capability says so and
  the entry point registered a panel for it. The resource panel could become portable later, fed by the hub's box
  telemetry.

### The phone app

The UI is built in this repository (it lives here) into `dist-web/`, a portable bundle with no `chrome.*`. **The hub
does not serve it.** The hub is only a relay, and it must stay one: its security rests on a compromised hub being able
to read and forge nothing, and whoever serves the app's code controls the keys that code holds. An app loaded from the
relay could be replaced by one that reads the device's key or signs commands itself. So the app's code reaches the
phone by a route the hub has no part in, and it connects to the hub only as a client.

**Shipped as a native app of its own** (Capacitor was the decision of 2026-09-17 and its app shipped until the native
shell reached parity on 2026-09-23; the shell is [`NATIVE_SHELL.md`](NATIVE_SHELL.md) and `mobile/`). The app is a React
Native (Expo) shell around ONE WebView holding this page's transcript, and the same build still runs in a browser, as a
plain page:

- **The native app is the real client.** Its code is the package you build and sign (an update is an install), keys
  live in the platform keystore (iOS Keychain, Android Keystore, through `expo-secure-store`), approvals will reach a
  sleeping phone by APNs / FCM push, and pairing scans the QR code with the camera.
- **The browser build is for development and testing**: the same core against a `FakeHost`, at phone width, with no
  toolchain. Its keys are WebCrypto keys in IndexedDB and its code comes from wherever it is served, so it is not paired
  with `approve` or `control` grants on a runtime that matters.
- **`ClientPlatform` has a NATIVE adapter** (`nativePlatform`, native-embed.tsx) beside the web adapter: storage and
  keys, the camera, share and downloads, each crossing the bridge to the shell. The core does not know which one it has.
- The cost is a mobile toolchain (Xcode and Android Studio) and signing (an Apple developer account for iOS).

Either way the push carries nothing but "an approval is waiting" ([`RUNTIME_HUB.md`](RUNTIME_HUB.md)); the decision is
made in the app, signed, over the relay.

- **Touch**, handled in the core rather than as a phone fork:
  - the layout collapses from two panes to one below a width breakpoint (the list, then a session), with open approvals
    badged in the list and pinned at the top of a session;
  - hover-only affordances get a tap equivalent: the panel's tooltips (`cursorTipOn`) are pointer-only today;
  - touch targets have a minimum size, and the composer stays above the on-screen keyboard.

What it took, in order: the web entry and web adapter with a `FakeHost`; the native shell and its adapter; then pairing
and `HubHost` over the hub's client library.

**CI builds the native project; nobody's machine has to.** `mobile/app.json` and `mobile/plugins/` are the whole of
the configuration and `mobile/android`/`mobile/ios` are generated by `expo prebuild` and gitignored, so a change to
the chat page is never a change to two native projects. Generating them needs no SDK at all; the SDKs are needed only
to COMPILE what they produce, which is what the `mobile-android` job does on every code change and `mobile-ios` does
nightly (a macOS runner costs an order of magnitude more per minute, and what it catches is a packaging break rather
than a behaviour one).

The reason is not thrift. The moment the suite depends on Android Studio or Xcode, a one-line UI fix needs 40GB of
tooling, and the people who would make that fix stop making it. Local setup is in CONTRIBUTING.md as optional prose
and must never become a prerequisite.

### Testing both places

The same Playwright specs run the core against a scripted **`FakeHost`** twice: inside the extension page, and as a plain
page with no extension loaded at a 390 px viewport, which also proves the web bundle needs no `chrome`. The fake host
stands in for the hub until the relay exists, and a narrated demo on it doubles as the live mockup of both layouts.

## Pairing and grants: the UI's side (proposal)

How a client comes to be allowed to use a runtime, as the screens see it. The protocol, the keys and the account model
belong to the hub ([`RUNTIME_HUB.md`](RUNTIME_HUB.md) §Security, where the pairing flow is still open); this is what
the UI needs from them.

**Pairing is not part of the chat page.** Its screens are standalone components with no dependency on the chat core's
layout or store, rendered by whichever surface wants them:

- **Runtime side** (show a pairing offer, confirm a request, the paired-devices list): rendered in the DevTools panel,
  the in-page sidebar and the chat page (through the Settings they share, or directly), and in the **Commander HUD**,
  which is where a person already answers approvals on the page they are looking at, so a device asking to pair can be
  confirmed there without opening anything else. Also reachable from the toolbar popup.
- **Device side** (scan an offer, show the comparison code, the runtimes this device is paired with): the phone app,
  and the extension page when this browser pairs itself as a client of another runtime.
- **The components take their dependencies as props**: the hub client library's pairing API, and the host's
  `ClientPlatform` for storage and QR scanning (a camera on a phone, a pasted code on a desktop). So any surface that
  can supply those can render them, and none is the one place pairing happens.

**Pairing a device, done in person at the runtime:**

1. On the runtime, **Pair a device** (in Settings on any extension surface, or wherever else it is offered) shows a QR code. It holds the hub's address, the
   runtime's public key, a one-time pairing secret, and an expiry of a couple of minutes.
2. The phone app scans it (or the person types a short code), creates its own key, connects to the hub, and sends a
   pairing request to the runtime, proven with the secret.
3. **Both screens show the same comparison code**, derived from both keys and the secret. The person checks they match
   and confirms **on the runtime**. A relay that swapped keys in between would produce different codes.
4. **Scopes are chosen on the runtime at that moment, never by the device asking.** `view` and `drive` are the
   default. `approve`, `screen` and `control` are opt-in, each with a line saying what it allows, plus an optional
   expiry.

**Granting another client:**

- **At the runtime**, the same flow for each new device, and a **Paired devices** list: name, kind, scopes, last seen,
  who granted it. Scopes can be edited and a device revoked there; a revocation takes effect at the runtime's allowlist
  at once, and every client sees it as a change to its `grants`.
- **From a device, by delegation**: a device may pass on a narrowed grant (a subset of its own scopes, to certain
  sessions or `started` ones, until an expiry) to another key, such as a colleague's phone or an orchestrator agent.
  The runtime checks the chain on every command. **`approve` and `control` cannot be passed on this way**; they are
  granted only at the runtime. A delegated grant appears in the runtime's list as granted by its device, and revoking
  a device revokes what it passed on.
- **Agent clients** get their grants at spawn ([`RUNTIME_HUB.md`](RUNTIME_HUB.md) §Principals and scopes) and show in
  the same list.

**The paired-devices list** renders `device.list` ([`SESSION_CONTRACT.md`](SESSION_CONTRACT.md) §Devices), and four
of its rules are about what a row must be able to say rather than about what it shows:

- **"This device"** on the row whose `principal` matches the one this client computes from its own key. A list of
  five phones where one of them is the one in your hand is otherwise a guessing game.
- **Revoking that row logs you out**, said before it happens rather than discovered when the page stops working. It
  is the only destructive action here whose consequence is invisible from its label.
- **"Expires in N days"** while a device is valid, and **"expired, pair it again"** with no button after, because a
  lapsed device cannot authenticate to ask for a renewal.
- **"Revoked; this runtime's keys rotate when it is next online"** while `rotation` says something is still owed. A
  revocation that left the stream readable and said nothing would be the one lie the page tells.
- **"Can pair other devices"** on a row whose `mayPair` is set. It is not one of its scopes and cannot be read off
  them: such a device can issue a certificate for a new one by itself, without `admin` and without asking the
  runtime, which is a different and larger thing than driving a run.
- **"Signs revocations for this account"** on the row whose `mayRevoke` is set, which is one row at a time. Two
  rules follow, and they are the list's and not the runtime's:
  - **Revoking it is refused without saying what it costs**, in words: revoking this device removes the account's
    ability to revoke anything until the root device grants the power again. Not a warning banner beside a button
    that still works the same way — the action is refused until the person has been told what they are about to
    lose and says so again.
  - **A device holding it may not revoke ITSELF.** Refused outright rather than warned: there is no state in which
    that is what somebody meant, and the person doing it is the one who then cannot undo it.
  It moves over an account's life — that is the point of holding it here rather than holding the root, since a lost
  laptop is survivable and surviving one means the root moves this elsewhere — so a list that cannot show where it
  currently sits cannot tell a recovered account from a half-recovered one.

`lastSeenMs` is rendered prominently rather than as metadata: a runtime renews the devices on its allowlist itself,
so a forgotten device does not expire on its own, and this is the only thing that surfaces one. Times come from the
runtime's clock, so the list renders the time and not the arithmetic.

**The list must never imply that a device will go away on its own.** Once a runtime renews everything on its
allowlist, letting a device lapse stops being a way to remove it: a device leaves by being revoked, and nothing
else. "It expires in 40 days" is true of the certificate and false as a plan, so an expiry is shown as what it is
(when this needs renewing) and never as an answer to "how do I get rid of this".

**While it is in use**, the runtime's own sidebar says who is watching or controlling it, with a way to stop them.

**What the UI needs from the hub's client library** (not `SessionHost`, which leaves pairing to the transport):
creating a pairing offer and accepting one, the comparison code, listing paired principals with their grants, editing
and revoking, and delegating a grant. The screens are the UI's; the cryptography is the hub's.

## Remote control from a phone (proposal)

Driving an agent from a phone needs to see the agent's page and, at times, act on it directly: dismiss a dialog the agent
is stuck on, or sign in where it cannot. Three things, each a contract addition proposed in
[`SESSION_CONTRACT.md` §Proposed: remote control](SESSION_CONTRACT.md):

1. **A one-off screenshot** exists already: `tab.screenshot` (scope `screen`, capability `screenshots`). The addition is
   a target for a desktop runtime's display.
2. **Input at a point**, a new command: a click (and move, scroll, text and keys) at coordinates in the frame the client
   is looking at. The runtime maps them to the viewport and refuses a stale frame. It uses the trusted CDP input the
   agent's own clicks already use (`cdpClick`), whose debugger banner is the visible signal that the page is being
   driven. It needs its own scope, because acting as the user in a logged-in browser is more than `drive`, and it is
   recorded in the session so the agent knows the page changed under it.
3. **Streaming the display**, still open: a subscription rather than a command. The first version would send screencast
   frames over the relay; real video is a later option with a different security story.

The phone's side of it lives in the core: a viewer that shows the latest frame with its age, maps a tap to the frame's
coordinates, and offers live viewing only when the runtime has the capability.

## The state inspector: current state beside the linear transcript (proposal)

**Status: agreed direction** (Shane, 2026-09-18); items 1 to 3 of STATE_INSPECTOR.md's Order are built as the Run
state panel. This page is where it goes, because it is the only surface
with the room. **Superseded in detail by [`STATE_INSPECTOR.md`](STATE_INSPECTOR.md)** (2026-10-08): what the pane holds,
the audience of each member, watches, Python state and where it is offered. This section keeps the reasoning for the
pane and the `session.context` call.

Everything this app renders today is derived from an event LOG. The transcript, the event lane, both exports and the
DevTools panel are all replays of `MlDebugEvent`s, and the architecture leans on that: the reducer de-duplicates by
`seq`, and a transcript changes only when the runtime emits. The state inspector is the first view that is not a
projection of history at all. It is a snapshot of a mutable object — Jupyter's variable pane, or a register view in a
simulator — and the object is the run's CURRENT context.

**The user-facing transcript stays linear and unchanged.** The inspector is a second pane, showing what the model is
actually carrying right now:

- the message history as it stands, block by block, after any edit or compaction — not what was said, what is
  REMEMBERED;
- the live pointer heap: which `@tool:<id>` values exist, their size, format, source, and which sessions hold them;
- what each block costs, so the context budget is a thing you can see being spent;
- the structure a compaction strategy has imposed, when one has — topic-grouped histories draw as groups here while
  the transcript stays a straight line.

Why it is not a debugging luxury: once the agent can edit its own context by pointer, or a compaction strategy can
rewrite it, the transcript CANNOT show that. The transcript is what was said; the change is to what is remembered.
Without this pane, compaction is invisible and unauditable, which makes the inspector a precondition for shipping
compaction rather than a follow-up to it.

**Two panels in one pane** (Shane, 2026-09-18), in browser mode:

- **Kernel state** — the variable list, Jupyter's pane: which pointers exist, their size, format, source, holders and
  age. Offered only where the pointer feature is on.
- **Message history state** — the array itself, which nothing anywhere renders today. Role boundaries, each block's
  token cost against the window size (the register analogy wants an address space, and "what is this block costing
  me" is the reason to look), and a GHOST row for what a compaction removed — without that, compaction is invisible
  even in the pane built to show it.

The JOIN between the two is what makes the pane worth more than either half: which pointers are still REFERENCED by
the current context versus alive but no longer mentioned, which is garbage waiting for the sweep. Neither panel can
say that alone, and it is the most useful thing on the screen once pointers are load-bearing.

Four things it has to get right:

1. **Its own contract call, not a new rendering of the event stream** — a `session.context` command, paged and shaped
   as a sibling of `session.backfill` (positions in the session's own history, `more` and `truncated` as different
   sentences), returning the blocks with a REVISION, plus an event when that revision moves. A command rather than a
   signal because it crosses a relay for a phone and it is a page of something large. A pane derived from the log
   would silently go stale, which is the one failure that makes an inspector worse than nothing.
2. **It says when it was taken.** A register view that does not distinguish "live" from "as of 40 seconds ago" teaches
   the reader to distrust it.
3. **Side by side, not a tab.** The value is the correspondence — this turn in the transcript is that block in the
   context — including highlighting one from the other. That is an argument for a pane and against a route.
4. **It is told apart from the conversation at a glance.** It is the one place where what is shown can legitimately
   disagree with the transcript above it, so it must never read as more of the conversation.

What exists already, and what does not: `ValueStore.rows()` (`src/pointers/value-store.ts`) already returns the whole pointer
heap, live, in the worker — key, bytes, format, source, holders, last touched — and nothing exposes it to any client,
so the heap half is a command away rather than a design problem. The housekeeping log records every eviction, which
gives the heap's HISTORY and not its contents. The message array itself has no reader at all. It has two sources with
different lifetimes: `bgRuns` (`sw-runs.ts`) while the run is live, and the saved session's history (`SessionHistory`,
`session-store.ts`) once it settles. `session.context` reads whichever holds the run; **the UI never reads `bgRuns`
directly**, because it is worker memory that an MV3 eviction empties. Exposing that array is the real work; the heap
is the half to expose first.

**Where it is offered** follows the rule the rest of the page follows: by capability, never by "it is local". The
runtime decides, and it offers the inspector only to its OWN pages for now: `remoteDescription` strips the capability
from what crosses the hub, so a phone or another desktop does not see it (Shane, 2026-10-08; `STATE_INSPECTOR.md`).
No branch anywhere asks whether this is the local browser.

Related: `AGENT_COMPACTION.md`, `COMPACTION.md`, `POINTER_VALUES.md`.

## Background tasks: the `#/tasks` page (2026-12-02, UI built on a fixture feed)

Every background task the feed holds, grouped by session: the calls that ran past their turn, those started in the
background, and those that keep running when the browser closes (`ASYNC_CALLS.md`). A detached `ml.sh` call left running
is otherwise visible only in its own transcript, and only while that session is open; this page is where the person sees
what is still going on, and stops it. The rows are the session summary's tasks tab's (`SESSION_SUMMARY.md`, "Tasks
tab"), drawn by one component (`src/chat/task-list.tsx`, rules in `task-rows.ts`).

**Address.** `#/tasks`; as a `window-ml:` link, `tasks`. `#/tasks/<status>` opens it with that one status filter on
(`running`, `done`, `failed`, `cancelled`, `orphaned`); the address carries one status at most, an unknown status is
`#/tasks`, and toggling a filter on the page never rewrites the address: the status is a preset, read as the page opens.
`MainRoute` has `"tasks"`.

**Where it opens.** A button beside search in the rail and in the list's head, with the count of running tasks when it
is not 0, and a "Background tasks" item in the gear menu, always. The button is drawn only while some listed session of
the feed's runtime reports background work (`SessionSummary.background` present). On a phone it is a sheet over the
list, as search is.

**This runtime's tasks only.** `services().tasks()` answers for one runtime (`services().tasksRuntime`). The button's
count sums `background.running` over that runtime's listed sessions only, and when a listed session on another runtime
reports background work the page says "Tasks on other runtimes are not listed here." Hub tasks are deferred.

**What it draws.**

- A header per session, in the feed's order (by session, then newest start first): the session's title from the list, as
  a button that opens it. A session the list no longer holds (`owner.gone`) is headed by `owner.title` as text, or "A
  session that is gone" when it is null, with nothing to click, and its rows still draw: a task can outlive its session.
- Filters: one toggle per status (none on means all) and a text filter over the tool's name and the summary, matched as
  literal text. They narrow what is drawn, never what the feed holds.
- Stop on every running row, as on the tab: only a `may-reset-python` Stop asks first.
- "Stop all running" in the page's head, enabled while a running row is drawn. It asks once: "Stop 4 running tasks?",
  and "1 of them may reset Python: their runs' Python names are lost." when any may. It stops the ids that were on
  screen when the confirm opened, by `cancelTask` for each, filter or not, so a task that started after the count was
  shown is never stopped by it; one that ended between the confirm and the click is skipped, not stopped and not
  reported. The page then says how many stops were not confirmed ("1 not confirmed stopped"), the same words as the row.
  The page never calls a cancel-everything member; the seam has none (the async lane dropped `cancelTasks`, 2026-12-02).
- Empty: "No background tasks."; filters matching nothing: "No tasks match."; a surface with no `tasks` member: "This
  runtime does not report background tasks."

**Data.** `services().tasks()` answers `{ rows: TaskRow[]; at: number }`, `services().cancelTask(session, run, id)`
answers `{ confirmed: boolean }`, and `services().tasksRuntime` names the runtime; all three are optional, absent on a
surface that cannot reach a task table, and NOTHING polls there. While the page or the tab is visible it asks every 2 s,
and stops while the document is hidden; the interval is the async lane's to change, and a push feed replaces it when
there is one (its `subscriptions` list, step 7, will sit beside `rows` and is not drawn here). Until the worker's feed
lands (step 5), the web build's demo and the gallery answer from one typed fixture feed (`src/chat/task-fixture.ts`,
`window.__chatTasks` on the demo), whose Stop is a stub that records each call; the extension's own chat page and the
phone have no `tasks` member yet.

**What it must not do.** Draw `summary`, `owner.title`, `end.code` or what is typed in the filter as anything but text:
a row whose summary holds HTML, a Markdown link, a `window-ml:` link or a bidirectional override draws it as typed
(`tests/e2e/chat-tasks.spec.mjs`, the red-team row). Put a summary in a notification. Cancel from a link or a
navigation: only Stop and Stop all cancel, and only on a click.

**One design language.** No new colours or icons: status reuses the dot's colours and the survives mark reuses the
device icon, so the phone app (`mobile/`) needs no palette change.

**Gallery.** `tasks-page` (`src/chat/task-list.gallery.tsx`): empty, one session, every status and stop cost with both
marks and a summary at the 120-character cap, a gone session with a task that survives it, and a long list (200 rows
over 12 sessions).

**Not in this page.** The Python kernel's row and stopping the kernel (the async lane's step 5); the link text
`prompts.ts` gives the model for a task; hub tasks; the task mark opening the summary's tasks tab (`SESSION_SUMMARY.md`,
"Tasks tab").

## Slices (proposal)

1. **The core against a fake host**: `src/chat/` with the client store keyed by `runtime:hash`, both layouts,
   `CompositeHost`, `FakeHost`, `ClientPlatform` with both adapters, both entry points, and the `chrome`-free build check.
   **Done except the extension's entry and adapter**, which need a host to point at and come with slice 3: the services
   seam (#110), then the store, the hosts, the web adapter, both layouts and the web build with its check. How it is
   built: `docs/dev/chat-page.md`.
2. **Background plumbing for the local host**: the cross-tab session index, per-session event rings with epoch and
   cursor, `tabs.list`, starting an agent on a chosen or blank tab from an extension page, delete.
   **Done**: the index, the rings, the `ml-sessions` port, `LocalHost`, the capture setting, the commands on
   existing sessions, `chat.start` and `agent.start` (`docs/dev/chat-page.md` §The local index, §The local
   commands, §Chats the worker hosts, §Starting a run from an extension page). What a saved session means, and
   what survives an evicted worker, is slice 4.
3. **`LocalHost`**: `chat.html` over slice 2, with the extension's `ClientPlatform`. (`LocalHost` itself, `side.call`,
   `page.highlight` and screenshots landed with slice 2.) The local host then works end to end.
   **Done**: the extension entry and its adapter, the popup's way in, and starting a chat or an agent run from the
   list header (`docs/dev/chat-page.md` §The extension entry, §Starting a session from the page).
4. **Persistence**: saved agent sessions (IndexedDB), the Commander persist toggle and its Settings default, delete.
5. **Resume on a new page.**
6. **The phone app**: the native shell (`mobile/`) and its `ClientPlatform` adapter (never served by the hub), then
   `HubHost` over the hub's client library.
   **The native projects are built by CI, not on a maintainer's machine.** Nobody should need Xcode or Android
   Studio installed to work on this repo, and nothing in the fast suite or the e2e suite may come to depend on
   them: the phone-shaped surface is already tested as the web build at phone width, which is fast and
   deterministic, and a device test earns its place only for what only a device has (the camera for pairing, the
   share sheet, being backgrounded mid-stream). CI gets a build-only check for the two projects, gated on the same
   `changes` filter the other jobs use, so a change that touches no mobile path does not pay for it. The setup a
   person would need to build them locally is written down as OPTIONAL prose in `CONTRIBUTING.md`, for anyone who
   wants to, and is never a prerequisite for anything.
7. **Pairing components**, standalone and usable from any surface, over the hub's client library: pair a device, the
   paired devices list, delegation.
8. **Remote control**: the viewer, input at a point, then streaming, once the contract additions are agreed.

## Open

- ~~How much of a session to store~~ **settled (slice 4)**: the full debug events. They are what the sidebar, the
  chat page and both exports already render, so a saved run reads exactly like a live one and there is no second
  rendering path to keep in step (`docs/dev/chat-page.md` §Saved sessions).
- ~~Storage limits and eviction~~ **settled (slice 4)**: a byte budget and a session count, evicting oldest activity
  first, never a running session and never one a page is subscribed to.
- Whether the index shows ephemeral sessions from tabs that have since closed. For now it does, as `interrupted` when
  they were still running, until the index's caps or the worker's eviction forget them.
