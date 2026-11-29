# Cell facts: what a cell did, recorded, and what a cell is for, classified offline

**Status: ruled; Half 2 built, Half 1 not.** RULED 2026-11-24 (Shane, ruling 111, in the coordinator's session): both halves are
wanted, "not shown to the model, but kept for our own reference and e.g. exposed in the JSON export". A cell is one
`exec` or `python_exec` call of a run. Owners: the recorded facts are the async lane's, for both languages; the
classifier is the bench lane's.

## Why two things, and why only one is stored

What a cell DID depends on the build, the namespace and the worker it ran in. It cannot be recovered afterwards: the
bench recovers it today by replaying cells against a core, and 12 of 226 replayed cells did not reproduce their live
output (the bench lane's baseline, 2026-11-23, replayed at #2124's aef9a8eb). So it is recorded when the cell runs. What a cell is FOR is a function
of its source, which the export already holds. It can be computed at any time by any version of a classifier, so
storing it would freeze one version's labels into old exports. It is computed offline and never stored.

## Three rules that hold for both halves

- **Never model-facing.** No fact and no label enters a prompt, a tool result, `ml.current` or `agent_api_docs`.

- **Never an input to a decision.** The gate, the policies, the outside mark and the routing read none of it. A fact
  is written after the decision it describes; a test asserts that removing the recorder changes no call's outcome.

- **Absent means unknown.** An export written before this lands has no facts. A reader treats a step with no `cell` as
  unknown, never as inside and never as outside (the upgrade row: a fixture of an old export, read by the new views
  and the classifier).

## Half 1: the recorded facts

One object, `cell`, on the step of each `exec` and `python_exec` call, in the JSON export (`ExportStep`,
`src/export-schema.ts`) and as one line in the Markdown export; the same object as one record in the execution log
(`docs/dev/run-log.md`), so a run that is never exported still has it. What exists today (the async lane's reading of
main, 2026-11-24): inside or outside is only inferable from `approval`; the first refused name, the steps used and the
lifted calls are computed or thrown and then dropped; no wire-call count exists.

| Field | Type | Meaning |
| --- | --- | --- |
| `lang` | `"js"` or `"python"` | which evaluator |
| `ran` | `"inside"`, `"outside"`, `"not-run"` | inside the dialect; outside it (asked or policy-allowed); refused before any code ran |
| `class` | `"A"`, `"B"` | Python only: the ladder's class of the worker when the cell started (the plan's ruling 102); absent for `not-run` |
| `realm` | `"worker"`, `"page"` | JS only: where the evaluator ran, set by the worker before it dispatches |
| `why` | `{ kind, name? }` | for `outside` and `not-run`: why it was not inside. `kind` is a slug from the table below; `name` is the first refused name as the evaluator reports it (`pandas.read_csv`, `for`, `tables`) |
| `steps` | `{ used, budget }` | the step meter at the cell's end; for `inside` cells, a JS cell that tripped included; in records before #2136, also an `outside` cell whose `why.kind` is `budget` |
| `stopped` | `{ kind: "budget", name }` | JS `inside` worker cells only (since #2136): the bound that stopped the cell, named as the same bound was named as a refusal before (`STEP_BUDGET`, `MAX_STRING`, `MAX_COLLECTION`, `MAX_EXPANDED`, `MAX_EXPANDED_CHARS`, `MAX_STORED_CELLS`, `MAX_CALL_DEPTH`), or `LOOP_WITHOUT_EXIT` for a loop refused before it ran because it can never end; absent for a cell that ran to its end. A page-realm cell keeps only what the worker decides, so it carries none |
| `lifted` | `[{ name, calls, charged }]` | each lifted or host function the cell called, with the steps charged for it, not counting the steps of a callback it runs (`map`, `filter`, `sort`), which are the cell's own; at most 32 rows, largest charge first, then `liftedMore: n` |
| `wire` | `[{ member, calls }]` | each `ml` wire member the cell called; at most 32 rows. For every Python cell and for a JS `inside` cell; absent for a JS `outside` cell, whose calls arrive as page messages nothing ties to the cell |
| `marked` | `true` | this cell set the outside mark (Python); absent otherwise |

| `why.kind` | When |
| --- | --- |
| `not-in-dialect` | the evaluator refused a construct or a name; `name` says which |
| `denied` | the evaluator reached a refused operation on a value |
| `budget` | the step budget or a size cap tripped; `name` is the cap's name. Written only before #2136 (2026-11-28) and still read in those records: since then a JS trip does not ask, so its cell is `inside`, with its `steps`, the stop as its error result, and the bound's name in `stopped` |
| `marked` | not tried inside, because the worker carries the outside mark |
| `argument` | a tool argument was refused before the cell ran (`not-run`) |
| `routing` | the cell had to run in another world or host than the dialect's (`ml.current`, a pointer, an unapproved page). Both languages; for Python only when the run executes its Python on the page |

**2026-11-28 (#2136): the share of `inside` JS cells is not comparable across #2136,** for two reasons. A JS cell that
tripped a bound asked the person and was recorded `outside` with `why.kind: budget`; after #2136 the same cell is
`inside` with `stopped`, under the same bound name. And `while`/`do…while` were not in the dialect: every such cell was
`outside` with `why: { kind: "denied", name: "while" }`, and can be `inside` now; a loop that can never end, refused
before it runs, is `inside` with `stopped` `LOOP_WITHOUT_EXIT`, where it was `denied while`. To compare a series of
worker cells across the change, count the new `inside` cells carrying `stopped` with the old `outside` `budget` rows (by
name) and `LOOP_WITHOUT_EXIT` with the old `denied while` rows, count the new `inside` cells that use `while` with the
old `denied while` rows, and take each pair out of `inside` or put both in. The recipe holds for worker cells only: a
page-realm cell that trips is `inside` with no `stopped`, so the page-realm `inside` share has no correction across
#2136.

- **Names are identifiers, never values.** `why.name` and `lifted[].name` are dotted names from the source or the
  manifest, at most 120 characters. They cross the stored-text scrub like every exported string.

- **Bounded.** The object is at most 4,096 characters serialized; past that the row lists are cut and the counts kept.

- **Deterministic fields diff cleanly.** `ran`, `class`, `realm`, `why`, `lifted[].name`, `lifted[].calls` and `wire`
  are functions of the cell, the build and the worker's history. `steps.used` and `charged` are deterministic on one
  build; if a measurement shows they are not, they join `VOLATILE_FIELDS` (`docs/dev/export.md`).

- **The refusal is kept where it is thrown.** For JS, `readonlyRefused` reduces a refusal to a boolean today. It
  returns the first refusal instead, and its callers keep deciding on the boolean alone. For Python, membership is
  decided by running the cell, and the refusal comes back as text (`notInDialect`). `why.kind` is set from what the
  worker already knows. `why.name` is absent until the fork's `NotInDialect` carries the name as an attribute; the
  text is never parsed for it.

- **Why `class` is Python only.** A worker-realm JS cell shares its realm with no approved code, so it is always A; a
  page-realm cell never was, because the page can replace the builtins. What tells JS cells apart is `realm`.

- **A page-realm cell carries only what the worker decides.** `steps`, `lifted`, `why.name` and `wire` of a JS cell
  evaluated in the page are computed where the page can forge them. The worker keeps `lang`, `realm`, `ran` and
  `why.kind`, by allowlist, and drops every page-reported field.

- **What Half 1 cannot record for Python.** The fork exposes no step counter and no per-leaf tally to the wrapper, so
  `steps` and `lifted` are absent for Python until an accessor lands with the cost-charge change. Absent means
  unknown.

- **Cost of the tally.** One map update per host call, never per step. The async lane's account, 2026-11-24: 20,000
  host calls in the worker realm, medians 122.9, 129.4 and 130.2 ms without against 120.6, 122.4 and 126.9 ms with,
  which is inside the spread.

- **The run-log record.** Subsystem `cell`, kind `facts`, one record per cell, written once the step's result is
  final. The log's flat-`detail` rule is lifted for this kind only: the sanitizer checks the nested shape by
  enumeration (known keys, their types, the row caps, the 4,096 characters) and drops a record with an unknown key.
  `docs/spec/run-log.schema.json` changes with it. These records have their own caps, counted apart from the
  mechanics records (page, CDP, tab): 200 per run (`PER_RUN_CELL_CAP`) and 1,000 across every run (`CELL_LOG_CAP`),
  each dropping its oldest. One record per cell would otherwise push a long run's own mechanics out of the ring, and
  through the shared total another run's: the mechanics are what says why a cell asked. The total is lower than the
  mechanics' 2,000 because a record may be up to 4 KB, at most about 4 MB of `storage.session`'s 10 MB. The exports
  read `cell` from the session's steps, never from the log, so a trimmed log truncates no export.

- **Tests.** One row per `why.kind` for each language that can produce it (`denied` is JS only, `marked` is Python
  only, `routing` is both languages: for Python only when the run executes its Python on the page); the upgrade row
  above; the row that the recorder changes no outcome; a row that the `charged` figures and the cell's own steps sum
  to `steps.used`; two red-team rows: a worker-realm cell cannot write or forge its own `cell` object (the recorder
  runs outside the cell's realm), and a page forging the page leg's answer changes no recorded field.

## Half 2: the offline classifier

**Built** (taxonomy 1; this table and `labels.json` agree): [notebooks/cell-labels/](../../notebooks/cell-labels/README.md), first used in
`cell-labels-baseline.ipynb`.

One tool, one taxonomy for both languages, reading the JSON export and writing a table beside it. It lives with the
bench's notebooks (`docs/dev/notebooks.md`) and nothing under `src/` imports it (a test asserts this).

- **Syntactic.** Labels come from the syntax tree alone: Python's `ast` for a Python cell, the dialect's own parser
  for a JS cell, with a fallback parser for JS the dialect refuses. No model judges a cell. A cell that does not parse
  gets `unparsed`.

- **Multi-label.** A cell that loads, filters and prints carries three labels. No label is primary.

- **Versioned, and the rules are data.** Each label's list of names lives in ONE data file beside the tool, and the
  output names `taxonomy: <n>`. Changing a list, a rule or a label raises `n`; old exports are simply classified
  again. The table below defines what each label MEANS and gives its leading names; the data file is the rule, and a
  name not in it earns no label.

- **Never empty.** A cell that parses and earns no label gets `other`; one that does not parse gets `unparsed`.

- **The step's arguments count as syntax.** A label may be earned from the tool call's arguments, which the export
  holds: a `python_exec` step that passes a non-empty `tables` (exports from before ruling 110) is `ingest`, with the flag
  `by-argument`.

| Label | Means | Python, leading names | JS, leading names |
| --- | --- | --- | --- |
| `ingest` | data enters the cell from outside its source | `pd.read_*`, `open` with no mode or a read mode, `Path.read_text`/`read_bytes`, `json.load`, `ml.table`, `ml.fetch`; the `tables` argument | `ml.table`, `ml.fetch`, `fetch`, `ml.fs.readFile`, a `@tool:` or `@file:` dereference |
| `parse` | text is turned into records by hand | `io.StringIO(`, `csv.reader`, `json.loads`, `splitlines`, a `split` on a line or field separator; `map` over such a `split` is part of the parse | a `split` on `"\n"` or `","`, `JSON.parse`; a `map` chained on such a `split`, and a call that feeds one (`txt.trim().split("\n")`), is part of the parse, not `transform` |
| `list` | file-system metadata is read | `os.listdir`, `os.walk`, `os.scandir`, `glob`, `Path.iterdir`/`glob`/`rglob`, `os.path.exists`/`isfile`/`isdir`, `os.stat` | `ml.fs.readdir`, `ml.fs.stat`, a read of `ml.current.files` or `ml.current.attachments` (`list` only, not also `probe`) |
| `probe` | the cell asks what its environment is | `globals()`, `locals()`, `vars()`, a bare `dir()`, `os.getcwd`, `os.environ`, `sys.version`, `sys.path`, `platform.*` | `typeof ml`, `Object.keys` of `globalThis` or `ml`, `navigator.*`, `location.*`, any other read of `ml.current` |
| `inspect` | a description of DATA is the cell's output | `head`, `tail`, `info`, `describe`, `dtypes`, `shape`, `columns`, `len`, `type`, `dir(x)`, where the value is printed, returned or a bare expression; the same name used inside a computation earns nothing | a bare or returned read of `length`, `textContent`, `outerHTML`, `Object.keys(x)` |
| `select` | rows or items are kept or dropped | boolean indexing, `loc`/`iloc`, `query`, `filter`, `nlargest`/`nsmallest`, a comprehension with `if` | `filter`, `find`, `querySelector(All)` with a selector that is not a bare tag or id |
| `transform` | values are changed, same cardinality | assignment to a column or key, `assign`, `apply`, `map`, `astype`, `to_datetime`/`to_numeric`, the `.str` accessor, `merge`, `sort_values`, `sorted`, `pivot`, `melt`, `cumsum`/`shift`/`diff`/`rank` | `map` (but see `parse`), `sort`, string and array reshaping |
| `aggregate` | many values become fewer | `sum`, `mean`, `count`, `min`/`max` (methods and builtins), `groupby`, `value_counts`, `agg`, `idxmax`/`idxmin`, `pivot_table`, `crosstab`, a `+=` inside a loop | `reduce`, `Math.max`/`min` over a spread, a `for…of` that accumulates |
| `report` | the result is rendered for a reader | `to_markdown`, `to_string`, `to_dict`, `json.dumps`, `to_csv()`/`to_excel()` with no target (they return the text), a formatted `print` of a computed value | `JSON.stringify` of the result, a template string built for return |
| `dom-read` | the page is read | none | any read on `document` or an element |
| `dom-act` | the page is changed or driven | none | a write to the DOM, `click`, `dispatchEvent`, a form value set |
| `write` | a file is written | `to_csv` and kin given a target, `open` with a write mode, `Path.write_*` | `ml.fs.writeFile`, `ml.fs.appendFile`, `ml.sh.put` |
| `shell` | a program is run | `ml.sh.*`, `subprocess` | `ml.sh.*` |
| `plot` | a picture is drawn | `matplotlib`, `.plot(` | a canvas or SVG draw |
| `define` | a function or class is bound to a name | a `def`, a `class`, a `lambda` ASSIGNED to a name; an inline `lambda` argument is not | a function or class declaration, an arrow assigned to a name |

Structural flags, reported beside the labels: `loop` (`for`, `while`, a comprehension), `try`, `import` (with the
module names), `returns` (the cell ends in a `return` or a bare expression), `by-argument`, `lines`.

- **Rulings on the bench lane's objections (the coordinator, 2026-11-24, against its probe of the 371 Python and 344
  JS baseline cells).** `len` alone, printed or returned, is `inspect` and not `aggregate`. `idxmax` and `idxmin`
  reduce, so `aggregate`; `nlargest` and `nsmallest` return rows, so `select`. `pivot_table` and `crosstab` aggregate;
  `pivot`, `melt` and the window operations keep cardinality, so `transform`. A bare `return` earns the `returns` flag
  and no label. Hand-parsing is its own label because it is the behaviour of interest: in the baseline about 121 of
  344 JS cells split CSV text by hand.

- **Tests.** A fixture corpus of at least 60 cells, 30 per language, with expected label sets; every label has a
  positive and a negative case in each language it applies to. Cells come from the bench's recorded runs where they
  exist. A label the baseline never shows (`shell`, `plot`, `dom-act`, Python `write`) takes a hand-written minimal
  cell, marked synthetic in the fixture.

- **First use.** The bench's baseline (114 runs: 371 `python_exec` cells and 344 `exec` cells), reported as labels by
  language by stratum, beside half 1's facts once those exist: which kind of step the model gives to which language,
  and which kinds run outside.

## Open

- Whether the sidebar shows the facts (a dev-view line on a step). Not asked for; the export and the run log are the
  ruling.

- Whether a `not-run` cell's refused ARGUMENT text is kept beside `why.name`. Default: no, the step's `arguments`
  already holds it.
