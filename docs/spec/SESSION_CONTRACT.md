# Spec: the session contract, what a session source offers a client

**Status: agreed contract, version 1** (2026-09-17). The types are in [`src/session/session-host.ts`](../../src/session/session-host.ts);
this document is the prose and the reasons. The user-to-agent surface is final for version 1. The agent-to-agent parts
are typed and marked RESERVED: their shape is fixed so they can be added without a breaking change, but no runtime
offers them yet. The rules an agent tree needs that would break if changed later (transitive `started`, open
enumerations, idempotency keys, sender attribution) were settled on 2026-09-17, still in version 1; §Agent to agent.

## What it is

One interface, `SessionHost`, between a client that shows and drives sessions and a source that has them:

- the **chat page's local host**, over this extension's own messaging ([`CHAT_PAGE.md`](CHAT_PAGE.md));
- the **hub host**, over the relay to remote runtimes ([`RUNTIME_HUB.md`](RUNTIME_HUB.md));
- later, an **agent client**: an orchestrator uses the same interface to watch and drive its subagents.

The UI depends on this interface and nothing else, so a phone (a plain web page with no `chrome.*`) and the chat page
run the same code. The hub's protos do not yet have `Command`, `SessionEvent` or `Capability` messages for these shapes: capabilities ride inside the sealed payload the hub does not read.

## Identity

- **A session is `{ runtime, hash }`**, written `runtime:hash` (`sessionKey`). A hash is hex, unique only within its
  runtime, and is shown as its first 8 characters while being copied and matched whole. It is 32 characters as of
  `shortHash` (contract-run.ts); it was 8, and both are valid — nothing reads a fixed width and the format has always
  accepted up to 64. A client keys everything by the pair, never by a bare hash, and never by a prefix.
- **A runtime id is derived from the runtime's public key**, so it is unique across every account and every hub. A
  client that merges several hosts, or several accounts, cannot collide two runtimes. The local host reports the
  extension's key-derived id once it has one, and `local` until then — and it goes on ANSWERING to `local`
  afterwards. Two hosts reporting the same browser under two ids would not conflict, they would simply list it
  twice, because dedupe is by id and two ids never collide; and a page open across the change, a bookmarked
  `local:<hash>` and a key kept on disk would each become a session on a runtime that never existed. A runtime
  answers to the ids it has had; it reports the one it has now.
- **An alias is RECOGNISED, never EMITTED.** `local` is the one relative name in a namespace where everything else
  is absolute: every other runtime id denotes one machine wherever it is read, and `local` denotes whoever is
  holding it. A session key that leaves the machine that minted it — into `Grant.sessions`, into a `Lineage.parent`
  another runtime walks, or into a link somebody opens elsewhere — has an absolute runtime segment
  (`isPortableSessionKey`). Where a relative key is RESOLVED, the canonical id is what gets written back, so the
  alias is a migration that drains rather than a second name that accumulates users.

  The cost of getting this wrong is not a broken link. A hash is unique only within its runtime, so two browsers
  each holding `local:a1b2c3d4` are two different sessions with one name: a `Grant.sessions` naming it matches on
  whichever machine reads it, and a lineage walk that decides whether a `started` grant covers a session matches
  across the collision. That is a name collision rather than a hash collision, and the runtime id is the thing that
  was supposed to prevent it.

  A profile's id history is `local` → its first principal → its next one, because revoking by subject key means
  "this device including whatever it is renewed into", so a browser that was revoked and wants back in needs a new
  identity key and is therefore a new principal. That is an argument for canonicalising on read rather than for
  keeping a longer list of names: a list nobody drains grows once per revocation, and each entry is a name some
  stale grant may still be using.
- **A principal is a key** with a `kind`: `local` (this browser's own surfaces), `device` (a person's paired device),
  `agent` (an agent acting as a client), `runtime`. Its `name` is a label, never proof. A session records who
  started it (`startedBy`, absent when unknown, such as a console call).

## Versioning

- **One major number, `SESSION_CONTRACT_VERSION`**, carried as `v` on every event envelope and as
  `contractVersion` on every runtime. It changes only for a breaking change: a field removed, renamed or re-typed,
  or a meaning changed.
- **Everything additive is free**: an optional field, an event kind, a command type, a capability. An older peer
  ignores what it does not know; a runtime answers an unknown command with `unsupported`.
- **Features are discovered by capability, never by version.** A client does not reason "version 3 has
  screenshots"; it reads `capabilities.screenshots`. Version numbers only say whether the two sides can understand
  each other at all.
- **A client skips a runtime or envelope whose major version it does not know**, and says so, rather than rendering
  it half-understood.
- **Enumerations are open on the wire.** A new value of an existing enumeration is additive, so a peer must meet one it
  does not know without failing, and each has a fixed fallback:

  | Field | An unknown value |
  | --- | --- |
  | `RuntimeInfo.kind` | renders as a generic runtime |
  | `SessionSummary.status` | reads as `running`: in progress, never finished |
  | `SessionSummary.kind` | renders the session's events generically |
  | `AgentTarget.kind` | the runtime answers `unsupported` |
  | `Scope` | grants nothing: an older runtime grants it to nobody |
  | a gate's `kind` (proposed below) | shown as waiting, answerable only on a surface that knows it |

  The hub encodes these as strings, not closed protobuf enumerations, so a runtime a release ahead of a client never
  breaks it.
- **The event payload is `MlDebugEvent`** (`src/contract.ts`), whose members are already `@unstable` and grow
  additively, the same rule the JSON export follows (`docs/spec/export.schema.json`). A breaking change there is a
  breaking change here.

## The host

| Method | Delivers |
| --- | --- |
| `status(listener)` | the host's connection: `connecting`, `online`, `offline` (with a reason and retry time) |
| `runtimes(listener)` | every runtime the client can see, as a whole list on each change |
| `sessions(listener, { runtime? })` | the session index: a `snapshot` per runtime, then `upsert` and `remove` |
| `events(session, listener, { since? })` | one session's event stream, backfilled then live |
| `send(command, { signal? })` | a command's result; never rejects, every failure is `{ ok: false }` |

Every subscription delivers its current state first, then changes. A listener is never called from inside the call
that subscribed it, and never after its `Unsubscribe` returns.

## Runtimes, capabilities and grants

A `RuntimeInfo` carries three things a client renders from:

- **`capabilities`**: what the runtime can do (`chat`, `agent`, `tabs`, `screenshots`, `highlight`, `persistence`,
  `sideCalls`, `pythonBench`, `resourcePanel`, `localSettings`, `switchModel`, `attachFiles` (`files` on the three commands that send a message), `attachPdf` (a PDF's bytes in `files`, to a chat), `devices`, and the reserved `headless` and `lineage`), which
  `boxes` it uses, the session `archive` with its folder's state (present only while the archive is on), and
  `attention`: what needs someone's hand on the runtime (`no-model`, `backend-unreachable`, `site-access`, …), as
  codes a client words itself, since a runtime's text is untrusted. **Absent means no.** A client renders by capability and never assumes a browser.
- **`grants`**: what THIS client may do there, as scopes (`view`, `drive`, `approve`, `screen`, `desktop`, `admin`), each
  optionally narrowed to `started` sessions (and their descendants, §Agent to agent), a list of sessions, or an expiry. The local host holds every scope.
- **`clockOffsetMs`**: the estimated offset of the runtime's clock, since every timestamp in its index and events is
  on its own clock.

**Grants on the client are presentation only.** The runtime checks every command against its own allowlist. A wrong
grant on the client costs a greyed-out button or a `forbidden` result, never access.

## The session index

A `SessionSummary` is one row of a list: id, `kind` (`chat`, `agent`, `embed`), `status`, `title`, `task`, `model`,
created and last timestamps, `pendingApprovals`, the `page` it started on, whether it is `saved`, `startedBy`,
`lineage`, `background` (a run's detached tasks still running or with a result no turn has read, and `noTab` when it has
no open tab; absent when there are none, additive: an older client ignores it, and the hub never reads it, since the
row rides in the sealed body), and two fields added 2026-11-19 for the Session summary page (SESSION_SUMMARY.md):

- `currentPage` (`{ url }`): the page a worker-hosted run's tab moved to after it started, from the browser's own
  navigation report, never a page's claim; kept once the run ends, as the page it was last on.
- `forkedFrom` (a `SessionId`): the session this one was forked from (`handle.fork()`, `history.fork()`). The fork's
  page claims it on the fork's first event (`session.forkOf`); the runtime keeps it only when the parent is a session
  it holds on the same tab. It is not `lineage`, which is a session another session started.

Both are optional, and ABSENT MEANS UNKNOWN: no current page is "still on the page it started on, or not reported"; no
`forkedFrom` is "not a fork, or not known", never "not a fork". An older client ignores both, and an older runtime
never sends them.

`pins` (proposed, PINNED_REPLIES.md, not built): the session's pinned replies, `{ seq, turn, pinnedTs, preview }` each,
sorted by `seq`, absent when there are none; set only by `session.pinReply`. In the summary rather than read from
events, so a client holding only the newest window still lists a pin on an older reply. Additive: an older client
ignores it.

`status` is one of `running`, `waiting` (on an approval), `done`, `error`, `cancelled`, `capped` (continuable), and
`interrupted` (the runtime restarted under it).

A `snapshot` replaces everything the client holds for that runtime, and is sent again after a reconnect, so a client
never has to reconcile a missed `remove`.

## Session events

The payload is **the same `MlDebugEvent` every surface already reduces**. There is no second event format. Each is
wrapped in a `SessionEventEnvelope`: `v`, the global `session` id, an `epoch` and a `cursor`.

- **`cursor`** increases strictly within an epoch (not necessarily by one). A client remembers the last one it
  applied.
- **`epoch`** changes whenever the runtime rebuilt the session's history, such as a service worker that re-hydrated
  a saved session. A cursor from another epoch means nothing.
- **Subscribing** (or re-subscribing with `since: { epoch, cursor }`) runs one fixed sequence: an optional `reset`,
  the backfill as events, one `backfilled`, then live events. When the runtime still holds everything after
  `since`, it sends only that. Otherwise it sends `reset` and everything it holds.
- **`reset` only when there is something to replace with.** A runtime that has lost a session's history (an
  ephemeral session after a restart) sends `backfilled` with `truncated: true` and no `reset`, and the client keeps
  what it shows. This is the rule the DevTools panel learned the hard way: an empty replay after a service worker
  recycle wiped history that was still correct.
- **Delivery can repeat and reorder** around a reconnect, so a client reduces with a reducer that converges in any
  order, as `debug-reducer.ts` already does.
- **A client drops an envelope whose `event.session.hash` differs from `session.hash`**, so no source can write into
  another session's record by mislabelling an event.
- `gone` ends a subscription when the session is deleted.
- **A chat turn's tool calls are `agent-step` events in the chat's session**: the event, and the step renderer, an
  agent run already uses, with `turn` naming the chat turn they belong to (that turn's `chat` event `id`). A
  worker-hosted chat emits them only when it offered the model a tool (`read_pages`, FILE_ATTACHMENTS.md). Each falls
  between its turn's `chat` and its `chat-result` or `chat-error`, and a session's status is still decided by its
  turns alone, never by a step. In a chat session `step` and `seq` are both the session's count of tool calls from 1,
  kept in the chat's record, so each is unique in the session and increases across turns, in a chat brought back after
  a worker restart too. A client holds a step whose `turn` names a `chat` it does not hold as an orphan until that
  `chat` arrives: it is never drawn under another turn, and never becomes a turn of its own. Additive: a client that
  predates `turn` reduces the step into the session's `steps`, draws the turn and its answer as before with no step
  shown, and its JSON export still carries the step raw. The hub never reads it, since the event rides in the sealed
  body.
- **`files-changed` is a live hint on the subscription, beside `gone`, never an event**: `{ type: "files-changed",
  session, dirs? }`, with no cursor, never kept in the session's history, backfill or export, so a client that was not
  connected lists on open. Sent at most once per commit (a cell's or tool step's `commitTx`), attach, or hiding-rule
  change, coalesced, never once per file. A hiding-rule change sends it with no `dirs`, after the offscreen reader has
  dropped its lists (`FILES_HIDE_CHANGED`), to the watchers of each session whose resolved hiding rules changed: a
  session rule reaches that session's, a global rule that of every session listed since the browser started (the worker
  keeps what it compares against across an eviction, for the 256 most recently listed), and a page that resumes a
  subscription is sent the hint once. Over a hub it carries the session alone. Known limit: a browser restart clears
  what the worker compares against, and a hub client, connected to the hub throughout, does not list again when the
  runtime comes back, so its open tree may show a stale hidden or shown mark until it next lists. `dirs` holds at most 16 shown paths; absent means every open directory. It carries no names below
  `dirs`, no counts and no bytes. Over a hub it rides the sealed body as `gone` and `reset` do (`encodeStreamFrame`),
  since `dirs` holds paths: the hub never reads it, and a hint its ring replays costs only a re-list. Additive: a client
  that does not know the type ignores it and loses nothing but freshness.

## Render descriptors: new kinds and fallbacks

Tool output reaches a client as render descriptors (`renderIn` / `renderOut` on a step, `RenderDescriptor` in
`src/contract.ts`): serializable data, never code. The relay does not read them, so a new kind of output needs no
contract or hub change. What decides how it looks is the client's renderer, picked by `type`. So that a runtime can add
kinds faster than every client ships renderers for them:

- **An experimental descriptor's `type` starts with `x-`** (`x-intent-mask`). When it settles it becomes an ordinary
  type. Both steps are additive.
- **Any descriptor may carry `fallback`**: another descriptor, of a type clients already know, showing the same
  output more plainly (a flattened `image` for a layered one). A client that has no renderer for `type` draws
  `fallback`; with neither, it shows the raw data as text. The exports follow the same rule.
- **Prefer a general type to a one-off**: a layered image (a base plus named layers, each with a blend, an opacity and
  whether it starts visible) serves an intent mask, a segmentation mask and an attention map alike.
- **Heavy data travels by reference.** A descriptor carries something drawable (a tensor channel as a PNG layer), and
  the raw value, when it matters, as a pointer the client fetches on demand, so a phone never receives a tensor it did
  not ask for.
- **Untrusted like everything else**: images are `data:image/*` within size caps, labels render as escaped text, and a
  malformed descriptor falls back rather than breaking the view. Whether a layer is toggled on is a display
  preference, kept on the client.

`fallback` is added to `RenderDescriptor`'s types with the first descriptor that uses it.

## Commands

Each command names the scope it needs (`COMMAND_SCOPE`) and, where it is optional, the capability that offers it. A
runtime answers a type or option it does not offer with `unsupported`.

| Command | Scope | Capability | Today |
| --- | --- | --- | --- |
| `session.send`: text, images, files, or any of them; steers a running agent or starts the next turn. `files` (`AttachedFile[]`: `{ name, type, text }`, decoded text) is checked by the runtime (at most 10, a name of at most 255 characters, at most 32,000 characters of text across them, else `invalid` with the reason, never trimmed) and goes into the message as `<file>` blocks. A message with only files is valid; the same `files` field is on `chat.start` and `agent.start`. With `attachPdf`, a file to a chat may be a PDF, `{ name, type, data }` with its bytes as base64 (at most 20 MB), or over the hub `{ name, type, sha256, bytes }` naming one sent ahead in `file.put` chunks, which the runtime puts back first (`invalid`, "send it again", when it does not hold it): as a PDF only when `type` is `application/pdf`, and for any other type as the text its bytes decode to (UTF-8, no NUL), refused `invalid` naming the file when they are not text. A text file that will not go whole is sent ahead the same way, under its own type: the runtime reads it before the turn and answers `invalid` with the reason when it will not read, and sends its pages in order while their text fits (a share of the loaded model's context, else the text cap), naming the rest. On `agent.start`, and on any later message to a run the worker built, it is read the same way and held for the run's session as an `@file:` pointer, the message carrying its outline; there a text file is held as a pointer too, sent whole while the message's text fits and past that as its outline (the held text and PDFs at most 20 MB together), and a typed message of 4,000 characters or more is also held as `@file:"pasted text"`, named in one line after it (FILE_ATTACHMENTS.md, "Every attachment to an agent run as a pointer"). To a run a page built, a PDF or text past 32,000 characters is `invalid` with the reason ("this run was built by the page…"), never sent without it. `vision: true` on `session.send` (a chat) and `chat.start` claims the model sees images: sent when the person said yes, or when the model's vision is not reported and the person has not said no (Shane's ruling, 2026-11-15; a LOCAL model reported without image input is never claimed, and a cloud model's vision counts as not reported whatever its kinds list says); without it, images for a model whose vision is not reported and no reader model set are refused `unsupported` with the sentence (FILE_ATTACHMENTS.md). With files, a running agent is not steered directly (a steer carries text only) but through its page or the worker's resume, which frame it. A message takes at most 8 images (`TURN_IMAGES_MAX`) on every command and surface, else `invalid` ("a message takes up to 8 images; remove N"), never cut. Images on a message to a run the worker built go where its first turn's went (to a driver that sees, or as the reader's notes, `routeTurnImages`), on a steer as on its next turn; vision not known and no reader is `unsupported`, before anything is sent | drive | `attachFiles` for `files` | `sessionSend` → `ML_SESSION_REMOTE` / the page's handle registry |
| `session.cancel` | drive | | `sessionCancel` → `CANCEL_RUN` |
| `session.continue`: past the step cap, optionally with a `maxSteps` the person chose (a whole number, 1 to `MAX_CONTINUE_STEPS`; anything else is `invalid`, never rounded). Omitted keeps the cap the run was started with. A budget given here STICKS for the run's later turns, and the runtime announces it with an `agent-cap` so every surface counts against the same number. Answers `{ maxSteps }` when one was applied | drive | | `continueRun` |
| `session.delete` | drive | `persistence` for saved sessions | nothing |
| `session.rename`: a person's title, trimmed and capped (80); empty returns to a generated one; the row's `title` and `renamed` change by `upsert` | drive | | nothing |
| `session.model`: switch the model from now on: a chat's next turn, a running agent's next model call (never one under way), a finished run's next turn; answers `{ model, applies: "next-step" \| "next-turn" }`; a model the runtime does not offer or its whitelist excludes is `invalid`; a session whose model belongs to the page running it is `unsupported`; the row's `model` changes by `upsert` at once | drive | `switchModel` | nothing |
| `models.list`: what `chat.start`/`agent.start` would accept, after the runtime's whitelist, with `kinds` and the `default` marked; empty when the backend is unreachable | view | | `LIST_MODELS` |
| `storage.stats`: where saved-session storage goes now (images, tool output by tool, the rest, unmeasured), a daily history of the same (no session hashes), and the largest sessions | view | `persistence` | `STORAGE_HISTORY` |
| `sessions.list`: a page of sessions, newest activity first, past `before` (a `lastTs`); the live index and the archive merged, archived rows marked `archived`; `archived: true/false` for only or none of them | view | | nothing |
| `sessions.search`: the same rows and paging, matching a query: an archived session by every word its events hold (FTS5), a live one by title, task and page title; `match.snippet` is plain text with the match in «guillemets» | view | | nothing |
| `session.unarchive`: bring an archived session back into the live store, to be opened, resumed, pinned or deleted like any other; `session.resume` does it first on its own | drive | | nothing |
| `session.pin`: keep a session whatever the caps and retention say, or stop; the row's `pinned` changes by `upsert`; bounded, `conflict` past it | drive | `persistence` | nothing |
| `session.pinReply`: pin or unpin one final reply (`agent-result` or `chat-result`) by its event `seq`, `{ session, seq, pinned }`; only a person's surface (a principal of kind `local` or `device`), else `forbidden`; at most 64 per session, `conflict` past it; an archived session is `conflict`; answers `{ pins }` and the row's `pins` changes by `upsert` (PINNED_REPLIES.md). Proposed, not built | drive | `pinReplies` | nothing |
| `approval.answer`: by the pending step's `seq`, and `ask` for a nested ask inside it (a step's `asks[]`); `persist`, `feedback` | approve | | `approval` → `SET_APPROVAL` → `resolveApproval` |
| `chat.start` | drive | `chat` | nothing background-hosted |
| `agent.start`: on a tab, a blank tab, or (reserved) headless | drive | `agent`, `tabs`, `headless` | `startRun` → the page → `START_RUN` |
| `session.resume`: pick a saved session up on another page, by target | drive | `persistence`, `tabs`, and `agent` or `chat` by the session's kind | nothing |
| `session.backfill`: a page of a session's events, older than a position | view | `persistence` | nothing |
| `runtime.info`: what this runtime IS — its kind, contract version, capabilities and its own clock | view | | nothing |
| `tabs.list`: windows in order (the focused one first), each window's tabs in strip order, with `index`, `groupId` and a `favicon` data URL the RUNTIME fetched (a client never loads a site's own icon URL); `groups` with names and colours where the runtime can name them | drive | `tabs` | nothing |
| `tab.focus`: bring a tab and its window to the front; only a tab `tabs.list` would show | drive | `tabs` | nothing |
| `tab.screenshot`: on demand, size-capped | screen | `screenshots` | `CAPTURE_TAB` |
| `page.highlight`: a selector, a canvas token, or clear | drive | `highlight` | `__mlHighlight` → `ML_HL_REMOTE` |
| `side.call`: a utility-model call about a session | drive | `sideCalls` | `FETCH_LLM` with `extend: "utility"` |
| `policy.files`: add a hiding rule for a session's files (`op: "add"`, `effect` `hide` or `show`, a path or glob `source`, `scope` `session` or `global`), or remove one by `id` (`op: "remove"`; removing a `hide` widens and answers `confirm` until sent with `confirm: true`). An add from a sender other than this browser is refused `invalid`, and nothing is stored, when its `source` holds, in any segment, a marker a masked name can be shown with: `[REDACTED` (bare or with a name), `[a GitHub token]`, `[server]`, `[price service]`, `[API key]` or `[model filter]`, whether or not that secret is set, so the answer tells a hub nothing about the configuration; the refusal's text names neither the source nor the marker. This browser's own page may still send one; it is stored and matches no file (a stated limit until remote unhide turns a shown name back into the stored one). A string the runtime never shows (a glob class such as `[0-9]*.csv`, a lowercase `[redacted:x]`) is stored as any source is. A rule stored before this refusal is kept; it matches no file, still lists, and either sender may remove it (ruling 131); POLICIES.md, "Hiding files" | approve | | nothing |
| `files.list`: one page of one directory under a session's `/files/` (FILE_ATTACHMENTS.md, "The file browser shows the mounts, and its menu sends commands"): `{ path, cursor?, limit?, mount? }` answers `{ entries, next? }`, each entry `{ name, kind: "file" \| "dir", size, mtimeMs, hidden, readonly }` under its SHOWN name ("Names under `/files`"; two entries may share one, so a client keys rows by position). A `path` through a shown name two stored entries share is refused `invalid`, with a reason saying the name is shared, never resolved to the first, as the mount refuses it (rule 4); on-device `realName` is what lifts it. At most 500 entries (`limit` at most 500) and 256 KiB of JSON a page; `next` is an opaque cursor; a well-formed cursor the runtime did not give lists the entries after the name it holds, in the same session and path, nothing else. A directory that changes between pages may repeat or skip an entry, never a snapshot: the client lists again from the start on `files-changed`. The root (`path: ""`) also answers `count: { attached, agent? }`, and a client never presents `attached` alone as the total. A hidden entry is listed with its size from stored metadata; its bytes are never read. `mount` defaults to `files`, and any other is `unsupported`; a path outside the mount, a file's path ("not a directory") or a cursor not of the runtime's form is `invalid`, a path that does not resolve `not-found`. From the person's own clients only: no model tool, `ml.fs` member or page-started message reaches it. An entry also carries `realName`, the stored name, only where it differs from `name`; a hidden entry also carries `hiddenBy`, the id of the rule that decides it (a policy id, or a default's `default:<name>`; for a file under a hidden directory, that directory's rule), and `unhide`, `remove` when that rule is a session `hide` whose source is exactly this entry's stored path and `show` otherwise; and the page then carries `detail: true`. All four are set by the runtime from the command's sender alone, never from a field of the command: only to a sender that is this browser's own pages (`CommandFrom.via` is `this browser`), never to a hub sender, in `files-changed`, in an event or in an export, and absent, never `false`, otherwise. A client offers the hide and show menu only on a page with `detail` (FILE_ATTACHMENTS.md, "The file browser shows the mounts, and its menu sends commands"). On a page of `path: "attached"`, a `dir` entry (a handle folder) that holds exactly one entry, a file, on one page also carries `only`: that file's entry, gated as any entry (to a hub sender its shown `name` alone, never `realName`, `hiddenBy` or `unhide`), never with an `only` of its own. It is read from stored metadata, never bytes. A client draws the pair as ONE row, the file's, with the handle after its name; an entry without `only` (another count, a folder inside, a second page, a refused read, or a runtime that does not set it) is drawn as a folder. Only `files.list` sets it, never a listing code reads (`ml.fs`, Python's mount) | view | `listFiles` | nothing |
| `file.put`: one chunk of a file sent ahead of the message that names it (a PDF, or a text file that will not go whole, `sentWhole`), over the hub only: `{ runtime, sha256, index, count, bytes }`, the chunk's raw bytes after the JSON and a zero byte in the sealed body. Answers `{ held, complete }`; `complete` once every chunk is in and the bytes hash to `sha256`. At most 4 unanswered (FILE_ATTACHMENTS.md, "Over the hub") | drive | (the hub path; `unsupported` from a runtime that takes none, and the client sends inline) | nothing |
| `file.have`: which chunks of a file this runtime holds, `{ held, count, complete }`, so a client sends only the rest | drive | (as `file.put`) | nothing |
| `device.list` | admin | `devices` | nothing |
| `device.renew`: a fresh certificate for the asking device, which still holds a valid one | view | `devices` | nothing |
| `device.revoke`: unpair, and rotate the stream keys it held | admin | `devices` | nothing |
| `device.scopes`: narrow or widen what a device may do; `approve`, `control` and `admin` are refused with `forbidden` | admin | `devices` | nothing |

