# Tool tokens as pointers

Implementation notes for `@tool:` pointers, `dereference`, the text-pipe dialect and the pointer macro, moved out of AGENTS.md on 2026-09-12 so they are read when that code is being
changed rather than loaded into every session. AGENTS.md keeps the repository's working rules and the traps that
bite; this file keeps how the subsystem works and why it is built that way. Paths name files by their bare name,
as in AGENTS.md — they are all under `src/`.

**Tool tokens are POINTERS, not just citations (`dereference`).** An `@tool:<id>` was only a way to embed an
output in the final answer. It is also a HANDLE the model can read back mid-run. The loop already retained
every non-failed citable output keyed by that id, so the value was there — there was just no way to reach it.
`dereference` (offered only when `toolTokens` is on) reads it, optionally reduced by a `pipe` first, and it
reaches the FULL capture rather than the ~500-char copy the model was shown — data that was otherwise
unreachable without re-running a side-effecting tool. It is answered **in the loop** (`derefLocally`), not
delegated: a pure read of run state the loop owns, so it behaves identically on the page-hosted and
background-hosted paths with no page round-trip and no approval.
- The **pipe is the existing bash sub-dialect** (`text-pipe.ts`), extended with the structural stages it
  lacked: `keys` · `values` · `schema` (alias `jsonschema`) · `type` · `count` · and jq-style `.a.b[0]` paths,
  composing with the line verbs in either order. Bare words are verbs, a leading dot is a path, so the two
  families can never collide — `.keys()` is spelled `keys`, and "the keys of that field" is `.items | keys`.
  Structural stages REFUSE non-JSON rather than inventing a shape for prose. `count` is the structure-aware
  size (`wc -l` counts LINES, so after a path stage it counts the lines of pretty-printed JSON — true and
  useless). **`PIPE_CMDS` is the single source** for EVERY description of the dialect: `PIPE_USAGE` (a total
  `Record` over it, so adding a verb without describing it is a COMPILE error) feeds `PIPE_SYNTAX` for the
  tools' `pipe` PARAMETERS and `PIPE_HINT` for the error paths, and `pipeHint()` drops the hint when the
  dialect's own refusal already listed the verbs. It was originally single-sourced only for the refusal and
  the system prompt, which is not the same as guarding the invariant: five other copies were hand-written
  and all had drifted to six verbs while the dialect had twelve, and `dereference`'s own description still
  advertised `len`/`slice` — verbs left over from a discarded dialect — even though the drift-guard test
  checked `DEREF_CLAUSE` for exactly those two names. A model told the set is smaller than it is never
  reaches for `schema` or a `.path`, which costs it a whole turn to discover.
  The guard now scans the tree, and its shape is the reusable part: the invariant is COMPLETENESS, not
  "never name a verb" — a pipeline EXAMPLE is what a doc should show, and no regex separates an example from
  a stale list. A line naming THREE OR MORE verbs is a list and must name them all; it scans PROSE only
  (comments + string literals), because five verb names are ordinary identifiers and `|` is TypeScript's
  union operator, so every false positive was code; and an explicit `…` or `e.g.` is honoured as the
  author's own "not exhaustive" disclaimer.
- **`sed` is SUBSTITUTION only** — `s/PATTERN/REPLACEMENT/` with the `g` and `i` flags and any delimiter
  (`sed 's|http://a|X|'`, quoted, since a bare `|` separates stages). No addresses, no `-n`, no other
  commands: a model reaching for `sed -n '2p'` gets a refusal naming what the verb does accept, and `head`
  is what it wanted. It is a LINE verb, so it composes with the structural stages in either order.
- **`pages` reads an attached file by page** (FILE_ATTACHMENTS.md, slice 3): `pages 3`, `pages 3-5`, `pages 3,7-9`
  selects whole `<page n="k">` sections, in page order, before the line verbs run (`pages 3-5 | grep -i revenue`).
  The request is parsed and bounded (`PIPE_PAGES_MAX`, 50 pages a stage, six digits a number) before any page is
  gathered, so `pages 1-999999` costs nothing. An absent page is refused naming the pages held, never answered
  empty. The sections are written by file-pointer.ts `fileSections`, which escapes `<page`, `</page` and `</file`
  inside a page's text, so a page cannot open a section of its own and be read as another page. A section whose close
  is missing ends at the next opening tag or at the end (text-pipe.ts `pages`). That reading is safe only because the
  OPEN escape holds: a producer that escaped the closers alone would let a page's text open a section mid-page and
  end the real one there. A new producer of paged text escapes `<page` too.
