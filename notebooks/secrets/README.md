# Secrets notebooks

Measurements for `docs/spec/SECRET_HANDLES.md`. Each notebook has a generator beside it (`make-<name>.py`, the file to
edit); its inputs are the committed files in `data/`, written by the script below.

- [mask-matcher.ipynb](mask-matcher.ipynb): ruling 32's hash-only matcher at 64 entries on a 1 MiB result: the forms a
  secret really gives, the false candidates, the filter pass against the plaintext scrub, the slow confirm's cost, and
  one filter hit against the pass's spread (the timing oracle). Generator: `make-mask-matcher.py`.
- [screenshot-walk.ipynb](screenshot-walk.ipynb): what finding the registered secrets' rectangles in a page's DOM costs per
  capture: the text-node walk in the main and the isolated world, the ship to the worker, grouping every block against
  grouping around the hits, `getClientRects`, and the per-capture bound at the HTML Standard's size and at a 16 M-character
  guard. Generator: `make-screenshot-walk.py`.

The script, which says how to run it in its header:

- `measure-matcher.mjs`: runs the matcher in Node with the forms from the registry's `valueForms` (`secret-registry.ts`, from #1948); writes
  `data/mask-matcher/matcher.json`.
- `measure-walk.mjs`, `measure-walk-ext.mjs` (with the extension in `walk-ext/`) and `gen-walk-pages.mjs`: load six pages in
  Chromium and time the walk in the page and in a content script; write `data/screenshot-walk/walk.json` and
  `walk-ext.json`. The pages are not committed: the headers say where to get the two real ones.
