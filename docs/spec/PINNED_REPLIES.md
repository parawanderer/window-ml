# Spec: pinned replies

Status: ACCEPTED 2026-12-05 (the coordinator, with changes); not built. Ruling 174 (CONFIRMED by Shane, 12-05: "Yes I
want the pinned messages thing.") is the feature; ruling 178 is where it is drawn (an ordinary Dock panel, category
user). Owner: session-store for this spec, the contract and the store; the UI is Chat Page's, after Chat Page's own
queue (ruling 175).

## What it is

A person pins a turn's final reply so it can be found again: a reply worth keeping in a long session, a result to come
back to. A pin is a person's mark on the session's log. It is not a message, it is not sent to the model, and it
changes nothing the model is sent.

## The rules

1. **A pin is a mark beside the LOG, keyed `[hash, seq]`**: the session's hash and the `seq` of the reply's event in
   `events`. The session store holds it, so every surface (the sidebar, the chat page, a phone over the hub) reads the
   same pins. It is not an event and not a `history` record: SESSION_HISTORY_STORE.md §3a lists pinning as "not a log
   writer", and that stays true.
2. **Only a turn's FINAL reply can be pinned**: an `agent-result` with a non-empty `answer` or `summary` and no
   `error`, or a `chat-result`. A step, a tool output, a note, a person's own message, a `chat-error` and a failed run's
   result are refused `invalid`. A cancelled run's result with a summary is a reply and can be pinned.
3. **Only a person's action sets or clears a pin.** No model path (no tool, no `ml.*` setter, no pointer that writes),
   no page path (no page-started message type, no `HANDLE_MAP` entry), no housekeeping path. The one way in is the
   command below, from a principal of kind `local` (this browser's own surfaces) or `device` (a person's paired
   device); a principal of kind `agent` or `runtime` is refused `forbidden`.
4. **Compaction cannot affect a pin.** Compaction writes views of the register (COMPACTION.md; SESSION_HISTORY_STORE.md
   §3a); a pin keys into the log, which compaction never touches. A pinned reply outside the sent window is still
   reachable through its `ref`. Image compaction rewrites events in place at the same `seq`, so a pin on a reply with an
   image still points at it.
5. **A fork starts a new log, so a fork has no pins** (§3a, "produce new views"): `seq` numbers the source's events,
   not the fork's.
