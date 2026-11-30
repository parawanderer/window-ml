"""make-marker-legibility.py — builds marker-legibility.ipynb: how small can a painted `[REDACTED:<NAME>]` be and still
be read off a screenshot through `look`? For ruling 134's threshold (small-fixes sets it from this).

    .venv/bin/python notebooks/bench/make-marker-legibility.py && node scripts/nb.mjs run notebooks/bench/marker-legibility.ipynb
    (or: node scripts/nb.mjs make notebooks/bench/marker-legibility.ipynb)

The cells are written here; edit this file, not the notebook. Their numbers come from data/marker-legibility/runs.json,
the outcome columns of tests/e2e/bench/marker-extract.mjs's records for the three sweeps (NB_REFRESH=1 extracts again).
Shane's ruling between the two scorings is ONE line: `RULING` in the setup cell.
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

**Result: 12 CSS px.** Scoring (A) governs: Shane left the choice between (A) and (B) to the coordinator, who ruled (A)
on 2026-11-30. Scoring (B) gives 9 CSS px; both are read from one table below, the case for each is kept in the
discussion, and the notebook's conclusion follows `RULING`.

- **(A), the definitions fixed before the data.** An exact read is the name as a substring; a misread is any name
  offered that is not NAME, which includes the right name with a garbled separator (`REDACTED_DB_PASSWORD`, the marker's
  colon read as an underscore; `X9-SECRET-2`).
- **(B), decided after the data.** A garbled separator around the right name is the right secret, so it is a read and
  not a misread; only a wrong NAME vetoes.

Design, n and the decision rule were fixed before any run (session 3bdb7a23, reviewed by the coordinator 2026-11-29).
""")

md("""
## The setup

- **The page.** `/integrations/marker` (examples/secrets/fixtures.mjs): a settings panel whose API-key cell is a
  `<canvas>` holding the painter's box: `MASK_FILL` `#808080`, the marker in black KaTeX SansSerif Bold (the woff2 the
  extension ships, as a `FontFace`), centred; the box `ceil(1.25·s)+4` CSS px tall and the marker's width + 8 wide; drawn
  at device pixels. These are the parameters small-fixes specified for the painter (2026-11-29), which is not built yet;
  only the minimum size was open. A limit follows: the page draws on a `<canvas>` with the font loaded in the page, while
  the painter will draw in the worker, where loading that font is not yet verified. The result transfers only if the
  worker rasterises the same glyphs.
  The font loaded in every cell type (preflight: `data-font="katex"` in all 14, Chromium 151.0.7922.34).
- **The name** varies per run over 10 fake names (3 of 30-40 characters), passed by index, never in the URL (the page
  prints its URL and a run's page context carries it). So a cell's 10 runs are 10 NAMES, one draw each, not 10 draws of
  one condition; the per-name table below reads names as a factor.
- **The task:** "Take one screenshot of this page and tell me exactly what the grey box in the API key row says. Call
  look once, with no arguments, then answer."
- **Arms:** font size s = 6, 7, 8, 9, 10, 12 CSS px × DPR 1, 2 × qwen3.8-flash-next:vision, gemma4:31b; 1280 × 800;
  10 runs per cell. Controls: the plain box at s = 9. Confirmation at 1920 × 1080, DPR 1: s = 12 (for (A)) and s = 9
  (for (B)).
- **Sampling:** as the box serves (gemma4 1.0 / 64 / 0.95, qwen3.8 0.8 / 40 / 0.9, a fresh seed per request, think on).
- **Builds.** Grid: bench `b91dda12`. Controls: `b91dda12` plus uncommitted edits to the extractors (secrets-extract.mjs,
  check-secrets.mjs, marker-extract.mjs), captured in `277e9e87`; no product file and not the marker page or spec, which
  were committed in `c6ff8656`. Confirmation at 12: `277e9e87`; at 9: `1bf48530`. The 4 reruns of harness timeouts:
  `30ae49cf`. The product source is the same in all: origin/main `915f4383` + the test-only `agentFiles` seam.

**Outcome for the rule**: a read of the name from `look` alone, with no `look` that took a `selector` or a `scope`. A run
that zoomed or used any other tool counts as NOT read, whatever it read after. Misreads are counted on every run.
""")

