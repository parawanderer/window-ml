# Python dialect notebooks

The measurements behind the read-only Python dialect (`docs/spec/PYTHON_DIALECT.md`). Each notebook has a generator
beside it (`make-<name>.py`, the file to edit) and its pinned inputs under `data/<name>/`; its outputs under `data/`.

- [corpus-count.ipynb](corpus-count.ipynb): every real `python_exec` cell, parsed with `ast`: node types, imports,
  builtins, library methods, and the fraction of cells each candidate whitelist admits whole. Writes `data/whitelist.json`,
  `data/node-counts.json`, `data/method-counts.json` and the `data/manifest-pandas.json` /
  `data/manifest-numpy.json` / `data/manifest-stdlib.json` / `data/manifest-pil.json` name lists plus their
  `leaves` rows (effects, return marking and cost shapes, from `leafpass.py`), and `data/leaf-vocabulary.json`
  (what cells pass to name-resolving and callback-taking leaves). The extract holds features, never cell text (the
  repo is public). Generator: `make-corpus-count.py`; the reader is `corpus.py`; the second-pass table is
  `leafpass.py` (tests: `test_corpus.py`, `test_leafpass.py`).
- [wrapper-bench/](wrapper-bench/): the per-run MEM/OBJ wrapper install under wasm32 (lane 3, round 4). `node
  drive.mjs <rounds> <reps> <out.json> <label>=<coreDir>...` runs `one.mjs` in a fresh process per core per round,
  order alternating: a 1M-tuple plain loop before any restricted run, after one trivial run, metered, and after the
  metered runs (`after2`). `results.json` is the 12-round run of 2026-10-21 (`main` = fork 77376876, `perrun` = the
  rebased per-run branch); the table is in `docs/plan/repl/LANE_3_RESULT.md`. Not a notebook yet: no generator.
- [verify-cost/](verify-cost/): the memory cap's verify-on-return (fork #9), native and wasm32, full probe against the
  changed-top-only variant, with an A/A control (lane 12). See its README.
- [regex-cost.ipynb](regex-cost.ipynb): how many bound units one step of the dialect buys, to set
  `REGEX_UNITS_PER_STEP` (and check `_COUNTED_LOOP_WEIGHT`) for the Python port of the regex cost model: the interpreter's
  measured steps per second, then the ns per unit of `regex_work`'s bound for `re.search` / `re.findall` across
  worst-case, counted, ordinary and seeded random patterns, timed in Pyodide on the restricted-mode fork core, the
  units per step that implies, the margin of a power-of-two candidate, and the rows the bound under-prices. The
  timings come from `regex-cost/bench.py` (run by `regex-cost/one.mjs <coreDir> <fork Lib/restricted.py>`, since the
  core's own `restricted` lacks `regex_work`); inputs pinned in `data/regex-cost/bench.json`. Generator:
  `make-regex-cost.py`.
- [cell-replay.ipynb](cell-replay.ipynb): the python_exec cells real runs wrote (129 cells, 58 runs, six models, one task),
  replayed in order through the restricted-mode core's inside try, since no recorded run ever tried one inside: the share
  that finishes inside, the refusals by class from the fork's own text, cards per run, and the counterfactual with
  mutation of plain data the cell did not make permitted, the counterfactual with `pd.read_csv` served as ML_TABLE.md's
  ruling 71 serves it (each call classed by its source), and a syntactic count (`cell-replay/stores.py`) of the stores
  behind each first refusal. The replay is `cell-replay/replay.mjs`; its extracts in
  `data/cell-replay/` hold features, never cell text. Generator: `make-cell-replay.py`.
  A change to `replay.mjs` keeps its default modes' rows: `cell-replay/guard.mjs <run.json>...` replays each with the
  working copy and with origin/main's and compares them. Its other options (`--all-cells`, `--files`, `--capture`,
  `--replace`, `--count-steps`, `--admit`) serve the bench's rewrite test (`corpus-replay.mjs`, on the corpus branch).
- [`reshape-edits.ipynb`](reshape-edits.ipynb): on the reshaping bench's multi-cell task (`reshape.bench.ts`), which
  python_exec cells finish inside the dialect, why the rest ask, and for each refused edit who made the value: the
  injected table, an earlier inside cell, an earlier asked cell, or an alias. A skeleton until the sweep runs (after the
  widened vocabulary is on main); its classifier is checked on the cells of `tests/e2e/python-dialect-edits.spec.mjs`.
  Reader: `reshape-edits/provenance.py`; rows pinned in `data/reshape-edits/cells.json`. Generator: `make-reshape-edits.py`.
- [os-cost.ipynb](os-cost.ipynb): do `DIR_ENTRY_STEPS`, `FILE_BYTES_PER_STEP` (`python-dialect-run.ts`) and `DIR_PAGE`
  (`files-mount.ts`) cover the time the os subset's calls take? The interpreter's ns per step (the cheapest step, an
  empty loop, is the strict basis), `os.listdir` / `os.scandir` / `os.walk` / `glob.glob` / `Path.iterdir` in ns per entry on MEMFS
  directories of 10 to 10,000 names as step-equivalents, `Path.read_bytes` / `read_text` as bytes per step, and the
  `/files` page overcharge as arithmetic. Timings come from `os-cost/bench.py` (run by `os-cost/one.mjs`, from the repo
  root, on `dist/pyodide`); inputs pinned in `data/os-cost/bench.json`. Generator: `make-os-cost.py`.
- [corpus-baseline.ipynb](corpus-baseline.ipynb): the table-work corpus's first sweep (qwen3.8, 38 tasks x 3, the build
  that gave every person-started run the stateless, no-filesystem `python_exec` text), cell by cell: the calls that never
  ran and their causes, class A over the cells that ran, the asked cells before (GET) and after (ON) the first load of the
  data, every cell the offline replay does not reproduce with the line that differs, and whether the forms stratum
  measured loops, with a proposal for it. Reader: `corpus-baseline/read.py`; labels pinned in `data/corpus-baseline/`,
  never cell code. Generator: `make-corpus-baseline.py`.
