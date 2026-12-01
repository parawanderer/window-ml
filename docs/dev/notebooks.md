# Notebooks: analyses worth keeping

An analysis that is complex, spans several files and is worth keeping, but is not a feature of a tool, goes in a
Jupyter notebook under `notebooks/<topic>/`. Anything reusable (a column, a score, a report section) goes into the tool
itself instead. The convention is mlbox's, which has worked there for months; the changes below are the ones it said
it would make if it started again.

**A measurement a decision rests on is a notebook too, however small** (Shane, 2026-10-22). A runtime performance check
may start as a throwaway script; once a default, a ruling or a cited figure is decided from its numbers, it is
committed here, in Python or calling the JS scripts that do the timing, with its outputs kept and prose saying what
was decided and why.

## The rules

- **A notebook keeps the numbers; prose keeps the argument.** A PR description, a spec or `PROMPT_BUDGET.md` cites the
  notebook (and its section) for a figure rather than pasting a table that Python did not compute.
- **Generated, not hand-edited.** Each notebook has `make-<name>.py` beside it that writes its cells with `nbformat`.
  The generator is the file you edit and the diff reviewers read; the `.ipynb` is the executed record. Both are committed.
- **Committed with outputs**, so a reader sees the results on GitHub without running anything. A notebook's own diff is
  unreadable, and that is accepted: the generator's diff is the one reviewed.
- **Inputs are pinned by extraction.** The bench databases and run folders are gitignored, one copy per checkout, and
  change with every sweep. A notebook reads its rows through `wmlnb.extract(path, fn, source=...)`, which keeps them
  in a committed `data/<name>/` file with what they were read from, the commit and the time; later runs read the
  file. `NB_REFRESH=1` reads the source again. The first cell shows `wmlnb.provenance(...)`.
- **Run headless, never typed in.** `node scripts/nb.mjs run <path>` (or `make <path>` to regenerate first) executes
  it with nbclient and writes the outputs back. `scripts/check-notebooks.mjs` (pre-commit and CI) refuses a notebook
  without nbclient's execution timestamps on every code cell, with execution counts that skip, or with an error
  output, and one its folder's README does not name.
- **One environment.** `notebooks/pyproject.toml` with a committed `uv.lock`; `node scripts/nb.mjs setup` builds the
  root `.venv` (the kernel VS Code offers). Add a dependency there, never with `uv pip install`. The standard set is
  pandas, numpy, scipy and matplotlib; SQLite is read with `wmlnb.open_ro`, which is safe while a sweep writes.
- **Sweeps and the store.** `wmlnb.find_sweep(name)` finds a sweep's folder in this checkout, in `bench-pool/`, or in
  a sibling `window-ml*` clone, never a hard-coded path. `wmlnb.store()` opens the bench store on mlbox
  (`tests/e2e/bench/sync.mjs`) as DuckDB with the store's own `views.sql` loaded (`scores`, `calls`,
  `price_snapshots`, `box_frames`, one row per key); query those views inside `extract`, never `read_parquet` over
  the objects, which can hold a row twice. It reads `BENCH_STORE_*` from `.env`; its errors never name the endpoint or
  key, and a notebook must not print them either. `store-tour.ipynb` is the pattern.
- **Plot from the extract**, so a plot can always be redrawn; keep large images out.

## What the check does not do

It stops a stale notebook (outputs kept while cells changed) and outputs typed into the JSON. It does not stop a forged
one: anything with a shell can write the timestamps too. That needs the runtime to own the kernel and sign what ran,
which is `docs/spec/NOTEBOOK_TOOLING.md` (parked; its section 10 says what window.ml's runtime already provides).

## Traps

- **A generator that rebuilds cells must keep their metadata**, or a regenerated notebook loses its timestamps and the
  check fails (mlbox lost one notebook's evidence this way). The simple form: regenerate, then run.
- **The extract is the input.** Re-extracting after a sweep has been replaced changes the numbers; say so in the commit.
- **Each checkout has its OWN `.venv`.** The venv installs wmlnb editable, so `wmlnb.ROOT` is the checkout whose
  `notebooks/src` it points at: a `.venv` symlinked from another clone made a worktree's notebook write its pinned
  extract into the main clone (2026-11-29). `nb.mjs` refuses such a venv (`venvIssue`) and `wmlnb.extract` refuses a
  path outside the working directory's git checkout; the fix both name is `node scripts/nb.mjs setup` in this checkout,
  after removing its `.venv`. Symlink `node_modules`, never `.venv`.

- **A load generator is torn down by VERIFIED pid, never by a variable.** `jobs -p` inside the harness's zsh snapshot
  wrapper did not give the subshells' real pids, so `kill $LOAD_PIDS` was a no-op and six spinning shells, showing the
  outer argv in `ps`, sat under every timing on the machine for 27 hours (2026-10-20/21; the wrapper-mech A/A floor of
  1.29x is their upper bound). Before a timing run is called done: `pgrep` for the generator and assert zero, and the
  load average in the raw JSON.
