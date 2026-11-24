"""read.py — the corpus sweep's baseline, read into feature rows for corpus-baseline.ipynb: one row per python_exec cell,
one per run, and one per cell whose offline replay did not reproduce what the run saw.

The inputs are the sweep folder's `corpus.jsonl` (tests/e2e/bench/corpus-extract.mjs), `replay-baseline.jsonl` and
`rewrite-replay/originals.capture.jsonl` (tests/e2e/bench/corpus-replay.mjs), `status.json`, and each run's `cell.json`
and `run.json`. Those hold cell code; the rows written here hold labels decided from it (whether a cell reads a table,
which bin its refusal falls in), never the code itself. A mismatch row keeps the first line of output that differs, which
is printed values of the corpus's own synthetic tables and paths of the worker, not code.
"""

import difflib
import json
import re
from collections import Counter
from pathlib import Path


def _jsonl(p: Path) -> list[dict]:
    return [json.loads(l) for l in p.read_text().splitlines() if l.strip()]


# --- why a call never ran: its `tables` argument was refused before any code ran ---

NOT_RUN = [
    ("@file pointer passed as a CSS selector", re.compile(r"is not a valid CSS selector")),
    ("array of sources, no names", re.compile(r"got an array of \d+ sources")),
    ("@tool pointer not resolved to a table", re.compile(r"is a pointer that was not resolved")),
    ("/files URL not among the run's fetches", re.compile(r"is not among this run's fetches")),
    ("no table element matches", re.compile(r"no table element matches")),
]


def not_run_cause(result: str) -> str:
    """The refusal a not-run call came back with, by its text; "other" when none matches."""
    return next((name for name, rx in NOT_RUN if rx.search(result or "")), "other")


# --- reading the table, and the bins of an asked cell ---

LOAD = re.compile(r"read_csv\(|read_table\(|open\(|StringIO\(")
READER = re.compile(r"read_csv|read_excel|read_json|read_table|read_parquet")


def loads(c: dict) -> bool:
    """A cell that ran, did not raise, and calls a reader (read_csv, read_table, open, StringIO): the run has its data."""
    return c["outcome"] != "not run" and not c["raised"] and bool(LOAD.search(c["code"] or "")) and "if False" not in c["code"]


def ask_bin(c: dict) -> str:
    """One bin per asked cell, the first rule that matches its refusal line (rules in this order)."""
    line = (c["askWhy"] or {}).get("line", "") or ""
    if READER.search(line):
        return "reader"
    if re.search(r"import '(os|pathlib|glob)'", line):
        return "os/pathlib/glob"
    if re.search(r"\bopen\b", line) or (": With" in line and "open(" in (c["code"] or "")):
        return "open / with open"
    if ": Try" in line:
        return "try"
    if re.search(r": (While|ClassDef|Yield|YieldFrom|Lambda|FunctionDef)\b|recursion|depth|step |memory", line):
        return "structural"
    return "other"


FORMS = [("while", re.compile(r"^\s*while\b", re.M)), ("def", re.compile(r"^\s*def\b", re.M)),
         ("class", re.compile(r"^\s*class\b", re.M)), ("yield", re.compile(r"\byield\b")),
         ("for", re.compile(r"^\s*for\b", re.M)), ("comprehension", re.compile(r"\[[^\]\n]*\bfor\b[^\]\n]*\bin\b"))]


def forms_of(code: str) -> list[str]:
    """The loop-like forms a cell's text contains (a syntactic look, several per cell)."""
    return [n for n, rx in FORMS if rx.search(code or "")]


# --- a cell the replay did not reproduce ---

def mismatch_kind(replay_line: str, live: str, live_raised: bool, replay_raised: bool) -> str:
    """Why the replay's output differs from the run's, by the first line that differs."""
    if live_raised and not replay_raised and "ConversionError" in live:
        return "result conversion to JS (live only)"
    if "StringDtype(storage=" in replay_line or replay_line.strip() == "<StringArray>":
        return "string storage (live: pyarrow)"
    if "_ml_" in replay_line or "INJECTED_" in replay_line:
        return "the worker's own names"
    if "site-packages" in live and "site-packages" not in replay_line or "/lib/python" in replay_line:
        return "installed packages"
    if sorted(replay_line) == sorted(next((l for l in live.splitlines() if sorted(l) == sorted(replay_line)), "")):
        return "set order" if "{" in replay_line and "[" not in replay_line else "listing order"
    return "other"