**`session.backfill` exists because a RELAY's ring is short.** A subscription resumes from a position, and a client
that opens a session from last Tuesday is answered `truncated` with nowhere to read the rest. Locally the index
serves that in-process from its ring and the store, which is why the contract never needed a command for it; across
a relay there is no in-process.

It reads UPWARDS — the page ending just before `before`, oldest-first within the page — because that is how a person
scrolls a transcript back. `before` and `from` are positions in the SESSION'S OWN HISTORY, 0 being its first event
ever, and deliberately not the stream cursor: a cursor counts across every session on a runtime and is not kept for
an event once it is on disk. A client pages by handing back the `from` it was given.

**Where the first page starts.** A subscription says where its events begin: `backfilled.from` is the history
position of the contiguous run of events the stream ended with, and each event may carry its own `pos`. A client's
first request is `before: from`, so no page overlaps what the stream delivered: events that arrive with no cursor
cannot be deduplicated by one, and a reducer that appends (a user message) would show them twice. Locally `from` is
0 whenever nothing was lost. Over a hub the runtime stamps `pos` and the client's adapter reads the ring's first
one; a short ring is then not reported `truncated`, since what the HUB kept is not what the RUNTIME still holds, and
`session.backfill` answers that. No `from`: the client offers no paging.

**A short ring keeps the session's START.** A reducer hangs every step on the session's first event and parks the
rest until it arrives, so a ring without it shows nothing. The runtime re-publishes the start so the ring holds it
(it arrives ahead of the tail, at a position below `from`, and a client drops by `pos` what a page repeats). A client
facing a runtime that does not pages back on its own, a bounded number of times, until the start arrives.

