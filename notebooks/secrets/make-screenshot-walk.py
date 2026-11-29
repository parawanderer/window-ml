"""make-screenshot-walk.py — builds screenshot-walk.ipynb: what finding registered secrets' rectangles in a page's DOM costs a capture.

    node scripts/nb.mjs make notebooks/secrets/screenshot-walk.ipynb

The cells are written here; edit this file, not the notebook. The numbers come from data/screenshot-walk/walk.json and
walk-ext.json, written by measure-walk.mjs and measure-walk-ext.mjs (their headers say how to run them).
"""

from pathlib import Path

import nbformat as nbf

HERE = Path(__file__).resolve().parent
cells = []
md = lambda s: cells.append(nbf.v4.new_markdown_cell(s.strip()))
code = lambda s: cells.append(nbf.v4.new_code_cell(s.strip()))

md("""
# Screenshot masking: what finding the secrets' rectangles costs a capture

To mask registered secrets in a screenshot, the capture path would find where each secret's text sits on the page:
walk the text nodes (the document, open shadow roots, same-origin frames, input and textarea values), match the
registered values against them, and take `getClientRects` of each hit. In the extension that walk runs in the content
script's ISOLATED world and its text is shipped to the service worker. Questions:

1. What do the walk, the match, grouping text by block style and the rectangles cost per page, against the page's size
   in elements, text nodes and characters?
2. How does the walk scale with characters, in the main world and in the isolated world, and what does the ship cost per
   million characters?
3. Does grouping around the hits only (style of the hit's block) cost much less than grouping every block?
4. What is the per-capture cost model, and what does it give at the HTML Standard's size and at a 16 M-character guard?

`measure-walk.mjs` (main world) and `measure-walk-ext.mjs` (a tiny MV3 extension in `walk-ext/`: isolated-world walk,
ship to the service worker, the second read and its compare) load six pages in Playwright Chromium, 5 runs each. Two are
real (the single-page HTML Standard, 15 MB; the Wikipedia article World War II), four generated. One machine, headless.
""")

code("""
import json
import numpy as np
import pandas as pd
import wmlnb

HERE = wmlnb.ROOT / "notebooks" / "secrets"
DATA = HERE / "data" / "screenshot-walk"
W = json.loads((DATA / "walk.json").read_text())
X = json.loads((DATA / "walk-ext.json").read_text())
pd.set_option("display.width", 220)
print(pd.DataFrame([{"file": f"data/screenshot-walk/{f}", "sha256": wmlnb.sha256_file(DATA / f)[:16]} for f in ("walk.json", "walk-ext.json")]).to_string(index=False))
print(f"Chromium {W['chromium']} (ext run: {X['chromium']}), {W['runsPerPage']} runs per page")
PAGES = list(W["summary"])
med = lambda xs: float(np.median(xs))
""")

md("""
## 1. Per page

Medians over the runs. Main world (`walk.json`): `T_walk` is the text-node walk, `T_match` the five needles over the
joined text, `T_group_style` grouping every block by computed style (`styleCalls` calls), `T_style_hits_only` the style
read for the hits' blocks only, `T_rects` the `getClientRects` of the hits. Isolated world (`walk-ext.json`): `T_ship`
sends the text to the service worker, `T_same_total` is the second read plus the compare (`T_walk2` + `T_compare`).
The two worlds count characters differently: the extension joins the text nodes with a newline, so its `chars` (the
second table) is the main world's `textChars` plus one per text node less one (on the HTML Standard 4,725,334 + 399,235
= 5,124,569, against 5,124,498 measured; the 71 are the three values, with a space each side, that the main-world run planted before it counted). The joined text is what the
spec's 16 M guard counts, so the isolated world's fits use the extension's count and the main world's its own.
""")