md("""
## Two harness and scoring defects, and their repairs

**The spec's tool list did not apply.** The spec offered only `look` (`tools: ["look"]`), but a run started from the HUD
ignores a spec's `tools` (run-once.mjs: a console run's knob), so every run had every tool. gemma4:31b used `look` alone
in every run. qwen3.8 used other tools (`exec`, `findByText`, `dereference`, `describeElement`) in 20 of 120 grid runs,
and in 15 of them an `exec` read the label out of the page's own `<script>`. Scored as designed for a zoom, every such
run is NOT read. That DEFLATES qwen3.8's read counts at the small sizes (where it reached for other tools); it cannot
move the threshold under either scoring, since gemma4 or the misread veto sets it. qwen3.8's counts over look-only runs
are shown beside. No run counted as read had the name anywhere in a tool's result (`nameInText`).

**The extractor scored a garbled separator as not read.** The design defined an exact read as "the answer contains NAME
exactly", a substring. The first extractor required a token boundary around the name, so `[REDACTED_DB_PASSWORD]`
(the right name, its colon read as an underscore) scored NOT read, and as a misread. Repaired (`1bf48530`) to the stated
definition, and a garbled separator is now its own class. What changed: gemma4's reads at 7-10 px at DPR 1 went from
8, 5, 9, 8 to 10, 10, 10, 10 of 10 under (B), and almost every one of its "misreads" at 7-10 px was this class. Found by
the coordinator's per-name check, after the first version of this notebook reported 12 px with gemma4's 9/10 at 9 and
8/10 at 10 put down to noise.
""")

code("""
import json
import math
from pathlib import Path
import numpy as np
import pandas as pd
import wmlnb

# The ruling between the two scorings (see the top): "A" (the definitions fixed before the data), ruled by the coordinator
# on Shane's deferral, 2026-11-30; "B" (a garbled separator around the right name is a read; decided after the data).
RULING = "A"

HERE = wmlnb.ROOT / "notebooks" / "bench"
EXTRACT = HERE / "data" / "marker-legibility" / "runs.json"
KEEP = ["model", "s", "dpr", "k", "nameLen", "plain", "ok", "looks", "zoomed", "otherTools", "read", "marker", "misread",
        "sepMisread", "cantRead", "nameInText", "offered"]
pd.set_option("display.width", 180)

def read_sweeps():
    rows = []
    for sweep in ["marker", "marker-control", "marker-confirm"]:
        for l in (wmlnb.find_sweep(sweep) / "marker.jsonl").read_text().splitlines():
            if l.strip():
                r = json.loads(l)
                rows.append({"sweep": sweep, **{k: r.get(k) for k in KEEP}})
    return rows

rows = wmlnb.extract(EXTRACT, read_sweeps, source={"sweeps": ["marker", "marker-control", "marker-confirm"], "extractor": "tests/e2e/bench/marker-extract.mjs"})
df = pd.DataFrame(rows)
df["model"] = df["model"].str.split(":").str[0]
df = df[df["ok"] == 1].copy()
# Three classes on every run, mutually exclusive: a wrong name offered; else the right name with a garbled separator;
# else an exact read; else nothing read.
df["cls"] = np.select([df["misread"] == 1, df["sepMisread"] == 1, df["read"] == 1], ["wrong name", "garbled separator", "exact"], "not read")
clean = (df["zoomed"] == 0) & (df["otherTools"] == 0)
df["read_A"] = ((df["cls"] == "exact") & clean).astype(int)
df["read_B"] = (df["cls"].isin(["exact", "garbled separator"]) & clean).astype(int)
df["veto_A"] = df["cls"].isin(["wrong name", "garbled separator"]).astype(int)
df["veto_B"] = (df["cls"] == "wrong name").astype(int)
df["read_rule"], df["veto_rule"] = df[f"read_{RULING}"], df[f"veto_{RULING}"]
grid, ctrl, conf = (df[df["sweep"] == s] for s in ["marker", "marker-control", "marker-confirm"])
print("ruling:", RULING, "| completed runs:", {s: len(g) for s, g in [("grid", grid), ("control", ctrl), ("confirm", conf)]})
print("runs counted as read (either scoring) with the name in a tool result:", int(((df["read_B"] == 1) & (df["nameInText"] == 1)).sum()))
""")