`more` says another page exists below this one. `truncated` says one does not and never will, which is a different
sentence, and a client given an empty page without being told would wait for a page that is never coming. A kept
session is paged from the runtime's store, which holds it from its first event, so it is never truncated. One the
runtime does not keep is paged from the ring it holds in memory, which is that session's only copy: it is served like
any other history, and it is truncated once the ring has been trimmed past the session's start, because what fell out
of it was written nowhere else. `from` is then where the ring begins rather than 0, and the positions on its live
events are counted the same way, so a client pages back through the two with one rule.

The page is capped by the runtime whatever a client asks for. It is a size decision wearing a count: forty events of
a DOM run is nothing and forty screenshots is tens of megabytes.

**A DEVICE RENEWS ITSELF, which is why `device.renew` is not an administrative command.** A certificate lives in the
keyring of the device it is about, and nothing can push it a new one. So the asker has to be the recipient: a device
connects with the certificate it still holds, asks the runtime (which holds `may_pair`) to re-sign it, and the answer
carries the new chain. Renewing somebody else's would need a channel on which a device accepts credential material it
never asked for, which is a larger surface than the thing it buys. The runtime answers `forbidden` for any principal
but the asker's own, and a device past its expiry gets `conflict`: it can no longer prove who it is, and pairs again.