code("""
rows = []
for p in PAGES:
    s, x = W["summary"][p], X["summary"][p]
    rows.append({"page": p, "elements": s["elements"], "text nodes": s["textNodes"], "chars (main)": s["textChars"], "chars (ext)": x["chars"],
                 "T_walk": s["T_walk"], "T_match": s["T_match"], "T_group_style": s["T_group_style"],
                 "T_style_hits_only": s["T_style_hits_only"], "T_rects": s["T_rects"],
                 "T_ship": x["T_ship"], "T_same_total": x["T_same_total"], "T_compare": x["T_compare"]})
T = pd.DataFrame(rows)
print(T.to_string(index=False))
print()
# the summary is the median over the runs: check it, from the raw runs
chk = []
for p in PAGES:
    for k in ("T_walk", "T_group_style", "T_rects"):
        chk.append(abs(med([r[k] for r in W["raw"][p]]) - W["summary"][p][k]))
    for k in ("T_ship", "T_walk2", "T_compare"):
        chk.append(abs(med([r[k] for r in X["raw"][p]]) - X["summary"][p][k]))
print("largest |median of raw - summary|, ms:", round(max(chk), 2))
print("every run's second read equal to the first (same):", all(r["same"] and r["ok"] for p in PAGES for r in X["raw"][p]))
""")

md("""
Spread over the 5 runs (min to max, ms), from the raw runs: is the median a stable figure, or one draw from a wide band?
""")

code("""
rows = []
for p in PAGES:
    f = lambda rs, k: f"{min(r[k] for r in rs):.1f} - {max(r[k] for r in rs):.1f}"
    rows.append({"page": p, "T_walk": f(W["raw"][p], "T_walk"), "T_ship": f(X["raw"][p], "T_ship"), "T_walk2": f(X["raw"][p], "T_walk2")})
print(pd.DataFrame(rows).to_string(index=False))
""")

md("""
## 2. Walk time against characters

Least squares through the origin and with an intercept, per world, in ms per million characters. The residuals show
which pages the line does not explain (the walk is per node and per element as well as per character, so a page with
many small nodes sits above the line). The ship is fitted the same way against the extension's character count.
""")

code("""
def fit(chars, ms):
    x = np.asarray(chars, float) / 1e6
    y = np.asarray(ms, float)
    slope0 = float((x * y).sum() / (x * x).sum())
    A = np.vstack([x, np.ones_like(x)]).T
    (slope, icpt), *_ = np.linalg.lstsq(A, y, rcond=None)
    ss_res = float(((y - (slope * x + icpt)) ** 2).sum())
    r2 = 1 - ss_res / float(((y - y.mean()) ** 2).sum())
    return slope0, float(slope), float(icpt), r2

series = {
    "main walk (T_walk vs chars main)": (T["chars (main)"], T["T_walk"]),
    "isolated walk (T_walk2 vs chars ext)": (T["chars (ext)"], [X["summary"][p]["T_walk2"] for p in PAGES]),
    "ship (T_ship vs chars ext)": (T["chars (ext)"], T["T_ship"]),
}
fits = {}
rows = []
for name, (c, y) in series.items():
    s0, s1, ic, r2 = fit(c, y)
    fits[name] = (s0, s1, ic)
    rows.append({"series": name, "ms/M through origin": s0, "ms/M with intercept": s1, "intercept ms": ic, "R^2 (with intercept)": r2})
print(pd.DataFrame(rows).round(3).to_string(index=False))
print()
res = {"page": PAGES}
for name, (c, y) in series.items():
    s0, s1, ic = fits[name]
    res[name.split(" (")[0] + " resid ms (origin fit)"] = np.asarray(y, float) - s0 * np.asarray(c, float) / 1e6
print(pd.DataFrame(res).round(2).to_string(index=False))
print()
per = pd.DataFrame({"page": PAGES,
                    "main walk ms/M": T["T_walk"] / (T["chars (main)"] / 1e6),
                    "isolated walk ms/M": [X["summary"][p]["T_walk2"] / (X["summary"][p]["chars"] / 1e6) for p in PAGES],
                    "ship ms/M": T["T_ship"] / (T["chars (ext)"] / 1e6),
                    "compare ms": T["T_compare"]})
print(per.round(2).to_string(index=False))
""")

md("""
## 3. Grouping every block against grouping around the hits

`T_group_style` reads the computed style of every block (to group text into runs that share a style);
`T_style_hits_only` reads it for the hits' blocks. Both as a ratio to the walk in the same world run.
""")

code("""
g = pd.DataFrame({"page": PAGES, "blocks": [W["summary"][p]["blocks"] for p in PAGES], "styleCalls": [W["summary"][p]["styleCalls"] for p in PAGES],
                  "T_walk": T["T_walk"], "T_group_style": T["T_group_style"], "T_style_hits_only": T["T_style_hits_only"]})
g["group_every / walk"] = g["T_group_style"] / g["T_walk"]
g["hits_only / walk"] = g["T_style_hits_only"] / g["T_walk"]
print(g.round(3).to_string(index=False))
print()
print("group every block / walk: min %.2f, max %.2f" % (g["group_every / walk"].min(), g["group_every / walk"].max()))
print("style, hits only: max %.2f ms across pages" % g["T_style_hits_only"].max())
""")

