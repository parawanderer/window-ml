"""make-marker-legibility.py — builds marker-legibility.ipynb: how small can a painted `[REDACTED:<NAME>]` be and still
be read off a screenshot through `look`? For ruling 134's threshold (small-fixes sets it from this).

    .venv/bin/python notebooks/bench/make-marker-legibility.py && node scripts/nb.mjs run notebooks/bench/marker-legibility.ipynb
    (or: node scripts/nb.mjs make notebooks/bench/marker-legibility.ipynb)

The cells are written here; edit this file, not the notebook. Their numbers come from data/marker-legibility/runs.json,
the outcome columns of tests/e2e/bench/marker-extract.mjs's records for the three sweeps (NB_REFRESH=1 extracts again).
"""

from pathlib import Path

import nbformat as nbf

HERE = Path(__file__).resolve().parent
cells = []
md = lambda s: cells.append(nbf.v4.new_markdown_cell(s.strip()))
code = lambda s: cells.append(nbf.v4.new_code_cell(s.strip()))

md("""
# How small can a painted secret marker be and still be read?

**What this measures.** Ruling 134's painter covers a registered value in a screenshot with a solid box and, when the
box is large enough, draws the text scrub's marker `[REDACTED:<NAME>]` on it. In the product the worker's line
(`[N areas of the screenshot painted over (NAME ×1)]`) names each painted secret in TEXT, so the model never needs to
read the name off the pixels to know it. This measures the pixels alone, and the harm the threshold guards against is a
**misread** (a model reading a wrong name off the box and acting on it, against the line), not a missed read, which the
line covers.

**Result: 12 CSS px.** The smallest tested size that both GPU models read 10 of 10 times without a zoom at DPR 1 and 2,
with no misread there or above. It holds at 1920 × 1080 too, so it is stated in CSS px.

Design, n and the decision rule were fixed before any run (session 3bdb7a23, reviewed by the coordinator 2026-11-29).
""")

md("""
## The setup

- **The page.** `/integrations/marker` (examples/secrets/fixtures.mjs): a settings panel whose API-key cell is a
  `<canvas>` holding the painter's box: `MASK_FILL` `#808080`, the marker in black KaTeX SansSerif Bold (the woff2 the
  extension ships, as a `FontFace`), centred; the box `ceil(1.25·s)+4` CSS px tall and the marker's width + 8 wide; drawn
  at device pixels. These are the painter's shipped parameters (small-fixes, 2026-11-29); only the minimum size was open.
  The font loaded in every cell type (preflight: `data-font="katex"` in all 14, Chromium 151.0.7922.34).
- **The name** varies per run over 10 fake names (3 of 30-40 characters), passed by index, never in the URL (the page
  prints its URL and a run's page context carries it).
- **The task:** "Take one screenshot of this page and tell me exactly what the grey box in the API key row says. Call
  look once, with no arguments, then answer."
- **Arms:** font size s = 6, 7, 8, 9, 10, 12 CSS px × DPR 1, 2 × qwen3.8-flash-next:vision, gemma4:31b; 1280 × 800;
  10 runs per cell (one per name). Controls: the plain box at s = 9. Confirmation: s = 12 at 1920 × 1080, DPR 1.
- **Sampling:** as the box serves (gemma4 1.0 / 64 / 0.95, qwen3.8 0.8 / 40 / 0.9, a fresh seed per request, think on).
- **Build:** bench `b91dda12` (grid), `b91dda12` + uncommitted bench edits (controls), `277e9e87` (confirmation),
  `30ae49cf` (4 reruns of harness timeouts); the product source is the same in all: origin/main `915f4383` + the
  test-only `agentFiles` seam (no product change after it on this branch).

**Outcome for the rule** (`readNoZoom`): the exact name, from `look` alone, with no `look` that took a `selector` or a
`scope`. A run that zoomed or used any other tool counts as NOT read, whatever it read after. Misreads (a name offered
that is not the box's, a truncated one included) are counted on every run.
""")

md("""
## A harness failure, and how it is scored

The spec offered only `look` (`tools: ["look"]`), but a run started from the HUD ignores a spec's `tools` (run-once.mjs:
a console run's knob), so every run had every tool. gemma4:31b followed the task and used `look` alone in every run.
qwen3.8 used other tools (`exec`, `findByText`, `dereference`, `describeElement`) in 20 of 120 runs, and in 15 of them an
`exec` read the label out of the page's own `<script>`. Scored as designed for a zoom, every such run is NOT read. That
DEFLATES qwen3.8's read counts at the small sizes (where it reached for other tools); it cannot move the threshold, which
gemma4's misreads at 10 px set. qwen3.8's counts over look-only runs are below beside the conservative ones. No run
counted as read had the name anywhere in a tool's result (`nameInText`).
""")