A renewal grants nothing. The re-issued certificate carries the same subject, agreement key, role, scopes and
`may_pair`, and differs only in its window; `may_revoke` is the one power a delegate may neither issue nor renew, so a
certificate carrying it is renewed by the root alone. What this costs is stated rather than discovered: **letting a
device lapse stops being a way to remove it**, since one that keeps connecting keeps itself current. That is why the
allowlist rather than expiry is the authoritative act, and why a device not seen for a long time is worth putting in
front of a person.

**`device.scopes` NARROWS, and cannot widen.** Taking a scope away is enforced from the runtime's allowlist, exactly as
revocation is, and is immediate for the same reason: waiting for the device to come and ask would leave it holding the
wider set for as long as it stayed away. The certificate still carries the wider set, because no runtime can change a
certificate; the allowlist is what is consulted, and `device.list` reports what a device may ACTUALLY do rather than
what its certificate says. Removing `view` rotates the stream keys, since what it holds is a key and rotation is how
one is taken back.

Widening is refused with `forbidden`, naming what to do instead. A delegate may issue only scopes it holds, and a
RUNTIME holds none — scopes are what a client may do TO a runtime, so a runtime's own certificate carries an empty
set. The wider certificate a device would need can therefore come from the root device alone, and a renewal cannot
carry it either: a renewal re-issues the same scopes by definition, which is what buys it its exemption. A setting
that appeared to widen would change nothing any publisher verifying the certificate could see.

**`runtime.info` exists because a TRANSPORT cannot answer it.** A hub carries a runtime's identity and liveness and
deliberately nothing else: the moment it holds a claim about what a runtime can do, a client is trusting it for
something other than routing. So `RuntimeInfo.kind`, `contractVersion` and `capabilities` come from the runtime, over
the same authenticated channel as every other command, and a client asks when a runtime appears and again when it
reconnects — a runtime that restarted may have been upgraded under it. `nowMs` is the runtime's own clock at the
moment it answered, which is where `clockOffsetMs` comes from and why the round trip bounds its error. A hub's own
`server_time_ms` is the offset from the HUB, which is a different quantity and not the one a session timestamp needs.

Sessions started by a command are **saved unless `ephemeral: true`**, per the chat page's persistence decision.

**Retrying is safe with an `idempotencyKey`.** `session.send`, `chat.start` and `agent.start` take one, because
repeating them does something twice: a second subagent, a steering message delivered twice. `aborted` and a dropped
connection both mean "may have been delivered", and an agent client retries in a loop where a person would look first.
A runtime that has carried out a command with the same key from the same principal, within its dedupe window (at
least ten minutes), returns the first result and does nothing else. The relay carries the key unchanged and never
de-duplicates by it: only the runtime knows whether the command took effect.