md("""
## 4. Per-capture cost model

A capture that must be sure no secret moved between the read and the screenshot reads the page twice (two isolated-world
walks) and ships the text once. Per million characters that is `2 · walk + ship` from the section 2 slopes (through the
origin); the cost at a size is that times the size in millions of characters. The match and the compare are added from
the pages where they were measured, and the fit is checked against the same sum measured on each page, and against the HTML Standard alone (the page the bound is read at).
""")

code("""
walk_iso = fits["isolated walk (T_walk2 vs chars ext)"][0]
ship = fits["ship (T_ship vs chars ext)"][0]
per_m = 2 * walk_iso + ship
print(f"isolated walk {walk_iso:.1f} ms/M, ship {ship:.1f} ms/M  ->  2 walks + 1 ship = {per_m:.1f} ms per M chars per capture")
rows = []
for label, m in [("HTML Standard, 4.7 M", 4.725334), ("HTML Standard, ext count, 5.1 M", X["summary"]["whatwg"]["chars"] / 1e6), ("guard, 16 M", 16.0)]:
    rows.append({"size": label, "M chars": m, "2 walks ms": 2 * walk_iso * m, "ship ms": ship * m, "total ms": per_m * m})
print(pd.DataFrame(rows).round(1).to_string(index=False))
print()
# the same cost per million characters on the largest real page alone, which is where the bound is read
x = X["summary"]["whatwg"]
wm = x["T_walk2"] / (x["chars"] / 1e6)
sm = x["T_ship"] / (x["chars"] / 1e6)
print(f"HTML Standard alone: walk {wm:.1f} ms/M, ship {sm:.1f} ms/M, 2 walks + ship = {2 * wm + sm:.1f} ms/M -> at 16 M {(2 * wm + sm) * 16:.0f} ms")
print()
chk = []
for p in PAGES:
    x = X["summary"][p]
    chk.append({"page": p, "chars M": x["chars"] / 1e6, "measured 2 x T_walk2 + T_ship, ms": 2 * x["T_walk2"] + x["T_ship"], "fit model, ms": per_m * x["chars"] / 1e6})
print(pd.DataFrame(chk).round(1).to_string(index=False))
print()
print("the match: max T_match %.1f ms, at %.2f ms per M chars on the main page set" % (T["T_match"].max(), (T["T_match"] / (T["chars (main)"] / 1e6)).max()))
print("the compare: max T_compare %.2f ms" % T["T_compare"].max())
""")

md("""
## A note on `T_rects` for the table page

`T_rects` is 1 to 24 ms on the other pages and several hundred on `table`. The measurement planted its hits by
changing text, which invalidates layout, so the first `getClientRects` on the table page paid a forced re-layout of a
page of 220 thousand elements. On an unchanged page the layout is already clean at capture time, so the rectangle read
is the cheap case. The figure below is the table page against the rest.
""")

code("""
r = T[["page", "T_rects"]].copy()
print(r.to_string(index=False))
others = r[r["page"] != "table"]["T_rects"]
print(f"table: {r[r['page'] == 'table']['T_rects'].iloc[0]:.1f} ms; the other pages {others.min():.1f} to {others.max():.1f} ms")
print("table T_rects over the runs:", [round(x["T_rects"], 1) for x in W["raw"]["table"]])
""")

md("""
## What to look at

- Section 2: the ms per million characters of the three series, and whether the residuals are small against the
  figures (the fit is per character; a node-heavy page is where it would miss).
- Section 3: both ratios; the around-hits read should be the one that does not grow with the page.
- Section 4: the per-capture total at 4.7 M and at the 16 M guard, against what a capture already costs.
- Not measured: a real page's layout changing between the two reads, shadow roots that are closed, cross-origin frames,
  or a slower machine.
""")

nb = nbf.v4.new_notebook()
nb["cells"] = cells
nb["metadata"]["kernelspec"] = {"name": "python3", "display_name": "Python 3", "language": "python"}
nbf.write(nb, HERE / "screenshot-walk.ipynb")
print("wrote", HERE / "screenshot-walk.ipynb")
