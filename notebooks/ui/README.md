# UI notebooks

Measurements behind the panel's drawing decisions. Each notebook has a generator beside it (`make-<name>.py`, the file
to edit) and its pinned inputs under `data/<name>/`.

- [live-call-reveal.ipynb](live-call-reveal.ipynb): what one update of a live call's code cell costs by size and
  language (highlight.js in Node, the DOM swap and layout in Chromium, plain and numbered), the size thresholds that
  follow for `src/sidebar/transcript/reveal.ts` (typed every frame up to, not typed above), and a simulation of its
  pacing holding the reveal's own renders to `budgetShare` of the main thread with every character shown within one
  gap of arriving. The rows are measured by `highlight-cost.mjs`. Generator: `make-live-call-reveal.py`.
- [chat-restyle.ipynb](chat-restyle.ipynb): what two style dirtiers cost the calm chat page while a run streams (a
  `:has()` anchored on the page root, the inherited `--busy-fade` pulse on a pending step), measured as long frames and
  frame gaps over ten alternating 4x runs per build and one devtools trace each; what is left (the code morph's share);
  and the frame bound the two-execs spec may assert. Rows pinned from the measuring runs. Generator: `make-chat-restyle.py`.