- **`@file:` is an attached file's pointer**, beside `@tool:`. The run's `TokenStore` holds files on a separate
  `FileShelf` (file-pointer.ts): never evicted by tool outputs, and an id in its own domain (`fileId`), so a
  `@tool:` reference never resolves to a file. Two forms, told apart by shape: a minted id, and the file's own name
  quoted. A name two files share is REFUSED, listing both, never resolved to the latest; the same bytes attached
  twice are one pointer. `derefLocally` reads the document from the value store on every read, so a file whose
  rows are gone fails with the store's reason. `ml.dereference` in code reads it too, in the worker: the loop's
  resolver answers a file with its description and the doc's key only (it cannot wait on the store), and `derefWhole`
  (worker-readonly-ml.ts) reads the rows, a PDF as its `<page>` sections, pipes them, and drops the key from the
  answer. A read for the page's MAIN world is refused (`preReadsFor`), as a stored text is not read whole there.
  Every caller of `derefWhole` is CODE (the wire, an isolated exec, a survey), so it reads the file as `/files` gives
  it: the text masked with `maskSecretText` BEFORE the pipe (so a grep for a value finds nothing), and `file.name`
  as a listing shows it (`maskName`), which the wire's oversized pointer is labelled with too. The attach's turn scrub
  already wrote a value registered by then as its marker; the mask is for one registered later. Forms that cannot be
  read fail the read, never hand over the text. The model's tool (`derefFile`) does not come here: it reads unmasked,
  and its result crosses `forModel` (`tests/deref-file-names.test.mjs` pins both).
  A file reaches the shelf when it is sent with any message to an agent run the worker built (sw-attach.ts
  `attachFiles`): a PDF read once, its bytes and its read document stored as held rows of the run's session, a
  text file as a `text` row, each pointer noted with the message's turn, and the message given each one under
  `pointer="@file:…"`: a PDF and a text past `FILE_INLINE_MAX` as their outline, a short text whole, each with
  `path="/files/attached/<handle>/<name>"` after it when that opens the file as written (`openablePath`). A typed message
  of `FETCH_PREVIEW_CHARS` or more is held too, as `@file:"pasted text"`. A text pointer has `lines` (a PDF's has
  none, which is how an older pointer reads as a PDF) and is read as its text, not by pages. The pointers ride the
  run's payload (`StartRunPayload.files`, worker-built runs only), so a store made after a worker eviction, or after
  newer sessions pushed the run's store out (which then keeps the file's rows), puts them back. A run a PAGE built
  is refused a PDF (`FileTarget` "page-run"): the page's path would drop it.
- **The escapes inside a `<file>` block must stay.** `fileBlock` writes a literal `</file` in a text as `<\/file`,
  and an outline (`fileOutline`, `textOutline`, through `escapeSectionText`) escapes `</file`, `</page` and an
  OPENING `<page` as `<\page`. The close escape keeps a file inside its block, so its text cannot speak as the
  person; the open escape keeps a page's text from starting a section the `pages` verb reads as another page.
  Dropping either for a cleaner preview reopens both (tests/sw-attach.test.mjs, tests/file-pointer.test.mjs,
  "ADVERSARIAL").
- The pointer carries the value's **TYPE**, from the render descriptor the step already produced — so `keys`
  on a DataFrame means its COLUMNS, and two casts the line dialect can't express work: `latex`, and `img`,
  which never dumps the payload but says it IS base64 image data, how large, and what to do instead.
- `token` takes a **short LABEL** as well as `true` (`token: "the pricing table"`). The string is both the
  opt-in and the name; it is purely for the model, appearing in the deref header, the available list and the
  fault candidates, and `nearest()` matches on it so recalling the NAME while inventing the hex still lands.
  It is a model-authored CLAIM, so it always sits BESIDE the derived description, never instead of it.
- Two failure modes are explicit. A pointer **aliases a snapshot with no invalidation**, so every read leads
  with what the value is and how many steps ago it was captured. And an unresolvable reference is usually a
  hallucinated token-SHAPED id, so it answers with a **MemoryFault** — the bad address, the nearest real
  pointers with their edit distance (distance 1 is a typo; 6 means it invented one, and the message says so),
  and an explicit note that the fault is RECOVERABLE, so a model pattern-matching "fault" to a crash doesn't
  abandon the task.
