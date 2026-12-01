---
name: notebooks
description: Keep a complex multi-file analysis (bench sweeps, model comparisons) as a Jupyter notebook in notebooks/<topic>/: a make-<name>.py generator, inputs pinned with wmlnb.extract, run headless with scripts/nb.mjs, checked by check-notebooks. Use when an analysis spans several files and is worth keeping but is not a feature of the bench.
---

# Notebooks

The rules and why: `docs/dev/notebooks.md`. The commands:

```bash
node scripts/nb.mjs setup                                # once PER CHECKOUT: its own .venv (never symlink one)
node scripts/nb.mjs make notebooks/bench/<name>.ipynb    # run make-<name>.py, then execute the notebook
node scripts/nb.mjs run notebooks/bench/<name>.ipynb     # execute only (outputs written back; exit 1 if a cell raised)
NB_REFRESH=1 node scripts/nb.mjs run …                   # re-extract the pinned inputs from their source
node scripts/check-notebooks.mjs                         # what the hook and CI check
```

`nb: .venv is …, which is not this checkout's` or `wmlnb.extract: … is outside this checkout` means the environment
came from another clone, so the notebook would read and write that clone's pinned extracts: remove this checkout's
`.venv` and run `node scripts/nb.mjs setup` here.

Inputs: `wmlnb.find_sweep(name)` for a sweep's folder (any clone), `wmlnb.store()` for the bench store on mlbox as
DuckDB (views `scores`, `calls`, `price_snapshots`, `box_frames`; pattern: `notebooks/bench/make-store-tour.py`).

A new notebook: copy `notebooks/bench/make-prompt-cuts2.py` as the pattern (a markdown cell with the question, a
setup cell, `wmlnb.extract` for the rows, then one cell per table), add a line for it to the folder's README, run
`make`, and commit the generator, the `.ipynb` and its `data/<name>/` together. Edit the generator, never the notebook.
