"""make-corpus-baseline.py — builds corpus-baseline.ipynb: the table-work corpus's first sweep (qwen3.8, as shipped), cell
by cell: which python_exec calls never ran and why, which ran inside the read-only dialect, where in a run the asked
cells fall relative to the first load of the data, and how faithfully the offline replay reproduces each cell.

    node scripts/nb.mjs make notebooks/python-dialect/corpus-baseline.ipynb

The cells are written here; edit this file, not the notebook. The rows come from data/corpus-baseline/, extracted by
corpus-baseline/read.py from the sweep `corpus` (NB_REFRESH=1 reads it again). The sweep's own files hold cell code; the
extract holds labels decided from it, never the code.
"""

from pathlib import Path

import nbformat as nbf

HERE = Path(__file__).resolve().parent
cells = []
md = lambda s: cells.append(nbf.v4.new_markdown_cell(s.strip()))
code = lambda s: cells.append(nbf.v4.new_code_cell(s.strip()))

md("""
# The table-work corpus, baseline: qwen3.8 as shipped

One model, `qwen3.8-flash-next:vision` (served context 262,144 tokens, `think` unset), on the 38 corpus tasks
(`examples/corpus/tables.mjs`, corpus version 1: 28 with attached files, 4 inline, 6 in the forms stratum) x 3 repeats, on
build `9be83ae0`, replayed offline on core `pyodide-restricted-314.0.3-35bd1d69`.

**Label: "model told: stateless, no filesystem (defect)".** Every run here was person-started, and every one was given the
page-hosted `python_exec` description ("No network or filesystem here", "Each call is STATELESS", no `keep`), although the
runs had a `/files/attached/<id>/<name>` mount and kept their namespace across cells. So what this sweep shows about
re-reading data and probing the filesystem is consistent with what the model was told, and is not evidence about the model.
It is the "before" of two reruns: A after the description fix alone, B after that plus `read_csv` of `/files` inside the
dialect and a refusal text naming the `@file` forms.

The questions: (1) of the calls the model made, how many never ran, and why; (2) how many ran inside the dialect, over
the cells that ran; (3) where the asked cells fall relative to the first load of the data (GET and ON, defined below);
(4) which cells the offline replay does not reproduce; (5) whether the forms stratum measured loops at all.
""")

code("""
import json, sys
from collections import Counter
import pandas as pd
import wmlnb

HERE = wmlnb.ROOT / "notebooks" / "python-dialect"
sys.path.insert(0, str(HERE / "corpus-baseline"))
import read

DATA = HERE / "data" / "corpus-baseline"
pd.set_option("display.width", 160, "display.max_colwidth", 120, "display.max_rows", 80)
SOURCE = {"sweep": "corpus", "reader": "notebooks/python-dialect/corpus-baseline/read.py",
          "replay": "tests/e2e/bench/corpus-replay.mjs over notebooks/python-dialect/cell-replay/replay.mjs (#2124 at aef9a8eb)",
          "privacy": "labels only: no cell code"}
_all = None
def part(name):
    def fn():
        global _all
        _all = _all or read.read(wmlnb.find_sweep("corpus"))
        return _all[name]
    return wmlnb.extract(DATA / f"{name}.json", fn, source=SOURCE)

cells = pd.DataFrame(part("cells"))
runs = pd.DataFrame(part("runs"))
mism = pd.DataFrame(part("mismatches"))
energy = part("energy")
STRATUM = cells.groupby("run").stratum.first()
runs["stratum"] = runs.task.map(cells.groupby("task").stratum.first())
pd.DataFrame(wmlnb.provenance(*(DATA / f"{n}.json" for n in ("cells", "runs", "mismatches", "energy"))))
""")

md("""
## The runs

A run is right when its final answer states every fact of the task's one answer (`corpusRight`). A fault is a run that
did not finish. Energy is provisional: the sweep's rest baseline has a known bug, so the figure above rest may move.
""")

code("""
t = runs.groupby("stratum").agg(runs=("run", "size"), right=("right", "sum"), finished=("ok", "sum"),
                                 python_exec=("python_exec", "sum"), exec=("exec", "sum"), dereference=("dereference", "sum"))
t.loc["all"] = t.sum()
print(f"energy (provisional): {energy['Wh']:.0f} Wh over {energy['runs']} runs, {energy['aboveWh']:.0f} Wh above rest; basis {energy['basis']}")
print("faults:", runs[~runs.ok][["task", "repeat", "error"]].to_dict("records"))
print("runs with no python_exec call:", runs[runs.python_exec == 0][["task", "repeat", "right"]].to_dict("records"))
t
""")