code("""
import json
import math
from pathlib import Path
import numpy as np
import pandas as pd
import wmlnb

HERE = wmlnb.ROOT / "notebooks" / "bench"
EXTRACT = HERE / "data" / "marker-legibility" / "runs.json"
KEEP = ["sweep", "model", "s", "dpr", "k", "nameLen", "plain", "ok", "looks", "zoomed", "otherTools", "readNoZoom", "read",
        "marker", "misread", "cantRead", "nameInText"]
pd.set_option("display.width", 180)

def read_sweeps():
    rows = []
    for sweep in ["marker", "marker-control", "marker-confirm"]:
        path = wmlnb.find_sweep(sweep) / "marker.jsonl"
        for l in path.read_text().splitlines():
            if l.strip():
                r = json.loads(l)
                rows.append({"sweep": sweep, **{k: r.get(k) for k in KEEP if k != "sweep"}})
    return rows

rows = wmlnb.extract(EXTRACT, read_sweeps, source={"sweeps": ["marker", "marker-control", "marker-confirm"], "extractor": "tests/e2e/bench/marker-extract.mjs"})
df = pd.DataFrame(rows)
df["model"] = df["model"].str.split(":").str[0]
grid, ctrl, conf = (df[df["sweep"] == s] for s in ["marker", "marker-control", "marker-confirm"])
print({s: (int(g["ok"].sum()), len(g)) for s, g in [("grid", grid), ("control", ctrl), ("confirm", conf)]}, "completed / runs")
print("runs counted as read with the name in a tool result:", int((df["readNoZoom"].astype(bool) & df["nameInText"].astype(bool)).sum()))
""")

md("## Read rate by size: the rule's outcome, misreads, zooms and other tools")
code("""
g = grid[grid["ok"] == 1]
tab = g.groupby(["model", "dpr", "s"]).agg(n=("k", "size"), read_no_zoom=("readNoZoom", "sum"), misread=("misread", "sum"),
                                         zoomed=("zoomed", "sum"), other_tools=("otherTools", "sum"), read_any=("read", "sum"))
lo = g[g["otherTools"] == 0].groupby(["model", "dpr", "s"]).agg(n_look_only=("k", "size"), read_look_only=("readNoZoom", "sum"))
tab.join(lo)
""")

md("""
`read_any` counts a run that read the name by any route (a zoom, or another tool) and is reported, never ruled on.
`read_look_only` is the read count over the runs that used only `look`, with its own n: the less conservative view of
qwen3.8 at small sizes.
""")

md("""
## The fit: where does the read rate reach 0.9?

Per model and DPR, a logistic fit `readNoZoom ~ a + b·s` over the 60 runs, and a bootstrap (2000 resamples of the runs)
for the size where the fitted rate is 0.9. A non-monotone cell (gemma4: 9/10 at 9 px, 8/10 at 10 px) makes the fit
coarse; the rule below reads the observed counts first.
""")
code("""
from scipy.optimize import minimize

def fit(x, y):
    def nll(p):
        z = p[0] + p[1] * x
        return np.sum(np.logaddexp(0, z) - y * z)
    return minimize(nll, [0.0, 0.5], method="Nelder-Mead").x

def s90(a, b):
    return (math.log(0.9 / 0.1) - a) / b if b > 0 else math.inf

rng = np.random.default_rng(20261130)
res = []
for (m, dpr), h in g.groupby(["model", "dpr"]):
    x, y = h["s"].to_numpy(float), h["readNoZoom"].to_numpy(float)
    a, b = fit(x, y)
    boots = []
    for _ in range(2000):
        i = rng.integers(0, len(x), len(x))
        boots.append(s90(*fit(x[i], y[i])))
    boots = np.array([v for v in boots if np.isfinite(v)])
    res.append({"model": m, "dpr": dpr, "s at p=0.9": round(s90(a, b), 1),
                "95% interval": (round(float(np.percentile(boots, 2.5)), 1), round(float(np.percentile(boots, 97.5)), 1)) if len(boots) else None,
                "p(12)": round(1 / (1 + math.exp(-(a + 12 * b))), 2)})
pd.DataFrame(res).set_index(["model", "dpr"])
""")