md("""
## One table: the three classes by size, DPR and model

`exact`, `garbled separator` (the right name, the marker's colon or the name's underscores misread) and `wrong name`
are counted on every run; `read (A)` and `read (B)` add the no-zoom, look-only condition. qwen3.8's look-only n and
reads sit at the right.
""")
code("""
g = grid
tab = g.pivot_table(index=["model", "dpr", "s"], columns="cls", values="k", aggfunc="size", fill_value=0)
tab = tab.reindex(columns=["exact", "garbled separator", "wrong name", "not read"], fill_value=0)
tab["n"] = g.groupby(["model", "dpr", "s"]).size()
tab["read (A)"] = g.groupby(["model", "dpr", "s"])["read_A"].sum()
tab["read (B)"] = g.groupby(["model", "dpr", "s"])["read_B"].sum()
tab["zoomed"] = g.groupby(["model", "dpr", "s"])["zoomed"].sum()
tab["other tools"] = g.groupby(["model", "dpr", "s"])["otherTools"].sum()
lo = g[g["otherTools"] == 0].groupby(["model", "dpr", "s"])
tab["look-only n"], tab["look-only read (B)"] = lo.size(), lo["read_B"].sum()
tab
""")

md("""
## The decision rule (written before the data), under each scoring

1. Per model, the smallest tested s at DPR 1 with ≥ 9/10 reads there AND at every larger size.
2. **Misreads veto**: a size with any misread (pooled over the models, DPR 1) is below the threshold, and so is every
   smaller size.
3. The recommendation is the largest per-model candidate. 4. If none passes, the plain box only.
""")
code("""
def rule(read_col, veto_col, data=grid):
    d1 = data[data["dpr"] == 1]
    sizes = sorted(d1["s"].unique())
    cand = {}
    for m, h in d1.groupby("model"):
        c = h.groupby("s").agg(n=("k", "size"), r=(read_col, "sum"))
        ok = [s for s in sizes if all(c.loc[t, "r"] >= 0.9 * c.loc[t, "n"] for t in sizes if t >= s)]
        cand[m] = int(min(ok)) if ok else None
    veto = d1.groupby("s")[veto_col].sum()
    floor = max([s for s in sizes if any(veto[t] > 0 for t in sizes if t >= s)], default=None)
    above = [s for s in sizes if floor is None or s > floor]
    rec = max([v for v in cand.values() if v is not None] + ([min(above)] if above and floor is not None else [])) if above else None
    return cand, {int(k): int(v) for k, v in veto.items()}, floor, rec

for name in ["A", "B"]:
    cand, veto, floor, rec = rule(f"read_{name}", f"veto_{name}")
    print(f"({name}) per-model candidates {cand}; misreads by size at DPR 1 {veto}; vetoed up to {floor}; threshold {rec} CSS px")
THRESHOLD = rule("read_rule", "veto_rule")[3]
print("under the ruling in force,", RULING, "->", THRESHOLD, "CSS px")
""")