6. **The preview is a cache of the event.** It is taken from the event as stored, when the pin is set. Any writer that
   changes an event's text rewrites the preview of a pin on that event in the same write. Today no redaction reaches
   `events`: the one redaction writer is the resume scrub, which writes `history` (§3a's table), and ingest does not
   scrub an event (`sw-sessions.ts:551`). Events are stored as they were ingested, so the preview is not scrubbed when
   it is taken; it is scrubbed where it leaves the worker (below), as the event's own text is.

## The command

| Command | Scope | Capability |
| --- | --- | --- |
| `session.pinReply`: `{ session, seq, pinned }`; pin or unpin one final reply. Pinning what is pinned, or unpinning what is not, succeeds and changes nothing. At most 64 pins per session, `conflict` past it. A `seq` the session does not hold, or an event that is not a final reply (rule 2), is `invalid`. An archived session answers `conflict` ("bring it back first"): its pins travel with it but are not changed there. Answers `{ pins }`, the session's pins after the change | drive | `pinReplies` |

**The gate is the one every session command has**, `session.delete` included: an extension page reaches the commands
only over the `ml-sessions` port, which `serveSessionsPort` (`src/sw/sw-sessions.ts:1301`) disconnects unless
`isExtensionSender` (`src/sw/sw-site-access.ts:256`) holds: the browser-stamped `sender.url` is under the extension's
own origin. A content script's sender URL is its page's, so neither a content script nor a page's message reaches a
session command, from an approved origin either; the manifest has no `externally_connectable`. The extension's own
chat page and the overlay are extension pages, in a tab or not, and pass. The hub is the other way in
(`runSessionCommand`, `src/sw/sw-hub.ts:102`), with the principal the transport verified.

It rides the sealed body like every command; the hub reads only the scope string (`drive`), which it already carries,
and treats the body as opaque bytes. No change to window-ml-hub. A runtime without `pinReplies` answers `unsupported`,
and a client hides the action (`mayCommand`).

## What a client sees

`SessionSummary` gains `pins?: Pin[]`, sorted by `seq`, absent when there are none:

```ts
interface Pin {
    seq: number;      // the reply's event in `events`
    turn: number;     // 1-based ordinal of the turn the reply ends, in the session
    pinnedTs: number; // when the person pinned it, epoch ms
    preview: string;  // the reply's first 160 characters (rule 6)
}
```

The preview is the reply's text with each run of whitespace made one space and control characters dropped, cut at 160
UTF-16 code units and never inside a surrogate pair, so its JSON is at most 320 characters.

It reaches clients by `upsert`, as `pinned` and `title` do, and leaves the worker through the row scrub every row
takes (`forRow`, `src/sw/sw-scrub.ts:558`: every string leaf of the row to depth 4, which `pins[i].preview` is within).
It is in the summary, not read from events, because a client holding only the newest window of a long session (slice
4) must still list a pin on a reply it has not loaded; opening one is a `session.backfill` to that `seq`. Additive: a
client that predates `pins` ignores it.

## What `ml.current` shows

`ml.current.pins: [{ turn, at, preview, ref }]`, read from the row, so it is resolved up front and synchronous
(CURRENT_CONTEXT.md, "It is all RESOLVED UP FRONT"):

- `at` is `pinnedTs`; `preview` goes through the same scrub as everything else `ml.current` carries.
- `ref` is `@pin:<seq>`, a pointer `dereference` resolves by reading the one event `[hash, seq]` from `events` and
  returning the reply's text (`answer`, else `summary`; a chat's reply text). It is scrubbed whole, then sliced and
  capped like any tool result ("scrub the unit, then slice", SESSION_HISTORY_STORE.md §4). It resolves only inside the
  run that owns the session (checked on the worker's run record, never on the pointer text), only for a `seq` pinned
  when it is read (an unpinned reply's ref answers "not pinned"), and never for another session.
- **Exec-only, never in the prompt.** The system prompt does not list pins; `python_exec`'s `ml.current` does not carry
  them (a later change, with Python parity's shape).
- **Writing to `ml.current.pins`, or to an entry of it, THROWS**, as writing to `messages` does (CURRENT_CONTEXT.md,
  rule 4), and unlike `messages` it never becomes a write: a pin is the person's (rule 3).
- **A page-started run gets no `ml.current.pins`**, and `@pin:` is refused there. (§4 specifies the same rule for
  `@history:`, which is not built on main.)

### `@pin:` is a new reference form

`dereference` dispatches on the reference's PREFIX, then on its shape within the prefix (docs/dev/pointers.md: `@tool:`
has three disjoint forms told apart by shape; `@file:` two). `@pin:` is a third prefix with exactly one form: the whole
reference matches `^@pin:(0|[1-9][0-9]{0,15})$`, a decimal `seq` with no sign, no leading zero, no space and nothing
after it. Anything else that starts `@pin:` is refused as a malformed pin reference; it is never retried as another
prefix or form, and a `@tool:` or `@file:` reference never resolves to a pin. A pipe is passed as `dereference`'s own
`pipe` option, as for every other pointer, never parsed out of the reference. The pointer macro (`pointer-macro.ts`)
does not expand `@pin:`: the text `@pin:3` inside a string literal, a comment or a template stays inert, and only a
`dereference` given the whole reference reads anything.

`@pin:` and `ml.current.pins` are things the model reads: a prompt review, the dialect's adversarial rows and the
red-team pass (below). `@history:` (§4) is only specified; this is the first reference form into the session's log.

## The store

- **Live store**: the row gains `pins?: { seq, turn, pinnedTs, preview }[]`. No IndexedDB version: the row is already
  the unit every write carries, and the store is its one writer in the worker, so a run appending to the session
  rewrites the row with the pins the store holds. A pin is set by reading the one event, checking rule 2, and writing
  the row; `turn` and `preview` are taken then. Deleting the session deletes them with it.
- **Archive** (SQLite): a `session_pin (hash, seq, turn, pinned_ts, preview)` table, beside `session_folder` and for
  the same reason: an older build copies `sessions` with `SELECT *`, so a column there would make every file this build
  writes unreadable to it. The archive move carries the pins, unarchive brings them back, a remove drops them.
- **Month files and backups** carry `session_pin` as they carry `session_folder`. An import takes a file's pins only
  for sessions it brings in, and only rows whose `seq` is a final reply (rule 2) of that session in the archive after
  the import; any other row (a hand-edited file) is dropped. A sync merge keeps the archive's own pins for a session it
  already holds.
- **Exports**: the JSON export gains `pins` (additive in `export.schema.json`); the Markdown/PDF export marks a pinned
  reply. A pin is the person's mark, not something the model saw, so it does not enter the raw view.

## The upgrade

An old row reads as no pins; an old archive, month file or backup has no `session_pin` table and reads as no pins.
Fixtures: a version-2 store as main writes it (every session lists with no `pins`, nothing else changes), and an old
month file (`tests/fixtures/archive/month-2026-09-main-484db120.sqlite`). A file this build writes keeps the
`sessions` table an older build copies with `SELECT *` (the existing UPGRADE row covers it).

## Tests the code PR carries

The store:

- A pin set while a turn is appending survives the turn's next append.
- An append racing a pin write loses neither: the events and the pin are both stored.
- An event whose text changes leaves no pin preview holding the old text (rule 6; with no such writer today, the row
  drives the store's event-rewrite path directly).
- `pins[i].preview` leaves the worker scrubbed: a registered secret in a pinned reply reads as its placeholder in the
  row a client gets, and in `ml.current.pins`.

The dialect's adversarial rows (`@pin:` is a dialect extension), each asserting a refusal and no read:

- a `seq` that is not an integer (`@pin:1.5`, `@pin:1e3`, `@pin:0x10`, `@pin:abc`), negative (`@pin:-1`), with a
  leading zero (`@pin:07`), or huge (`@pin:99999999999999999`, past 16 digits, and one within 16 digits that the
  session does not hold);
- a `seq` with a trailing pipe or path (`@pin:3 | head`, `@pin:3/x`, `@pin:3:out`), a quoted form (`@pin:"3"`), a
  space (`@pin: 3`);
- `@pin:` inside a string literal, a comment and a template the dialect must leave inert (no expansion, no read);
- an unpin between the listing and the dereference: `ml.current.pins` lists it at turn start, the person unpins, and
  the `dereference` of its `ref` answers "not pinned".

## The red-team pass (the coordinator assigns it when the code PR opens)

What a hostile page, model or file must NOT get, as tests that fail first:

- A content script's or a page's message never reaches `session.pinReply`, from an approved origin either (the gate
  above).
- A model cannot set or clear a pin: no tool sets one; `@pin:` only reads; an exec that writes `ml.current.pins` or an
  entry of it throws.
- A page-started run gets no `ml.current.pins` and `@pin:` is refused there.
- `@pin:<seq>` resolves nothing in another session, nothing for an unpinned `seq`, and nothing that is not a final
  reply; the text it returns is scrubbed.
- An `agent` principal over the hub cannot pin.
- A hand-edited month file or backup cannot plant a pin on a step, a tool output, a `seq` the session does not hold, or
  another session.

## Where it is drawn

Not here: ruling 178 (an ordinary Dock panel, category user, which the file-viewer PR introduces, ruling 179) and the
reply's own action (its footer's more-options). Chat Page's, later.

## Open

- The 64-pin cap and the 160-character preview are this spec's choice, not measured. Their worst case: every upsert
  of a session's row, and every list page carrying it, holds up to 64 pins of at most 320 JSON characters of preview
  and 77 of fields and separator, 25,408 characters for that session.