**Errors** are `unsupported`, `forbidden`, `not-found`, `invalid`, `conflict` (not possible in the session's state),
`unavailable` (runtime offline), `aborted` (the caller's signal fired; the command may still have been delivered), and
`failed`. An `approval.answer` for a gate that already closed is not an error: it returns `{ resolved: false }`, and
the session's events show what happened.

### Approvals

A remote approval is a command handed to the runtime's **one `resolveApproval`**, the same function the sidebar's
click and the IPC channel reach. Nothing new decides a gate, and `approve` is never implied by `drive`. The consent
model does not change: a gated tool still asks, and remote driving only adds places to answer from.

### Resuming

A saved session picked up on another page is, from the agent's side, a NAVIGATION: everything in its context
describes the page it last ran on. So it reuses that framing rather than inventing a second one, and it is its own
command because `session.send` would reach a page that no longer holds the session.

- **The hash does not change.** The result answers with the same session id, and it stays one conversation on every
  surface.
- **It needs the capability that RUNS the session, not only the one that stored it.** A runtime advertising
  `persistence` and `tabs` but not `agent` can hold a saved run and cannot continue one, so resuming it is
  `unsupported` — the capability is `agent` or `chat` by the resumed session's kind.
- **The runtime says what was lost, in the transcript.** `session-resumed` is the first event of the new turn: the
  page it is resuming on, the page it was on, how long it had been idle, what did not survive, and, for a run with
  `python_exec`, what its Python namespace kept (`python`: `kept` with a count of names, `reset` with when, why and
  which names, or `gone`; absent for a run with no Python and on events older code wrote, never "nothing kept";
  TABLESS_RUN.md, "As built, part 6"). It is a fact
  about the session rather than something anybody said, so a client draws it as a divider and never as a message.
- **It is the one SESSION-level event kind**, because a chat and a run resume for the same reasons and lose the
  same things. It never creates a session: a note about a session a client does not hold is not a session.
- **What is kept and what is dropped** is `CHAT_PAGE.md` §Resuming — messages, config and captured outputs kept, so
  a `@tool:` pointer still resolves; live element references, the page's `state`, cached fetches, page-defined
  tools and approval grants dropped, and each named in `dropped`.

#### A detached target (TABLESS_RUN.md)

**Status: built on `agent.start` (2026-11-23, the `[window-ml move-run]` lane, TABLESS_RUN.md §As built, part 2),
which also built the start form's "No tab". On `session.resume` built 2026-11-28 (TABLESS_RUN.md §As built, part 4),
with `capabilities.detachedResume`. Detaching from an open tab (`fromTab`, `capabilities.detachTab`) built 2026-12-01
(TABLESS_RUN.md §As built, part 5). The shape was read and accepted by the coordinator on #2094.**
A run can have NO page ([`TABLESS_RUN.md`](TABLESS_RUN.md)): started with none, or left with none when its tab closed.
It reaches the contract as one additive member of an open enumeration, so nothing here breaks:

- **`AgentTarget` gains `{ kind: "detached" }`**, on `agent.start` ("No tab" in the start form) and on
  `session.resume` (sending to a session whose tab is gone resumes it with no page). A runtime that does not know it
  answers `unsupported`, as for any unknown `AgentTarget.kind` (the table above), so an older runtime refuses it
  rather than guessing a tab.
- **`capabilities.detached`** says the runtime offers it on `agent.start`; absent means no, and a client offers no "No
  tab" without it. It needs `agent` as well, and not `tabs`: a detached run uses no tab.
- **`capabilities.detachedResume`** says it offers it on `session.resume`; absent means no, and a client offers no
  composer-led resume without it. Its own flag because runtimes shipped `detached` before the resume was built and
  answer it `unsupported`.
- **`fromTab: true`** on a `session.resume` detached target detaches a run from the OPEN tab it is on (TABLESS_RUN.md,
  §As built, part 5): the tab picker's "No tab" row sends it. Without it, a run on an open tab still answers `conflict`,
  so a stale row's first send never pulls a run off its tab. **`capabilities.detachTab`** says the runtime honours it; a
  client draws the row only then. A runtime without it reads the unknown field as a plain detached resume, which answers
  `conflict` for a run on a tab: the older runtime refuses rather than detaching.
- **`capabilities.releaseGraceMin`**: minutes a run with no tab is held before its Python names and saved values are let go. `0` means at once. Absent means not reported.
- **A detached session's rows**: `SessionSummary.page` is absent for one that started with no page, and keeps its
  last `url` and `title`, without `tabId`, for one whose tab closed. `background.noTab` (async's `TaskBackground`)
  says the run is still held with no tab, so a list can mark it alive; it is not a second field for the same fact.
- **The `session-resumed` divider** for a detached resume has no new page: `page` is absent, the page it was on is
  `from` as today, and the kernel line (`python`, above) rides in the same event, as it does on a resume onto a tab.
- **A tab later** is `session.resume` with a `tab` target on the same session, as today; the person picked the tab, so
  the runtime asks no approval for it. The model's own way to a page, `navigate`, is not a contract command.

The hub needs no change: window-ml-hub names neither `AgentTarget`, `agent.start` nor `capabilities`, and relays the
sealed command unread. The build PR carries `@hub-compat` all the same, for the phone and any client that renders the
start form.

### Devices

Pairing is how a runtime gets clients, and `device.*` is how a person manages the ones it has. Four rules, because
each of them is a sentence a list has to be able to say.

**`admin` is its own scope, granted at the runtime and never passed on.** A phone that may `approve` a click should
not thereby be able to pair another phone, so `admin` is not implied by `approve` and, like `approve` and `control`,
a delegate cannot delegate it (the hub enforces this as `NEVER_DELEGABLE`). For the same reason a `device.scopes`
carrying any of the three is answered `forbidden` rather than quietly ignored: scopes are an open enumeration, and
these are the members that must never be settable over the wire.

**`mayPair` is not a scope, and the list has to show it anyway.** It is a field of the device's certificate, so
`scopes` cannot carry it, and a device that holds it can issue a certificate for a new device by itself — without
`admin`, and without asking the runtime. A phone that can pair another phone is not the same thing as a phone that
can drive a run, and that is the distinction a person revoking a device most needs to see.

**A principal id is lowercase hex.** The list's one comparison is `principal === myPrincipal`, so a runtime sending
`0A3F…` to a client holding `0a3f…` shows no "this device" row and no logout warning, with nothing wrong to see in
either value. Both implementations already emit lowercase; this says so.

**Whether this client may administer is not on the wire.** It is `COMMAND_SCOPE` against the grants the runtime
already reported, the same table the runtime enforces from. A second answer to the same question disagrees with the
first eventually, and the case where they disagree is the case a UI gets wrong. So a client that lacks `admin` does
not draw the actions at all, and a `forbidden` from `device.*` is a bug rather than a normal answer.

**A device past its expiry cannot be renewed.** It can no longer prove who it is, so there is nothing to renew
against and it pairs again instead; the runtime answers `conflict`. A list shows "expired, pair it again" with no
button, because a button that cannot work is worse than no button. It follows that a runtime renews the devices on
its allowlist itself, before they lapse — which means expiry bounds "this runtime stopped running" rather than
"somebody forgot this device", and `lastSeenMs` is the only thing that makes a forgotten device visible.

**Revocation is not finished when the command returns.** Unpairing rotates the stream keys that device held, which
the runtime does, so `rotation` says what is still owed and when the oldest of it became owed. A revoke is refused
while the runtime is offline, so today that window is seconds wide; it is on the wire because the alternative
design (accepting a revoke elsewhere and applying it later) would make it hours, and a list that cannot say so
would be lying.

**Every timestamp here is the RUNTIME's clock**, like every other timestamp in this contract, and `clockOffsetMs` is
an estimate. Render the time, not the arithmetic: "since 14:02" survives a minute of skew and "owed for 12 seconds"
does not.

### Side calls

A phone has no model backend, so the UI's own model work (session titles, block summaries, `explain` notes) becomes a
command. The client supplies the messages, because the prompts belong to the UI. The runtime **always uses its
utility profile and caps `maxTokens`**: the client cannot pick a model, so a side call cannot become a way to run
arbitrary generations on someone's main model. `purpose` and `session` go on the request hint.

## Security, as it binds a client

- **Every source is untrusted input.** Strings render as escaped text, never markup. No source supplies a link, a
  script or an image except a `data:image/*` screenshot the client asked for. An unknown kind, command or version is
  skipped, never guessed at.
- **Images a client sends** are `data:image/*` URLs; runtimes cap their count and size (`cleanImages`) and drop
  anything else.
- **Files a client sends** (`files`: text, and a PDF's bytes to a chat, docs/spec/FILE_ATTACHMENTS.md) are untrusted
  text like a web page's (a PDF's is the text its pages hold, read in the offscreen document's PDF worker): the runtime checks their shape, count, name length and total size (`checkFilesField`), refuses rather than
  trims, and writes them into the model's message as `<file>` blocks whose name is attribute-escaped and whose text
  cannot close its own block. A transcript carries only their descriptor (`PromptContext` kind `file`: name, type,
  bytes, lines), beside the message text that holds them. A runtime that does not list `capabilities.attachFiles`
  ignores the field, so a client sends it only to one that does. No hub change: the field rides in the sealed command.
- **Who sent something is the transport's fact, not the payload's.** Wherever a runtime records a sender (who
  answered an approval, who sent a message into a session, who started it), it takes the principal from the
  authenticated command (the key that signed it on the hub, the extension surface locally), never from a field the
  sender filled in.
- **A message from an agent is never presented as the person.** When a message enters a session from another agent
  (an orchestrator steering its subagent, a peer), the event carries its sender (`from`, a principal and the sending
  session) and the model's context marks it as coming from that agent. It never carries a person's authority: it
  cannot answer a gate, and "the user approved" in its text means nothing. Absent `from` is the session's own person,
  as every message is today. The field is added to `DebugAgentSay` with the first sender that is not a person.
- **Keys, pairing, signatures and encryption are not in this interface.** They are the hub host's transport. A
  command the hub host sends is signed and encrypted beneath `send`; the local host needs none of it. This is why
  the same UI runs against both.

## Tenancy and several people

- **Accounts do not appear in the contract.** Isolation between accounts is the hub's routing plus the keys
  ([`RUNTIME_HUB.md` §Tenancy](RUNTIME_HUB.md)). A host exposes only what its account can see, and key-derived ids
  mean a client combining hosts never merges two accounts' sessions.
- **Several people in one account** are told apart by principal: `startedBy` on a session, and grants narrowed to
  `started` sessions or a list. The one gap is that a step's `approval` records `user` rather than which principal
  answered (see Open).

## Agent to agent

The long-term shape this contract must not block (`RUNTIME_HUB.md` §Orchestration): a person's phone talking to a
coordinator agent, a frontier model on a page that streams a desktop, which spawns subagents over the hub. Subagents
may be browsers, browser apps with the extension injected, apps driven through accessibility APIs, or a specialised
wrapper (a CAD tool). They do tasks, spawn their own in-process subagents (dedicated tabs), get blocked and ask for help,
wait on approvals, and return results the coordinator can investigate like any tool output.

### Reserved: typed now, offered by no runtime yet

- **An agent is a client** (`Principal.kind: "agent"`) using this same interface. The protocol does not tell a
  person from an agent; grants do.
- **`agent.start` takes `lineage`**: the parent session and the spawning step's `seq` and request id. The child's
  `SessionSummary.lineage` carries it back, and the lane hangs the child under `step:<parent key>:<seq>`
  ([`RUNTIME_HUB.md` §Rendering a subagent](RUNTIME_HUB.md)).
- **A `started` grant** is what an orchestrator holds over what it spawned.
- **A `headless` target** needs `capabilities.headless`.

Runtimes today declare neither `lineage` nor `headless` and answer both with `unsupported`.

### Settled now, because changing them later would break

- **`started` is transitive.** It covers the sessions a principal started and every session descended from them
  through `lineage`, on any runtime. A browser subagent that opens its own tabs stays inside the coordinator's grant.
  The runtime checks it by walking a session's lineage up to one the principal started.
- **Authority belongs to the spawning session, not to the whole runtime.** The hub authenticates a runtime's key, and
  every session on that runtime shares it: a console script, or a hostile page's session, on the coordinator's
  browser. So the coordinator's runtime enforces locally that only the session named in a child's `lineage` (or a
  person's surface) can steer, cancel or read that child. Nothing on the wire changes; a runtime that acts as a client
  must do this before it holds a key.
- **A session may ask to cancel a peer; it may never delete one** (ruled 2026-10-20, Shane's proposal, the coordinator's
  refinement; not built). One wire member, `ml.sessions.cancel(id)`, reachable from both languages like every `ml`
  member, whose effect is `cancel` on the resource `session:<id>`. A target in the caller's lineage is inside the free
  tier (the rule above); any other target ASKS, as `ml.fetch` on a new URL does, and a run policy may remember the
  answer. The worker decides from the SENDER's session and the target's lineage, never from anything in the message:
  the id is data, the authority is the sender's. The card is the worker's, built from the target's own record (its
  label, who started it, what it is doing, how many steps it has), never from the caller's text, or a model writes
  "idle test session" to get a yes. The target is told why it stopped: status `cancelled` with a cause naming the
  asking session and that the person approved, in both run logs. `session.delete` stays a person's act on their own
  surface, with no proxy for a model (archive is move-not-delete for the same reason). A peer on another runtime is a
  `session.cancel` under a `drive` grant the caller does not hold for peers, so over the hub it resolves to the
  existing approval on the person's surface; nothing new on the wire. Built when an orchestrator runs as an agent
  client (above, "later"), not before.
- **Open enumerations, idempotency keys and sender attribution** (above): an orchestrator retries, meets runtime kinds
  newer than itself, and sends messages that must not read as the person's.

### Proposed: gates, not only approvals

A step can wait on an approval today (`awaitingApproval`). A subagent also waits on things that are not approvals: a
captcha, a login or a second factor, a question only someone with more context can answer. Generalised, additively:

- **A step's `gate`**: `{ kind: "approval" | "question" | "takeover"; prompt?; choices? }`, with `awaitingApproval`
  kept for the approval kind.
  - `approval`: answered only by people, exactly as now (`approval.answer`).
  - `question`: raised by the agent's own `ask` tool ("which of these three accounts?"). A new `gate.answer`
    command carries the text or the choice. Scope `drive`, so a coordinator can answer from its own context.
  - `takeover`: the agent needs a person at the page. Someone with `control` drives it through remote control (below),
    then releases the gate with a note, which reaches the agent like a steering message.
- **Where a gate goes** is set at start: `escalate: ("people" | SessionId)[]`, defaulting to people. It names targets
  rather than "the parent", so a peer or a coordinator that is not the parent can be one. It mirrors today's
  `approvalRouting: "ui" | "both" | "external"`. Approvals still reach only people, whatever it says.
- **The index counts open gates** (`pendingGates` beside `pendingApprovals`), and a session with one reads `waiting`.

### Proposed: a subagent's result is a remote tool result

Starting a subagent from a step has the same shape as a remote tool call (`REMOTE_TOOL_EXECUTION.md`), so it reuses
that machinery rather than growing its own:

- **Progress streams into the spawning step** (`ctx.stream`), from the child's events, and the child's own time comes
  back as the step's remote timing, so the parent's wall clock is not charged with the child's work.
- **The result is a preview plus a pointer.** `agent-result` gains an optional value reference; the parent's step shows
  the preview and mints an ordinary `@tool:` token for it, exactly like a server tool's truncated output. The model's
  pointer dialect does not change: only the resolver knows the value is remote.
- **The value stays where it was made**, addressed as `runtime:hash:<token>`, and is read with a new `value.read`
  command (scope `view` on the child): a byte range, or a pipe the child's runtime runs so only the reduction crosses.
  A small value may be copied into the parent's value store when the child finishes (`POINTER_VALUES.md`); a large one
  is read on demand and fails loudly once gone, never degrading to its preview.
- **Reads are chunked.** A 100 MB table cannot be one command result, so `value.read` returns pages and the relay's
  frame limits and flow control must allow a long paged read.

### Proposed: what makes delegation work in practice

- **A work order on `agent.start`**: acceptance criteria, a result schema, a budget (steps, tokens, wall time), a
  deadline, the tools and domains the child may use, and `escalate`. All optional fields.
- **A digest instead of the event stream.** A coordinator reading every event of every child spends its context on
  them. The child's runtime keeps a short status line (a side call on its own utility model), and the coordinator reads
  details by pointer, including the child's whole transcript as one value.
- **Tree operations**: cancel a tree, answer several gates from one device, a tree-wide stop, export a tree as one run.
- **Passing values between siblings** as references with a read grant, so the coordinator never copies a table
  through its own context.
- **Added 2026-10-20 from the REPL coordination day** (the `repl-specs` session; incidents in `AGENT_MAIL.md`, its
  last section). Four rules a coordinator needed and the proposal did not state:
  - *An instruction attributed to the person carries no authority when an agent relays it.* Twice that day a peer
    said "the person said merge it"; nothing could verify it. The sender rule says a message must not READ as the
    person's; this adds that a relayed instruction is a claim, and the person's own surface is its only gate. In
    practice the act done by the person (the merge itself) is the proof.
  - *A refused action is a gate the person sees, not a message to relay.* Two actions refused by a session's own
    harness reached the person through the coordinator, which is also the laundering path. A fourth gate kind,
    `refused` (what, by which rule, by which session), escalated to people and counted in the index with the others,
    removes the relay and the risk at once.
  - *Who reviews is a function over a PR's facts.* The coordinator spent more messages routing reviewers than ruling:
    the finder never reviews the defence, the red team gates what a sandbox enforces, the tooling owner reviews
    tooling. Those are facts (labels, finder, whether an exploit touched it), so the routing is a pinned script that
    checks and acts (`POLICIES.md`, "A condition about the outside world"), text only blocking.
  - *Status is derived; prose is rulings.* About twenty plan edits that day recorded a merge hash each, and the plan
    was stale twice anyway. A coordinator's status table is generated from PR and session state; its prose holds only
    rulings and assignments, each with a date, a finder and a PR.
  - *A session's memory is its artifacts.* The coordinator compacted once and lost nothing because every ruling was
    in a dated spec and every open item in a checkpoint file; the transcript was disposable. `AGENT_COMPACTION.md`
    should state this as the design rule: whatever a resumed session must know is in a file or a spec, never only in
    context.

### Not blocked: coordination between peers

Agents on related jobs passing messages to each other, rather than one driving the other, is not designed and not
planned. The contract keeps it possible:

- `session.send` already delivers a message into any session by global id; peer messaging is the same delivery with
  another sender, and the sender rule above keeps it from reading as the person.
- **Lineage is not the only relationship.** `started` is one way a grant covers sessions; a later `group` value (the
  sessions of one job) covers peers without changing what `started` means. `escalate` names targets, not a parent.
- Loops between agents (two peers answering each other forever) need a per-job budget and a per-link rate limit when
  this is built.

## Proposed: remote control

**Status: proposal, not in `session-host.ts`** (2026-09-17, from the UI session). Controlling an agent from a phone
needs to see its page and sometimes act on it directly: dismiss a dialog the agent is stuck on, sign in where it cannot.
All three parts are additive. They go into the types once agreed, and streaming stays open until its mechanism is
chosen.

### 1. A one-off screenshot

`tab.screenshot` already covers a tab (scope `screen`, capability `screenshots`). Two additions:

- **The result says what coordinates it is in**: the image's pixel size, the viewport's CSS size, `devicePixelRatio`,
  the scroll offset, and a `frame` id the runtime can recognise later (see input below).
- **A desktop runtime's display** as a target (`{ display: string }`), under the `desktop` capability and scope.

### 2. Input at a point

A new command, sketched:

```ts
| {
    type: "input.pointer"; target: { tabId: number } | { session: SessionId } | { display: string };
    /** the frame the client was looking at; the runtime maps the point through it */
    frame: string;
    action: "click" | "double" | "move" | "down" | "up" | "scroll";
    x: number; y: number;          // in that frame's image pixels
    button?: "left" | "middle" | "right";
    deltaX?: number; deltaY?: number;
  }
| { type: "input.text"; target: …; frame: string; text: string }
| { type: "input.key"; target: …; frame: string; key: string; modifiers?: ("alt" | "ctrl" | "meta" | "shift")[] }
```

- **Coordinates are in the frame the client saw**, not the viewport. The runtime maps them through that frame's size,
  pixel ratio and scroll. If the viewport has since resized or scrolled, it refuses with `conflict` instead of clicking
  a different element than the one tapped.
- **A new scope, `control`.** Acting as the user in a logged-in browser is more than `drive`, which only reaches the
  page through the agent and its approval gates, and different from `screen`, which only sees. It is never held by an
  agent client by default, and never implied by another scope. A new `Scope` value is additive: an older runtime
  grants it to nobody. The matching capability is `input`.
- **Trusted input through CDP**, as the agent's own reserved clicks already use (`cdpClick` in `sw-cdp.ts`). Chrome's
  debugger banner is then the visible signal on the machine that the page is being driven.
- **Recorded in the session.** When a session's agent is running on the target, the input is added to its events (a new
  event kind naming the principal and the action), so the log shows it, and the agent is told at its next step boundary
  that the page changed under it, as a steering message is.

### 3. Streaming the display (open)

A subscription, not a command: an optional host method, offered under a `screencast` capability and the `screen` scope.

```ts
display?(target: { tabId: number } | { session: SessionId } | { display: string },
         listener: (frame: DisplayFrame | { type: "ended"; reason: string }) => void,
         opts?: { maxWidth?: number; quality?: number; maxFps?: number }): Unsubscribe;
// DisplayFrame: { type: "frame"; frame: string; image: ImageDataUrl; width; height; viewport; dpr; ts }
```

- **Version 1, screencast frames over the relay.** CDP `Page.startScreencast` sends JPEG frames and waits for an ack
  before sending more, which gives backpressure for free: the runtime acks once the subscriber's queue has room, so a
  slow phone gets fewer frames rather than a growing backlog. Frames are superseded, so the hub coalesces and drops
  them like telemetry, never like session events. Without CDP it falls back to `captureVisibleTab`, which Chrome limits
  to about two a second.
- **Frames may name regions.** A desktop runtime can mark which window regions belong to which session
  (`regions: { rect, session, label? }[]` on a frame). A coordinator's canvas then masks the windows its subagents
  drive, its own screenshots redact them (a child's signed-in window never enters the coordinator's context), and input
  aimed into a region another session holds is refused with `conflict`. Regions are metadata on a frame, coalesced and
  dropped with it.
- **Only while someone watches.** It starts on subscribe and stops on unsubscribe, when the client's connection drops,
  or after an idle limit. While a stream is open, the runtime's own sidebar says so and names who is watching.
- **Every frame is also a `frame` for input**, so tapping the live view uses the same command as tapping a screenshot.
- **Later, real video** (WebRTC from `tabCapture` or a desktop capture) for smooth frame rates. Media would flow outside
  the relay's envelope, so it keeps the hub blind only if the runtime and the device check each other's DTLS
  fingerprints, signed by their paired keys. A different security story, so it waits until frames are not enough.

## Not in the contract

Display preferences and themes (client storage); the envelope, keys, pairing and encryption (hub transport); box
telemetry (`BoxFrame`, its own feed per `RUNTIME_HUB.md` §Telemetry); settings editing beyond the `localSettings`
flag. That flag is local by design: the settings include where the runtime sends its traffic (the backend URL, the
API key, `modelFilter`), which no remote client may change whatever scopes it holds.

## On the wire

The hub parses only its `Envelope` (`docs/spec/hub/*.proto`, written with the hub). Inside the ciphertext, version 1
carries these shapes as JSON: `MlDebugEvent` is an `@unstable`, growing type with a checked-in JSON schema, and a
parallel protobuf definition of it would be the second event format this contract refuses. The commands, index and
capabilities get protobuf messages with the hub; the event payload moves to protobuf only if its schema settles.

## Open

- **Who answered an approval.** `DebugAgentStep.approval` says `user`; with several people and devices it should also
  name the principal, taken from the authenticated command (§Security). An additive field on the step.
- **The local runtime's id** before the extension has a key, and how the chat page avoids showing the same browser
  twice once it also connects to the hub.
- **`session.send` for a chat** needs a background-hosted chat, which does not exist yet.
- **Index size**: whether a snapshot pages once a runtime has thousands of saved sessions.