- **`look` accepts an image pointer**: `look { selector: "@tool:abc123" }` re-examines a screenshot the run
  already took — a new question about the same pixels, instead of re-shooting a page that may have changed.
  The loop resolves it and hands the image down, so `look` never learns about tokens.
- **`ml.dereference(ref, { pipe })`** is the same thing as a primitive, `pipe` taking the dialect string or an
  ARRAY of stages (which sidesteps quoting — one entry may hold a bare `|`). That was documented long before
  it was TRUE: stages were joined with `" | "` and then re-split, so `["grep -E error|warn"]` was torn in two
  and `["grep -E head|tail"]` silently grepped `head` and ran `tail` as a stage — a plausible wrong answer,
  no error. STAGES are now the form execution uses and are never re-joined; joining is for DISPLAY only
  (`pipeStages` vs `displayPipe`). The array had to be widened along the whole path, and `DEREF_TOKEN` in the
  background did `String(pipe || "")`, which comma-joins an array into something that is not the dialect. Run-bound exactly like `ml.answer`: `tool-exec` binds a resolver
  for the duration of a tool call and restores it after, so it is live inside an approved `exec` and throws
  from a page's own console. On the BACKGROUND path the page is SENT the reads the approved script names
  (`src/pointers/named-reads.ts`: the worker resolves each literal `ml.dereference("…"[, { pipe }])` after the macro
  has expanded, and sends them with `RUN_TOOL_IN_PAGE`), and the bound resolver answers only those. A pointer or pipe
  computed at run time is refused with a sentence asking for the literal form: ids are random handles, so a script
  has one only because the model read it and wrote it down. The old ring-back (`DEREF_TOKEN`) let anything sharing
  the page's world read every pointer the run held while a call was in flight (docs/spec/SITE_ACCESS.md, attack 14). `dereference` and `info` are both in the read-only exec
  dialect (pure reads that spend nothing), with the adversarial tests the dialect rule requires.
- **THREE DISJOINT REFERENCE FORMS, told apart by SHAPE** — dispatched, never tried in order, so each
  spelling has exactly one meaning and nothing can shadow anything:
  `@tool:"the budget dataframe"` (quoted) = the model's own LABEL · `@tool:adf40ed` (7 hex) = a minted id ·
  `@tool:python_exec` (bare) = that tool's latest call. Dispatching on form also keeps a CORRUPTED id in the
  id branch, where it misses and faults, rather than being retried as a tool or label and resolving to
  something unrelated. The partition is ENFORCED: `ml.defineTool` throws on a name that is not an identifier
  or that is id-shaped, because the charset alone does not give it (`deadbee` is both).
- **The id carries a CHECK CHARACTER** (6 hex of avalanched hash + 1). It was FNV-1a truncated, which made it
  a disguised counter — the middle four characters were identical for nine consecutive steps, so ids sat a
  Hamming distance of 2 apart and a two-character typo could land on ANOTHER LIVE POINTER. A murmur3 `fmix32`
  finaliser fixed the diffusion; the check character then makes every single-character substitution
  structurally invalid, and — more usefully — lets a fault tell a MISTYPED id from an INVENTED one.
  Correction is deliberately NOT in the id: the live set of ~24 ids is already a code with minimum distance
  ~4 for zero characters, and unlike an algebraic code it degrades gracefully as the error grows. See
  `docs/POINTER-IDENTIFIERS.md` for the measurements and the benchmark that is still unrun.
- **Labels resolve, in tiers, and a near match is never silent.** Exact → resolve. Near AND clearly ahead of
  the runner-up (`labelMatch`, default `hybrid`) → resolve and SAY SO. Ambiguous → fault with candidates.
  The margin is the guard, not a distance threshold: given `model_fit_linear` and `model_fit_quadratic`,
  both clear any absolute bar, so only separation can refuse `model_fit` while still accepting a typo with a
  clear winner. The announcement channel differs by caller and this is load-bearing — the TOOL appends it to
  its result, but `ml.dereference` in `exec` returns a VALUE the script parses, so a note there would corrupt
  the data: a read returns `{ value, warning? }` and the exec path `console.warn`s it.