def scrub(err) -> str | None:
    """A run's error, kept to its kind: a server URL or anything after it never reaches the extract."""
    if not err:
        return None
    e = str(err)
    if m := re.search(r"request \((\d+) tokens?\) exceeds|request \((\d+)", e):
        return f"context overflow ({m.group(1) or m.group(2)} tokens)"
    if m := re.search(r"timed out after (\d+)ms", e):
        return f"timed out after {int(m.group(1)) // 1000} s"
    return re.sub(r"https?://\S+", "<server>", e)[:80]


def read(sweep: Path) -> dict:
    sweep = Path(sweep)
    cells = _jsonl(sweep / "corpus.jsonl")
    replay = {(r["run"], r["cell"]): r for r in _jsonl(sweep / "replay-baseline.jsonl")}
    caps = {(r["run"], r["cell"]): r for r in _jsonl(sweep / "rewrite-replay" / "originals.capture.jsonl") if not r.get("variant")}
    status = json.loads((sweep / "status.json").read_text())

    by_run: dict[str, list[dict]] = {}
    for c in cells:
        by_run.setdefault(c["run"], []).append(c)

    cell_rows, mismatches = [], []
    for run, cs in by_run.items():
        cs.sort(key=lambda c: c["cell"])
        first = next((i for i, c in enumerate(cs) if loads(c)), None)
        for i, c in enumerate(cs):
            k = (run, c["cell"])
            rp = replay.get(k, {})
            nxt = cs[i + 1]["outcome"] if i + 1 < len(cs) else "no later cell"
            cell_rows.append({
                "run": run, "task": c["task"][len("corpus-"):], "stratum": c["stratum"], "repeat": c["repeat"], "cell": c["cell"],
                "outcome": c["outcome"], "not_run_cause": not_run_cause(c["result"]) if c["outcome"] == "not run" else None,
                "next_outcome": nxt, "classA": c["classA"], "raised": c["raised"], "loads": loads(c),
                "phase": None if c["outcome"] != "asked" else ("GET" if first is None or i <= first else "ON"),
                "bin": ask_bin(c) if c["outcome"] == "asked" else None, "tables_arg": c["tables"] is not None,
                "forms": forms_of(c["code"]), "cls": rp.get("cls"), "fidelity": rp.get("fidelity"),
            })
            if rp.get("fidelity") is False:
                cap, live = caps.get(k, {}), c["result"] or ""
                so = (cap.get("stdout") or "").splitlines()
                d = next((l for l in so if l.strip() not in live), "")
                lines = [l for l in live.splitlines() if l.strip()]
                live_line = next((l for l in lines if "Error" in l), "") if c["raised"] else \
                    (difflib.get_close_matches(d, lines, n=1, cutoff=0) or [""])[0]
                mismatches.append({
                    "task": c["task"][len("corpus-"):], "repeat": c["repeat"], "cell": c["cell"], "failed": [n for n in ("outcomeOk", "raisedOk", "outputOk") if rp.get(n) is False],
                    "kind": mismatch_kind(d, live, c["raised"], cap.get("error") is not None),
                    "replay_line": d[:240], "live_line": live_line[:240],
                })

    run_rows = []
    for cell in sorted(sweep.glob("corpus-*/*/r*/cell.json")):
        if "history" in cell.parts:
            continue
        cj = json.loads(cell.read_text())
        m = cj.get("measurement") or {}
        rj = cell.parent / "run.json"
        steps = json.loads(rj.read_text())["session"].get("steps", []) if rj.exists() else []
        tools = Counter(s.get("tool") for s in steps if s.get("tool"))
        run_rows.append({
            "run": cj.get("hash"), "task": cj["taskId"][len("corpus-"):], "repeat": cj["repeat"], "right": bool(m.get("succeeded")),
            "ok": bool(m.get("ok")), "error": scrub(m.get("error")), "hit_cap": bool(m.get("hitCap")),
            "exec": tools.get("exec", 0), "dereference": tools.get("dereference", 0), "python_exec": tools.get("python_exec", 0),
            "prompt_tokens": (m.get("tokens") or {}).get("prompt"),
        })
    energy = status.get("energy", {}).get("total", {})
    return {"cells": cell_rows, "runs": run_rows, "mismatches": mismatches,
            "energy": {k: energy.get(k) for k in ("runs", "Wh", "aboveWh", "basis")}}
