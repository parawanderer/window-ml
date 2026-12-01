# Stored image format: accepted pieces for POINTER_VALUES.md (draft, not pushed)

## An image's preview (its text view), ruling 123

One line of facts, each present only when known, in this order:
`Returned an image: <media type>, <W>×<H>, <mode>, <size>[, <N> frames][, source=<file|pixels|drawn>][, <origin>]`
- media type: from the bytes (`imageMime`).
- W×H: pixels.
- mode: PIL's mode name (RGB, RGBA, L, P, CMYK).
- size: the stored bytes through `formatBytes` (resource-model.ts), the formatter model-facing lines already use
  (agent-loop.ts's device and VRAM lines): binary units, two decimals below 100, e.g. "402.34 KiB".
- N frames: only above one.
- source=…: an `ml.image` value's `img.source`, written as the attribute the cell reads.
- origin: "from 3 open figures", or "from the first 6 of 9 open figures" when more were open than stacked.
- Nothing from EXIF or other metadata. No run of two spaces (asserted, tests/token-pipe.test.mjs's rule).
A value that is not a return starts "an image:" instead.
Examples: `Returned an image: image/png, 1280×720, RGB, 402.34 KiB, from the first 6 of 9 open figures`;
`an image: image/jpeg, 4032×3024, RGB, 2.67 MiB, source=file`.

How the model learns to see it: `python_exec`'s `verify` parameter already says the image is attached or described
(tool-details.ts, PYTHON.verify and PYTHON_FULL.verify); `look` on the pointer is not named in the tool's description.
The line carries no hint. PYTHON.verify gains, once: "or look at its pointer later." (to the coordinator with the
other model-facing text).

## The verify descriptions, as accepted (tool-details.ts; goes in the ml.image PR or the stored-format PR, whichever
## touches tool-details.ts first)

- PYTHON.verify: "Look at an image result (a chart) before citing it, or call look on its pointer later. Default false."
- PYTHON_FULL.verify: "Set it when the result is an IMAGE (a chart, a picture) you want to check before citing: the
  image is attached for you to see, or described if you cannot see images; later, call look on its pointer instead.
  Default false: it costs a picture or a model call."