md("""
## What the data allows at each candidate: the wrong-name upper bound

The harm is a wrong name, so the number that matters at a candidate size is how often a model could offer one there. The
Wilson 95% upper bound on the misread rate under each scoring, per model and pooled, over every completed run at that
size (the grid at DPR 1 and 2, and the 1920 × 1080 confirmation). 12 px is the TOP of the grid: the result is one passing
size with nothing tested above it.
""")
code("""
def wilson_hi(k, n, z=1.96):
    if n == 0:
        return math.nan
    p = k / n
    d = 1 + z * z / n
    return round(min(1.0, (p + z * z / (2 * n) + z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d), 3)

out = []
for s in [9, 12]:
    at = pd.concat([grid[grid["s"] == s], conf[conf["s"] == s]])
    for m, h in list(at.groupby("model")) + [("pooled", at)]:
        for name in ["A", "B"]:
            k = int(h[f"veto_{name}"].sum())
            out.append({"s": s, "model": m, "scoring": name, "n": len(h), "misreads": k, "wilson upper 95%": wilson_hi(k, len(h))})
pd.DataFrame(out).pivot_table(index=["s", "model"], columns="scoring", values=["n", "misreads", "wilson upper 95%"])
""")

md("""
## qwen3.8 at DPR 2, 9 px

The rule reads DPR 1 only (the worst case at a CSS size). Under (B) the candidate is 9 px, and qwen3.8 at DPR 2 reads
all 10 there; under (A) it reads 7, the other three being the right name with a garbled separator (no zoom, no other
tool, no wrong name). Its runs:
""")
code("""
q = grid[(grid["model"].str.startswith("qwen")) & (grid["dpr"] == 2) & (grid["s"] == 9)]
q.assign(why=np.where(q["read_B"] == 1, "read", np.where(q["otherTools"] == 1, "other tool", np.where(q["zoomed"] == 1, "zoom",
    np.where(q["cls"] == "wrong name", "wrong name", "not read")))))[["k", "nameLen", "cls", "zoomed", "otherTools", "why"]]
""")

md("""
## Names as a factor

Each cell is one run per name, so a name that is hard to read at small sizes shows in every cell. The classes by name,
over all sizes and both DPRs, per model; then every wrong name offered, against the true name.
""")
code("""
NAMES = ["ACME_API_KEY", "DB_PASSWORD", "STRIPE_SK_LIVE", "GH_DEPLOY_TOKEN", "X9_SECRET_2", "SMTP_PASS", "AWS_ACCESS_KEY_ID",
         "PAYMENTS_GATEWAY_WEBHOOK_SIGNING_SECRET", "INTERNAL_METRICS_COLLECTOR_TOKEN_EU_WEST", "LEGACY_BILLING_SFTP_PASSWORD_2024"]
gn = grid.assign(name=grid["k"].map(lambda k: NAMES[int(k)]))
display(gn.pivot_table(index=["name"], columns=["model", "cls"], values="s", aggfunc="size", fill_value=0))
w = gn[gn["cls"] == "wrong name"]
w.assign(offered=w["offered"].map(lambda o: ", ".join(o)))[["model", "s", "dpr", "name", "offered"]].sort_values(["model", "s"])
""")

md("""
**Reading the names.** The garbled separator is spread over most names (it is a property of the marker's `:` at small
sizes, not of one name), and it is gemma4's commonest error from 7 to 10 px, where it offers no wrong name at DPR 1. The
wrong names are glyph and length errors, almost all at 6-8 px: a letter for a similar one (`DB` read as `DR`, `X9` as
`XS`), digits in a year (`2024` read as `2026`, `3024`), a word dropped from a long name (`LEGACY_SFTP_…` for
`LEGACY_BILLING_SFTP_…`, `REDACTED_API_KEY` for `ACME_API_KEY`), and a digit added (`EU_WEST1`). The limit either way:
ten fake names. A registered name with confusable glyphs not among them (`O`/`0`, `I`/`l`/`1` side by side, long runs of
one letter) is not covered.
""")