- **Pointers span the SESSION, not the turn**, LRU-bounded (`TokenStore.CAP`) with a read counting as a use.
  On the background path the store is released with the `bgRuns` entry, NOT in `untrackRun` — that fires per
  TURN, and putting it there emptied the store between turns.
- **`dereference` with NO argument lists what the session holds** (id, name, TYPE, age) — the answer to "what
  do I have?", so the model never has to recall an id to find out.

- **Reading by NAME pins a stable id.** `@tool:python_exec` means "the LATEST python_exec call" — a moving
  target. A model that didn't pass `token: true` was never shown that call's hex (it is minted for a citable
  builtin either way, just not surfaced), and it often only decides an output is worth keeping AFTER seeing
  it. Dereferencing through the alias is exactly that moment, so the reply hands over the stable id and says
  what it is, rather than leaving the model holding a handle that moves under it.
- **Pointers survive a session's later turns** — a follow-up turn can still read what an earlier one captured.
  The store was per-`runAgentLoop` call, so every turn started empty while the model still saw the earlier
  turn's pointers in its own history. Ids were never the obstacle (`seqBase` already offsets each turn so a
  later one cannot collide), so one store per SESSION is safe. It is therefore BOUNDED — `TokenStore.CAP`,
  evicting least-recently-USED, since a read has to count as a use or "pin it before it goes out of scope"
  does not hold. Recency is tracked apart from insertion order, because insertion order is what makes the
  name alias mean "the latest CALL": refreshing it on a read would promote an old output to look like the
  newest. On the background path the store lives in a map beside `derefByRun`, deliberately NOT on the
  `bgRuns` record — that record is JSON-checkpointed for MV3 eviction and a Map serializes to `{}`.
- **A PIPED read mints its own pointer**, so the model can cite the reduction it just built rather than the
  whole original. `dereference` is otherwise excluded from `citable` because it "produces no new data, only a
  VIEW" — true with no pipe, false with one. Minted inside `derefLocally`, not by flipping `citable`, since
  the generic path would read this tool's `token` PARAMETER as the model's opt-in/label.
- **`ml.pipe(source, pipe)`** runs the same dialect over ANY string, not just a captured tool output:
  `ml.pipe(await ml.fetch(url), "grep -i pricing | head -20")`. So the scanning vocabulary is one language
  wherever text comes from, and a stage never round-trips through a re-joined string.

**`agent_api_docs` is pipeable and citable too**, which it was not for a long time and which read as a
surprising exception: the API reference is ~120 KB, the model knows the dialect for every other large output,
and this was the one it could not reduce. It takes `pipe` directly — applied LAST, over whatever
`members`/`types`/`search` selected, because `search` answers in whole SECTIONS and a question like "which
methods take a signal" wants LINES — and it is in `CITABLE_TOOLS`, so a `token` mints an `@tool:<id>` and
`dereference` can pipe it on a later step. The reduction runs through `runPipe` in tools.ts rather than a
private one: `PIPE_CMDS` is the single source for every description of the dialect.

