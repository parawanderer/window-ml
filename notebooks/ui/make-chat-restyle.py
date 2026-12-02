"""make-chat-restyle.py — builds chat-restyle.ipynb: what two style dirtiers cost the calm chat page while a run streams
(a `:has()` anchored on the page root, an inherited animated custom property), what removing each saves, and the frame
bound that follows for the two-execs spec.

    node scripts/nb.mjs make notebooks/ui/chat-restyle.ipynb

The cells are written here; edit this file, not the notebook. The rows come from data/chat-restyle/, pinned from the
measuring runs' dumps (NB_REFRESH=1 reads them again from RESTYLE_DUMPS, the folder the runs wrote).
"""

from pathlib import Path

import nbformat as nbf

HERE = Path(__file__).resolve().parent
cells = []
md = lambda s: cells.append(nbf.v4.new_markdown_cell(s.strip()))
code = lambda s: cells.append(nbf.v4.new_code_cell(s.strip()))

md("""
# The calm chat page's style recalcs while a run streams

A run approved on the calm chat page streams two `python_exec` cells. Under 4x CPU throttling the 1.5 s after the
first approval held about 1.5 s of main-thread tasks, and the forced style flushes in them were charged to whichever
script read layout first, so gating those reads moved the cost without removing it. A devtools trace put the cost in
style recalculation (~830 ms, ~104k elements restyled; layout ~80 ms) and named two dirtiers:

1. **`:has()` anchored on the page root.** `.chat:has(.chat-start-field)` and three `.chat-main:has(> …)` rules. Every
   insert, remove and class write under `.chat` or `.chat-main` re-matches them and restyles the whole subtree
   (41 recalcs of 500+ elements in the window).
2. **`--busy-fade`, an inherited registered property animated on a pending step.** It changes every frame, so every
   element under the step is restyled every frame: ~800 per open cell, ~1,900 with two.

The change: (i) classes the components set (`start-field` on `.chat`, `has-corner`, `has-corner-files`, `has-waiting`
on `.chat-main`) replace the root `:has()` rules; (ii) every child of a pending step off the path to its dot sets its
own `--busy-fade`, so the inherited change stops there and the rail and the dot still read one clock.

Builds: **base** (main at 4804d2ac), **i** (base + (i)), **ii** (base + (i) + (ii)). Ten alternating runs of each at 4x,
ten more of ii at 4x (twenty for the bound), ten of ii at 1x. Per run and per approval (a1, a2), over the 1.5 s after
the click: the long-animation-frame total and its style+layout part, the number of long frames, and the longest gap
between two `requestAnimationFrame` callbacks.
""")