md("""
## 1. Calls that never ran

A python_exec call **did not run** when its arguments were refused before any code ran: the result is the tool's own
error (`Error: ml.pythonExec …` or `Error: pythonExec …`), though the step is recorded `approval: "sandbox"`. The
denominator is every python_exec call the runs made (371). Each not-run call falls in exactly one of the coordinator's
four bins; the table counts all four, so the zero rows are counted, not omitted.
""")

code("""
n = len(cells)
nr = cells[cells.outcome == "not run"]
bins = pd.DataFrame([
    {"bin": "asked, and not approved", "cells": 0, "why": "every approval in a bench run is automatic; no asked cell was left unanswered"},
    {"bin": "refused before the gate", "cells": len(nr), "why": "the `tables` argument was refused before any code ran (causes below)"},
    {"bin": "the run ended first", "cells": 0, "why": "every call in the export has a result"},
    {"bin": "other", "cells": 0, "why": ""},
])
bins["share of all calls"] = (bins.cells / n).map("{:.1%}".format)
print(f"{len(nr)} of {n} python_exec calls did not run ({len(nr)/n:.1%}); {cells.run.nunique()} runs made a call, "
      f"{nr.run.nunique()} of them made at least one that did not run")
bins
""")

code("""
c = nr.not_run_cause.value_counts().rename_axis("cause (the refusal's text)").to_frame("cells")
c["share of not-run"] = (c.cells / len(nr)).map("{:.1%}".format)
c
""")

md("""
128 of the 145 are one form: an `@file:<id>` pointer, from the attachment framing, passed in `tables` and read as a CSS
selector. The framing names `dereference(@file:…)` and the `tables` description lists no `@file` source, so the model had
no text that said this does not work. What came after each not-run call, by the outcome of the run's next python_exec
call:
""")

code("""
pd.crosstab(nr.stratum, nr.next_outcome, margins=True)
""")

code("""
by = cells.assign(nr=cells.outcome == "not run").groupby("stratum").agg(calls=("nr", "size"), not_run=("nr", "sum"))
by["share"] = (by.not_run / by.calls).map("{:.0%}".format)
by
""")

md("""
## 2. Inside the dialect, over the cells that ran

**Class A** (ruling 102): a cell that finished inside the dialect with no earlier cell of its run outside it. A not-run
call neither enters nor leaves class A, so the share is taken over the cells that ran, with the not-run count beside it.
""")

code("""
ran = cells[cells.outcome != "not run"]
t = ran.groupby("stratum").agg(ran=("cell", "size"), inside=("outcome", lambda s: (s == "inside").sum()), classA=("classA", "sum"))
t["not run"] = nr.groupby("stratum").size()
t.loc["all"] = t.sum()
t["class A share"] = (t.classA / t.ran).map("{:.1%}".format)
t
""")

md("""
## 3. Before and after the first load

A cell **loads** when it ran, did not raise, and calls a reader (`read_csv(`, `read_table(`, `open(`, `StringIO(`).

- **GET**: an asked cell at or before its run's first loading cell (every asked cell of a run with no loading cell is GET).
- **ON**: an asked cell after its run's first loading cell.

Every asked cell is in exactly one of GET and ON, and in exactly one refusal bin: the bins are rules tried in a fixed
order (`read.ask_bin`) and the first that matches its refusal line decides it. Cells inside the dialect and calls that
did not run are in no bin. The check below asserts both.
""")

code("""
asked = cells[cells.outcome == "asked"]
assert asked.phase.isin(["GET", "ON"]).all() and asked.bin.notna().all() and cells[cells.outcome != "asked"].phase.isna().all()
x = pd.crosstab(asked.bin, asked.phase, margins=True)
x
""")

code("""
first = {}
for run, g in cells.sort_values("cell").groupby("run"):
    hit = g.reset_index(drop=True).index[g.loads.values]
    first[run] = int(hit[0]) if len(hit) else None
f = pd.Series(first)
t = pd.DataFrame({"stratum": STRATUM, "first load at cell": f})
s = t.groupby("stratum").agg(runs_with_a_call=("first load at cell", "size"), loading_in_python=("first load at cell", "count"),
                              median_cells_before=("first load at cell", "median"))
r = runs.assign(js=runs.exec + runs.dereference).groupby("stratum").js.agg(["mean", "median"]).round(1)
s.join(r.rename(columns={"mean": "JS calls per run (mean)", "median": "(median)"}))
""")