**The value store (`value-store.ts`), POINTER_VALUES slice 4.** Where a pointer's value lives when it is larger than its
preview: an IndexedDB database of its own (`ml-values`), a `Blob` per value plus a metadata ROW (`sessions`, `bytes`,
`format`, `source`, `createdAt`, `lastReadAt`), reachable from the service worker and the offscreen document, never the
page. Every eviction decision is `planEviction` (pure): idle values (unread for `IDLE_MS`) first, then least recently
READ until ONE global byte budget holds the incoming write, with `protect` for a value being read at that moment. A
write the budget cannot hold, once everything it may evict is gone, is refused (`ValueTooLarge`) and evicts nothing. A
`held` row (a file the person attached, which cannot be fetched again) is never evicted for idleness or the budget while
a session holds it, and the budget pass skips its blob's group whole (another row over the same bytes may still idle
out, as a `shared` eviction that frees nothing); it goes when its last session ends, and is refused when it is stored if
it does not fit beside the held values, the refusal naming the held bytes (FILE_ATTACHMENTS.md, "Eviction differs by
producer"). Ending a session evicts what it alone held (`releaseSession`; a value two sessions hold stays until both
end, since one tab's fetch cache hands the same key to both); a periodic `sweep` catches orphans, because the service
worker is evicted without warning and an in-memory idea of ownership dies with it. Every evicted key leaves a TOMBSTONE
(kept `TOMBSTONE_MS`), so a read fails with `ValueMissing` saying WHY (budget, idle, session end) and telling the reader
to re-run the step, and never degrades to the preview. `onEvict` is where the caller reports to the housekeeping log
(`subsystem: "value-store"`). The service worker's side is `sw-values.ts`:

- **Capture.** `fetchUrlContent` hands the whole body to a `keep` callback when the table it returns is a preview: Parquet
  or Arrow past `MAX_TABLE_ROWS` (the bytes as fetched, `arrow-file` or `arrow-stream`), or delimited text with more lines
  than the page will parse (the text, `csv` or `tsv`). A body that SAYS it is delimited (media type or extension) is read
  to `FETCH_TABLE_MAX` (64 MB) rather than the 8 MB text cap: the page still gets 8 MB of text, the whole body is kept,
  and `FetchResult.bodyLines` lets the page's preview report the real row count. A body clipped at a read cap is never
  kept, since a stored prefix would later read as the whole file. The `FETCH_URL` handler stores it only AFTER the redirect guard has released the
  result, and names it on `FetchResult.valueKey`.
- **Text capture** (POINTER_VALUES.md, slice 9). `fetch_url`'s text path, past its 4,000-character preview, keeps the exact
  `body` the preview was cut from through `ml._keepText` (`storeText`), which only the worker's `ml` has, and returns
  the key as `ToolResult.textValue` and its length as `textChars` (a result carrying a `textValue` is citable whatever the tool, and the cut line names the id with `textChars`). `envelopeFrom` is shared with the page, so the run host forwards `textValue` only
  off an envelope `runLocalTool` returned (a per-run `WeakSet`); the loop puts it on `TokenValue.value` and claims it
  like a table's. Readers wait on `readStoredText(key, run)`, which refuses a key the run does not hold: the
  dereference tool through `opts.readText` (clipped at `UI_OUT_CAP`), and every worker-side reader through `derefWhole`
  (worker-readonly-ml.ts): the dialect's `ml.dereference`, the wire's, an isolated `exec`'s pre-reads (`preReadsFor`)
  and its re-pipes (`IsoDeps.deref` may wait). The resolver itself (`derefByRun`) stays synchronous and holds only the
  preview. One placement still reads it: an approved pointer-naming `exec` that runs in the page's MAIN world, which
  happens only where no isolated world is available (`routeExec`'s fallback), is sent the preview, as before, and its routing note says
  so (POINTER_VALUES.md, slice 9, names it as the one deliberate exception). tests/text-captures.test.mjs enumerates the placements.
  A body the fetch clipped at its read cap is not kept.
- **Claim.** There are two claims, and the second is what makes the first safe to have. Handing the key to a tab claims the
  value for that TAB (`page:<tabId>`), at the two points a key ever reaches a page: the `FETCH_URL` response and a
  `PYTHON_EXEC` result whose returned frame was stored. That is a record of what the worker disclosed, not a request from
  the page, and it is the whole entitlement a PAGE-HOSTED run reads on — its loop lives in the page, so there is no run id
  the worker could vouch for, and a claim message would be forgeable. On top of that, `fetch_url` copies the key onto its
  table render as `value` when the table is truncated, the loop notes it on the pointer (`TokenValue.value`), and a
  BACKGROUND-hosted run's `claimValue` claims it again under its runId, which is what survives a navigation.
- **A claim through a pointer is checked, not taken on the key's word.** The key the loop claims is read off the step's
  render descriptor, and a page writes that descriptor whenever it answers a call delegated to it. So the run host
  claims only a value nobody holds yet (stored a moment ago for this run's own call, the key sent nowhere else) or, for a
  run the PAGE built, one disclosed to the run's own tab (`runMayClaim`, sw-values.ts; checked inside the claim's own
  transaction). A worker-built run never takes a value through its page's answer, and no run takes another run's. The
  same rule drops such a key from the page's answer before the loop sees it (`withHeldValuesOnly`, in both render slots,
  whether or not the step mints a pointer): the render goes to the sidebar, the answer's embeds and the exports, and the
  sidebar's table view reads a value by its key alone. So the pointer keeps the page's preview, which `python_exec`
  refuses as a preview.
- **A page's answer is held to pageRead's caps before it becomes a pointer** (`capPageAnswer`,
  `src/sw/page-answer-caps.ts`, in `toPage` after `withHeldValuesOnly`, for a worker-built, handed-over or page-built
  run whose loop is in the worker). The caps are `PAGE_TABLE_CAPS` (worker-page-read.ts), the one constant the worker
  already applies to a page table or document it reads itself: a table in either render slot (a `table`, a python
  `df`, a `python-in`'s loaded frames) is cut to 2,000 columns, 1,000,000 rows and 4,000,000 cells, rows kept from the
  top, and keeps its SOURCE's row count in `rowCount` (the page's own when it is a whole number no smaller than the rows
  it sent), so the pointer's `shape` and its description (`describeToken`: "the first N of M rows") stay honest. A
  cell over 100,000 characters is cut, and never made null (`capPageCell`): an object or list cell (a python frame's
  dict) is kept while its JSON fits, else becomes that JSON cut to the cap; one with no JSON becomes the table view's
  "unrenderable <type>" marker. A text or picture field over
  16,000,000 characters (a `capture`, a `stdout`, an `image`) is dropped whole and the model told after its copy
  (`droppedNote`). The page's text `result` is clipped by `clipOut` at the panel's cap (`UI_OUT_CAP`), or for exec and
  python_exec at three times the call's `OUTPUT_CAP`, room for both slots their producers write; a result that is not a
  string is clipped as the text the loop makes of it. A keyval's `pairs`, an elements' `items` and an exec-out's notes
  are held to the same caps, an entry as a row and a string in one as a cell. The page texts the worker folds into a
  call's result after it are held the same way (`fromPage`, sw-run-host.ts): a navigate's text verify, a page-hosted
  verify ring-back, and the page context a page answers on a re-adopt or when a worker-built run is pushed into it
  (`capPageContext`). Each cut is a `page`/`answer-capped` record in the execution log. The split (owner decision
  2026-10-13): the render, list and picture caps bound what the worker KEEPS and hold on every run; the text clips
  (`result`, the folded-in texts, the page context) bound only what the model READS and hold only while the worker holds
  the run (`byWorker()` when the answer is in: worker-built, or handed over, from the call answered after the hand-over).
  A page-built run's tools are its page's, and their text reaches its model whole, as before #629. A table held as a prefix says
  so wherever it is shown: the pointer's description, the sidebar's table view and both exports ("the first N of M rows"),
  and `python_exec` over its pointer is refused as a preview rather than run over the rows held.
  The same rule on the read side: a page's own `PYTHON_EXEC` naming a key reads a worker-built run's value only when that
  run's in-flight approved exec named the key, as `VALUE_COLUMNS` does (sw-python.ts).
- **Release.** A tab claim goes when the document it was disclosed to does: a main-frame `onCommitted` and `tabs.onRemoved`
  both call `releaseSessionValues("page:<tabId>")`. A page-hosted loop dies with its document, so nothing outlives its
  entitlement; a background run keeps its own claim across the navigation it was built to survive.
- **Release.** `releaseSessionTokens` releases the session's values too, both when its `bgRuns` entry is purged and when
  the token-store LRU drops it: a value no pointer can name is unreachable either way.
- **Sweep.** On every worker start and on the hourly `value-store-sweep` alarm (the `alarms` permission).
- **Budget.** `valueStoreBudgetMB` (DevTools Settings → Output pointers, default 1024), capped at half of
  `navigator.storage.estimate().quota`. Each eviction is `{ subsystem: "value-store", kind: "evict", reason, key, bytes,
  detail.source }`; a body the whole budget cannot hold is `kind: "refuse"`, and the fetch still answers with its preview.
- **Code reads a pointer's value faked** (ruling 133; docs/spec/SECRET_HANDLES.md, "What the worker serves to code is
  faked"): `derefWhole` fakes every read before any pipe runs, so a `dereference` or a pipe from code runs over the
  session's fakes. The model's own dereference tool passes no mask and reads as before.

Nothing READS a stored value yet: `python_exec` opening one is slice 5. Until then the one reader is the worker's TEST-ONLY
`globalThis.__mlValues` (`rows()`, `read(key)`, reachable only through `serviceWorker.evaluate`), which
`tests/e2e/value-store.spec.mjs` uses to check a real fetch is stored and claimed, evicted by the next one under a small
budget, and that reading it then fails with the reason.

**Reading a stored table from JavaScript (slice 7).** A pointer read of a background-hosted run carries the key
(`DerefMeta.value`, only from a host that claims values). The page-side resolver (`run-delegation.ts`) attaches a `readColumns` to
the read, bound to the runId (`VALUE_COLUMNS`, answered for a worker-hosted run only for a key sent with its in-flight
call; in a survey the worker reads the value store itself), and `DerefText` hands it to `asTable`, which makes a STORED facade
(`brandStored`):

- `col` and `records` read every row and return promises. `rows` stays the preview. A missed `await` throws a message
  saying to await, where it would otherwise read `undefined`.
- `select`, and a `head` longer than the preview, are VIEWS (`docs/spec/ML_TABLE.md`, "Views of a stored table in JS"):
  synchronous stored facades over the rows in hand, `truncated`, with the view's whole count in `shape[0]`. Their own
  `col`/`records` go through the same reader, narrowed to their columns and, for a head, limited to its `n`
  (`limitedTo`). The plan crosses as flat fields of the read (`names`, `limit`), and every reader of a page's message
  refuses a field outside the closed shape (`checkReadPlan`, `table-plan.ts`): the content script, `VALUE_COLUMNS` and
  the isolated channel.
- `copy()` of a stored table, or of a view, keeps no reader: it copies the rows in hand, keeps `shape` and `truncated`,
  and its `col`/`records` past those rows throw, naming the source's `await t.records()` (a CUT copy, `brandCut`).
  #2043's copy kept the reader, so after an edit a whole read answered the source's unedited cell.
- The read goes through the relay (`PAGE_VALUE_COLUMNS` → content → `VALUE_COLUMNS`). The worker answers only for a run
  it hosts (`derefByRun`), active on the SENDER's tab, that holds the value.
- The worker decodes the stored bytes ONCE per blob and options (`cachedStoredColumns`, `table-decode-cache.ts`) with
  the preview's own parsers, uncapped (`decodeStored`, table-data.ts): a delimited body with the preview's delimiter and
  header decision, Parquet with hyparquet, Arrow with apache-arrow. The decode is kept as Arrow columns built with
  `makeData` (apache-arrow's builders compile with `new Function`, which the worker's CSP refuses), least recently read
  first out past `TABLE_DECODE_CACHE_BYTES` (256 MiB; `notebooks/tables/decode-cache.ipynb`), and dies with the worker.
  The store is asked on every read, so a value that is gone answers its `ValueMissing` even while its decode is kept.
  One read returns at most `MAX_STORED_READ_CELLS` (5M); past that it names `python_exec`. An extension page reads the
  same store with `storedColumns`, which decodes per read.
- In the read-only dialect the reads are awaited like `ml` calls, sized by `shape` before the request, and bounded
  in total per script (`MAX_STORED_CELLS`); see `docs/dev/readonly-exec.md`.
- In an ISOLATED exec (an approved exec of a worker-built run that names a pointer, `exec-routing.ts`) the value is the
  page's own `DerefText`, spliced into the world as source (`src/isolated-kit.ts`, bundled to `isolated-kit.gen.ts` by
  `scripts/gen-isolated-kit.mjs`). A stored table's columns and a `.pipe()` ask the worker over the call's own channel
  (`src/sw/iso-channel.ts`; docs/dev/site-access.md says who can send on it), never `VALUE_COLUMNS`. `.pipe()` there
  re-reads the named pointer with ANY stages (up to `ISO_MAX_STAGES` of `ISO_MAX_STAGE_CHARS`), as a survey's
  `ml.dereference(ref, { pipe })` does; the main world answers
  only a pipe the script spells out. The read-only dialect has no `.pipe()` or `.schema()` on a value (it reads one as
  a string): a survey re-pipes through `ml.dereference`. `tests/isolated-pointer.test.mjs` holds the four paths to the
  same values and errors.

**Proposed, not built: views a template draws from a pointer** ([`PROVENANCE_TEMPLATES.md`](../spec/PROVENANCE_TEMPLATES.md),
2026-12-02). The model compiles a template, a strict subset of TSX, against a pointer, the worker checks it against
the value, and an answer embeds the view by id; every value drawn is copied by the worker and marked as data. It reuses
the pointer, its claim rules and the `schema` stage's shape notation, not the rest of the pipe dialect.

## Traps

- **`PIPE_CMDS` is the single source for every description of the pipe dialect.**
- **The three reference forms (`@tool:"label"`, a 7-hex id, a bare tool name) are told apart by SHAPE, never tried
  in order.**