code("""
import json, os, re
from pathlib import Path
import numpy as np
import pandas as pd
import wmlnb

HERE = wmlnb.ROOT / "notebooks" / "ui"
DATA = HERE / "data" / "chat-restyle"
SRC = Path(os.environ.get("RESTYLE_DUMPS", "/nonexistent"))
WINDOW = 1500

def runs():
    rows = []
    for f in sorted((SRC / "ab").glob("*.json")):
        m = re.match(r"(base|i|ii|ii1x)-(\\d)x-(\\d+)\\.json$", f.name)
        if not m:
            continue
        build, cpu = ("ii", 1) if m[1] == "ii1x" else (m[1], int(m[2]))
        d = json.loads(f.read_text())
        for mark in ("a1", "a2"):
            t0 = d["marks"][mark]
            lf = [e for e in d["loaf"] if t0 <= e["start"] < t0 + WINDOW]
            raf = [t for t in d["raf"] if t0 <= t < t0 + WINDOW]
            rows.append({"build": build, "cpu": cpu, "run": m[3], "mark": mark,
                         "loaf_ms": sum(e["dur"] for e in lf),
                         "style_layout_ms": sum(e["start"] + e["dur"] - e["style"] for e in lf if e["style"] > 0),
                         "long_frames": len(lf),
                         "max_gap_ms": max((b - a for a, b in zip(raf, raf[1:])), default=0)})
    return rows

def traces():
    rows = []
    for f in sorted((SRC / "tr").glob("*-trace-*.json")):
        build = f.name.split("-trace-")[0]
        ev = json.loads(f.read_text())
        start = next(e for e in ev if e["name"] == "TracingStartedInBrowser")
        pid = next(fr["processId"] for fr in start["args"]["data"]["frames"] if "chat.html" in fr.get("url", ""))
        mine = [e for e in ev if e.get("pid") == pid]
        ult = [e for e in mine if e["name"] == "UpdateLayoutTree" and e.get("ph") == "X"]
        lay = [e for e in mine if e["name"] == "Layout" and e.get("ph") == "X"]
        morph = [e["ts"] for e in mine if e["name"] == "StyleRecalcInvalidationTracking"
                 and e.get("args", {}).get("data", {}).get("nodeName") == "SPAN" and e["args"]["data"].get("reason") == "Animation"]
        m0, m1 = (min(morph), max(morph)) if morph else (0, -1)
        inm = [e for e in ult if m0 <= e["ts"] <= m1]
        n = lambda xs: sum(e.get("args", {}).get("elementCount", 0) or 0 for e in xs)
        ms = lambda xs: sum(e.get("dur", 0) for e in xs) / 1000
        rows.append({"build": build, "recalcs": len(ult), "recalc_ms": round(ms(ult), 1), "elements": n(ult),
                     "big_recalcs": sum(1 for e in ult if (e.get("args", {}).get("elementCount") or 0) >= 500),
                     "layout_ms": round(ms(lay), 1), "morph_recalc_ms": round(ms(inm), 1), "morph_elements": n(inm)})
    return rows

R = pd.DataFrame(wmlnb.extract(DATA / "runs.json", runs, source={"dumps": "ab/<build>-<cpu>x-<ts>.json", "spec": "zz-measure-two-execs.spec.mjs (E2E_CPU, E2E_DIST, E2E_DUMP)", "window_ms": WINDOW}))
T = pd.DataFrame(wmlnb.extract(DATA / "traces.json", traces, source={"dumps": "tr/<build>-trace-<ts>.json", "spec": "zz-measure-two-execs.spec.mjs with E2E_TRACE=1, 4x"}))
pd.DataFrame(wmlnb.provenance(DATA / "runs.json", DATA / "traces.json"))
""")

md("## Per build at 4x: median, p90 and max over the first ten alternating runs of each")

code("""
q = lambda p: (lambda s: s.quantile(p, interpolation="lower"))
ab = R[(R.cpu == 4)].copy()
ab["k"] = ab.groupby(["build", "mark"]).cumcount()
ab = ab[ab.k < 10]
summary = ab.groupby(["mark", "build"])[["loaf_ms", "style_layout_ms", "long_frames", "max_gap_ms"]].agg(["median", q(.9), "max"]).round(0)
summary.columns = [f"{a} {('p90' if b == '<lambda_0>' else b)}" for a, b in summary.columns]
summary.reindex(["base", "i", "ii"], level=1)
""")

md("## The traces: one 4x run per build")

code("""
T.set_index("build").reindex(["base", "i", "ii"])
""")

md("""
## What is left: the code morph

After (i) and (ii), the recalcs during the code morph (374 glyph spans, each with its own `animate()`) are this share
of the window's. The morph is not changed here.
""")

code("""
t = T.set_index("build")
pd.DataFrame({"morph share of recalc ms": (t.morph_recalc_ms / t.recalc_ms).round(2), "morph share of elements": (t.morph_elements / t.elements).round(2)}).reindex(["base", "i", "ii"])
""")

md("""
## The bound for the two-execs spec

The longest gap between two drawn frames, in either approval's window, per run of ii. Agreed rule: B = 1.5 x the max
over twenty 4x runs, rounded up to a multiple of 16.7 ms, floor 50 ms; no assertion if B > 100 ms. At 1x, at most 34 ms.
""")

code("""
ii4 = R[(R.build == "ii") & (R.cpu == 4)].groupby("run").max_gap_ms.max()
ii1 = R[(R.build == "ii") & (R.cpu == 1)].groupby("run").max_gap_ms.max()
FRAME = 1000 / 60
B = max(50.0, np.ceil(1.5 * ii4.max() / FRAME) * FRAME)
pd.DataFrame([
    {"cpu": "4x", "runs": len(ii4), "max gap ms": round(ii4.max(), 1), "B ms": round(B, 1), "asserted": B <= 100},
    {"cpu": "1x", "runs": len(ii1), "max gap ms": round(ii1.max(), 1), "B ms": 34.0, "asserted": ii1.max() <= 34},
])
""")

nb = nbf.v4.new_notebook()
nb.cells = cells
nb.metadata["kernelspec"] = {"name": "python3", "display_name": "Python 3", "language": "python"}
nbf.write(nb, HERE / "chat-restyle.ipynb")