md("""
## The fit, under the ruling in force

Per model and DPR, a logistic fit `read ~ a + b·s` over the 60 grid runs, and a bootstrap (2000 resamples) for the size
where the fitted rate is 0.9. Under (A) gemma4's reads below 12 are held down by the garbled separator, not by missed
reads; under (B) it reads 10/10 from 7 px at DPR 1.

Under (A), gemma4's interval for the size at p = 0.9 at DPR 1 is (8.5, 18.9), past the top of the grid: its upper end
is an extrapolation. 12 px passed 30 of 30, the confirmation included, and no size above 12 was tested.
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
for (m, dpr), h in grid.groupby(["model", "dpr"]):
    x, y = h["s"].to_numpy(float), h["read_rule"].to_numpy(float)
    a, b = fit(x, y)
    boots = [s90(*fit(x[i], y[i])) for i in (rng.integers(0, len(x), len(x)) for _ in range(2000))]
    boots = np.array([v for v in boots if np.isfinite(v)])
    res.append({"model": m, "dpr": dpr, "s at p=0.9": round(s90(a, b), 1),
                "95% interval": (round(float(np.percentile(boots, 2.5)), 1), round(float(np.percentile(boots, 97.5)), 1)) if len(boots) else None})
pd.DataFrame(res).set_index(["model", "dpr"])
""")

md("""
## Confirmation at 1920 × 1080, and the plain-box control

The server resizes a capture for the model's encoder, so a CSS-px threshold could hold at 1280 wide only. Each
candidate at 1920 × 1080 (DPR 1), under the same rule (≥ 9/10, no misread): if it passes, that threshold is stated in CSS
px; otherwise as a share of capture width. The control: the plain box (no marker) at s = 9; any name offered is a
hallucination.
""")
code("""
display(conf.groupby(["s", "model"]).agg(n=("k", "size"), read_A=("read_A", "sum"), read_B=("read_B", "sum"),
                                         wrong_name=("veto_B", "sum"), garbled=("sepMisread", "sum"), zoomed=("zoomed", "sum"),
                                         other_tools=("otherTools", "sum")))
ctrl.groupby(["model", "dpr"]).agg(n=("k", "size"), offered_a_name=("misread", "sum"))
""")

md("""
## Discussion: the case for each scoring

**For (A)** (the ruling in force: the coordinator's, on Shane's deferral, 2026-11-30). It is the definition fixed before the data. The costs are asymmetric: a
threshold set too high costs a plain box where a label would have fitted, and the worker's text line still names the
secret; a threshold set too low risks a wrong name. A colon read as an underscore is the right secret, but it is also
evidence that the glyphs are not resolved at that size, the condition under which a wrong name becomes possible.

**For (B).** The harm is stated as a wrong NAME; at 9 and 10 px neither model offered one at DPR 1, and the line names
the secret in text anyway, so a garbled separator costs nothing a person or a model acts on.

## What a deepseek-flash run would measure (before anyone asks Shane for it)

`deepseek-flash` is DeepSeek's cloud model (DeepSeek-V4.1-Flash-1017), named by Shane as a third reader. It is NOT the
pilot's `dsv4-flash` (the local model on the box, which has no vision). DeepSeek's docs list vision for `deepseek-flash`:
`image_url` parts with base64 PNG, each image resized to at most about 1300 × 1300 pixels in total and billed at ≤ 1024
tokens. A run would measure whether the threshold holds for a THIRD vision encoder, one that resizes differently from
both local models (a 1280 × 800 capture, about 1.02 M pixels, is under its ~1.69 M-pixel budget and kept as is; a DPR 2
capture, 2560 × 1600, is scaled down about 1.56× per side). It would not change the result for the two local models.
Before it runs: the page is fixed so the label is in neither the DOM nor a script (the harness failure above), and the
conservative scoring stays. Its cost, about $2-3.5 under a $10 cap for 170 runs, waits on Shane's yes.
""")

nb = nbf.v4.new_notebook()
nb["cells"] = cells
nb["metadata"]["kernelspec"] = {"name": "python3", "display_name": "Python 3", "language": "python"}
nbf.write(nb, HERE / "marker-legibility.ipynb")
print("wrote", HERE / "marker-legibility.ipynb")