md("""
JS calls are `exec` plus `dereference`. Most runs that never loaded the data in Python still answered: they read it with
JavaScript (`ml.dereference`, `ml.fs.readFile`) or with `dereference` and did the arithmetic there.
""")

md("""
## 4. Cells the replay does not reproduce

The replay runs each recorded cell on the core, in order, in a fresh namespace per run, with the run's attachments
mounted read-only at `/files/attached/<id>/<name>`. A cell is **faithful** when the replay agrees with the run on whether it
finished inside or asked, on whether it raised, and when the replay's stdout is contained in what the run saw. The table
lists every unfaithful cell with the first line that differs. One more cell, a write to `/files`, matched once the
replay's copy was made read-only as the real mount is (#2124); it is faithful here. The listing and set-order cells are
kept unfaithful: sorting their output would hide that the replay's filesystem and hash seed are not the run's.
""")

code("""
f = cells[cells.fidelity.notna()]
print(f"faithful {int(f.fidelity.sum())} of {len(f)} cells that ran")
print(mism.kind.value_counts().to_string())
mism.sort_values(["kind", "task", "cell"])[["kind", "task", "repeat", "cell", "failed", "replay_line", "live_line"]]
""")

md("""
## 5. The forms stratum: were loops measured?

The six forms tasks each invite one form (`invites`: three `while`, one recursion, one class, one generator), and name
none. Below: per task, what the cells that ran contain (a syntactic look at the text, several forms per cell), and the
refusal bins of those that asked.
""")

code("""
fm = cells[(cells.stratum == "forms") & (cells.outcome != "not run")]
INV = {"forms-double-weeks": "while", "forms-ship-backlog": "while", "forms-cumulative-threshold": "while",
       "forms-org-depth": "recursion", "forms-store-balance": "class", "forms-chunk-max": "generator"}
rows = []
for t, inv in INV.items():
    g = fm[fm.task == t]
    all_ = cells[(cells.stratum == "forms") & (cells.task == t)]
    rows.append({"task": t, "invites": inv, "calls": len(all_), "ran": len(g),
                 "forms in the text": dict(Counter(x for fs in g.forms for x in fs)), "bins": dict(Counter(g.bin.dropna())),
                 "right": f"{int(runs[runs.task == t].right.sum())}/{(runs.task == t).sum()}"})
print("forms-cumulative-threshold, JS calls per run:", runs[runs.task == "forms-cumulative-threshold"][["repeat", "exec", "dereference", "right"]].to_dict("records"))
pd.DataFrame(rows)
""")

md("""
It did not measure loops. Across 18 runs, 2 cells contain a `while` (both in `forms-org-depth`, both asked for it), the
4 functions defined in a cell call no function of their own name (no recursion), no cell defines a class or a generator,
and 17 runs were right anyway. Two reasons, both visible above. Most cells that ran asked for the data first (the reader
and `os`/`glob` bins), before any loop. And where a closed form exists the model took it: 3 of the 4 cells that ran in
`forms-double-weeks` use a logarithm, and `forms-cumulative-threshold` made 4 calls, none of which ran, and was answered
with JavaScript.

### Proposal (for Shane; the corpus is not changed until then)

1. **Look at rerun B first.** B fixes the description and admits `read_csv` of `/files`, so the reader and `os` bins that
   come before any loop should empty. If the invited forms still do not appear in B, the tasks are the cause, not ingest.
2. **Then replace the tasks that have a closed form** (`forms-double-weeks`, `forms-cumulative-threshold`) with ones whose
   stopping point depends on state the data does not give in one pass: a queue or inventory simulation with a per-step
   rule (as `forms-ship-backlog` already is), a walk over a graph of unknown depth with the table sent inline (so the walk
   and not the read is the work), an iteration to convergence. Each keeps one answer and names no form, as now.
3. **Score the stratum by form, not by answer:** per task, the share of runs in which a cell with the invited form ran,
   from the offline cell classifier when it lands (multi-label, so a cell with both `for` and `while` counts for both).
   A forms task whose invited form never appears in two reruns is dropped rather than kept as a right-answer task.

A changed task bumps `CORPUS_VERSION`, so its runs are not compared with these.
""")

nb = nbf.v4.new_notebook(cells=cells)
nb.metadata["kernelspec"] = {"display_name": "Python 3", "language": "python", "name": "python3"}
nbf.write(nb, HERE / "corpus-baseline.ipynb")
print("wrote", HERE / "corpus-baseline.ipynb")