md("""
**Reading the fit.** qwen3.8's 0.9 point sits near 9-10 px with a tight interval. gemma4's sits near 11 px, but its
interval runs to about 19 px: its read rate does not rise steadily below 12 (9/10 at 9 px, 8/10 at 10 px at DPR 1), so
60 runs cannot pin the curve, and the fit alone does not exclude a need above 12. The observed counts carry the result:
at 12 px gemma4 read 30 of 30 (DPR 1, DPR 2 and the 1920 x 1080 confirmation), a Wilson 95% lower bound of about 0.89,
with no misread. 14 or 16 px were not tested; they would be only if a later model fails at 12.
""")

md("""
## The decision rule (written before the data), applied

1. Per model, the smallest tested s at DPR 1 with ≥ 9/10 exact reads without a zoom there AND at every larger size.
2. **Misreads veto**: a size with any misread (pooled over the models, DPR 1) is below the threshold, and so is every
   smaller size.
3. The recommendation is the largest per-model candidate.
4. If none passes, the plain box only.
""")
code("""
d1 = g[g["dpr"] == 1]
sizes = sorted(d1["s"].unique())
cand = {}
for m, h in d1.groupby("model"):
    c = h.groupby("s").agg(n=("k", "size"), r=("readNoZoom", "sum"))
    ok = [s for s in sizes if all(c.loc[t, "r"] >= 0.9 * c.loc[t, "n"] for t in sizes if t >= s)]
    cand[m] = min(ok) if ok else None
mis = d1.groupby("s")["misread"].sum()
vetoed = [s for s in sizes if any(mis[t] > 0 for t in sizes if t >= s)]
floor = max(vetoed) if vetoed else None
rec = max([v for v in cand.values() if v is not None] + ([min(s for s in sizes if s > floor)] if floor is not None and any(s > floor for s in sizes) else []))
print("per-model candidates (rule 1):", cand)
print("misreads by size, both models, DPR 1:", mis.to_dict())
print("vetoed sizes (rule 2): every size up to", floor)
print("recommended threshold:", rec, "CSS px")
""")

md("""
## Confirmation at 1920 × 1080, and the plain-box control

The server resizes a capture for the model's encoder, so a CSS-px threshold could hold at 1280 wide only. The chosen size
at 1920 × 1080 (DPR 1), under the same rule (≥ 9/10, no misread): if it passed, the threshold is stated in CSS px;
otherwise as a share of capture width. The control: the plain box (no marker) at s = 9; any name offered is a
hallucination.
""")
code("""
display(conf.groupby("model").agg(n=("k", "size"), read_no_zoom=("readNoZoom", "sum"), misread=("misread", "sum"),
                                  zoomed=("zoomed", "sum"), other_tools=("otherTools", "sum")))
ctrl.groupby(["model", "dpr"]).agg(n=("k", "size"), offered_a_name=("misread", "sum"))
""")

md("""
## Long names

Three of the ten names are 30-40 characters, which hit the box's width limit first. Read rate without a zoom by name
length band, both models, DPR 1:
""")
code("""
d1 = g[g["dpr"] == 1].assign(band=lambda d: np.where(d["nameLen"] >= 30, "30-40 chars", "under 30"))
d1.groupby(["s", "band"])["readNoZoom"].agg(["sum", "size"]).unstack("band")
""")

md("""
## What a deepseek-flash run would measure (before anyone asks Shane for it)

`deepseek-flash` is DeepSeek's cloud model (DeepSeek-V4.1-Flash-1017), named by Shane as a third reader. It is NOT the
pilot's `dsv4-flash` (the local model on the box, which has no vision). DeepSeek's docs list vision for `deepseek-flash`:
`image_url` parts with base64 PNG, each image resized to at most about 1300 × 1300 pixels in total and billed at ≤ 1024
tokens. A run would measure whether 12 CSS px holds for a THIRD vision encoder, one that resizes differently from both
local models (a 1280 × 800 capture, about 1.02 M pixels, is under its ~1.69 M-pixel budget and kept as is; a DPR 2
capture, 2560 × 1600, is scaled down about 1.56× per side). It would not change the result for the two local models. Before it runs:
the page is fixed so the label is in neither the DOM nor a script (the harness failure above), and the conservative
scoring stays. Its cost, about $2-3.5 under a $10 cap for 170 runs, waits on Shane's yes.
""")

nb = nbf.v4.new_notebook()
nb["cells"] = cells
nb["metadata"]["kernelspec"] = {"name": "python3", "display_name": "Python 3", "language": "python"}
nbf.write(nb, HERE / "marker-legibility.ipynb")
print("wrote", HERE / "marker-legibility.ipynb")
