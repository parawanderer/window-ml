# Spec: `ml.image`, a cell reads an image (DRAFT for the coordinator, not pushed)

**Status: drafted 2026-11-24; nothing built.** Rulings 114 and 121 (README.md, the repl plan). Lands after #2158,
the stored image format (POINTER_VALUES.md) and `ml.fetch` storing image bodies. Where another spec owns a line it is
pointed at, not restated.

## The member

`img = ml.image(src, margin=0)` returns an image that keeps its page transform when it has one (ruling 114):
`img.pt(x, y)` and `img.box(...)` give a point or a box in image pixels, and the worker mints `@pt`/`@box` from the
exact point and box types found in the cell's return value, at a bounded depth and count. The transform is worker-side
state a cell cannot set. A derived image, and an image from a data URL or a stored value, has no `.pt`. It replaces
the `image` and `cast` arguments of the `python_exec` tool. `ml.image` makes no request, ever (ruling 121 (4)).

**Returns or raises.** A call that has pixels to give RETURNS an image. When it is less than was asked for (only the
drawn pixels), it returns with a NOTE: one fixed sentence, printed unasked as one line under the cell's output, as a
truncated value's line is (ml-facade.ts), and kept on the image as `img.note`. A call with nothing to give RAISES
`MlError` with the sentence as its message. Each sentence below says which.

## Sources

| `src` | What is read | Transform | Asks |
| --- | --- | --- | --- |
| an element (a selector or a found element) | its capture, through `look`'s masks (ruling 30) | yes | never, when the capture has no page-visible effect (ruling 114) |
| a URL of a loaded image (below) | the image the page already loaded, by the read below | through one element (below) | never |
| a `data:` URL | its bytes, decoded in the cell | no | never; inside the dialect |
| an `@tool:` pointer, or what `ml.fetch` returned | the stored image value (POINTER_VALUES.md, the stored image format) | no | never |
| any other URL | nothing: raises, naming `ml.fetch` | | |

**Why a URL is accepted by both `ml.image` and `ml.fetch`, and behaves differently.** A URL means two different
things in the two calls, and each call does only its own. `ml.image(url)` asks the browser for a picture it already
has: the URL is a NAME for a file the current page loaded, and the read sends nothing, so it can return exactly what
the page received, a logged-in image included, and no more. `ml.fetch(url)` asks a server for it now: the URL is an
ADDRESS, and the request is something a server sees, so it goes through the fetch gate whatever page the URL came
from. Embedding an image does not make fetching it free: a hostile page can embed many, and which of them a cell
re-fetches, and when, is a message to that page's server. The same string can therefore succeed in one call and ask
in the other, and that is the design: the page's access covers what the page already has, and the fetch gate covers
anything that reaches the network. A download is `ml.image(await ml.fetch(url))`.

**What counts as a loaded image.** A URL names a loaded image when an `<img>` in the current document, or in one of its
frames, has that URL as its `currentSrc`. The URL is resolved to an absolute URL against the page's base, and the match
is read at the time of the call. A redirected image matches under the URL `currentSrc` reports, and no other is
guessed. This needs no debugger and no particular route. An image with no `<img>` is NOT a loaded image here: a CSS
background, a favicon, a `fetch`ed body, a `<canvas>`, a `<video>` frame. A URL of one raises the not-loaded sentence.
Where the URL string came from does not matter: a read that sends nothing leaks nothing however it was chosen. A hidden
or 1x1 `<img>` counts and is read: this is more than `look` shows, and it is accepted because the bytes never reach a
page (below).

**The transform of a URL source.** When several `<img>` show the URL, the image's transform is that of the first in
document order with a rendered box in the viewport, and when none has one there is no `.pt`. The bytes read are the
same whichever element it is, since every one of them shows the same file.

## The loaded-image read

**The contract.** A cell gets the image the current page loaded, at the best quality the browser will hand over: the
file as the page received it when it can be had, else the decoded pixels at the image's natural size, else the pixels
as drawn. It never asks the person, makes no request, and never reaches a page (below). How it is read is an
implementation detail, not a rule (ruling 122; Shane, 2026-11-24: "the CDP rules were there previously because it was
doing escalated actions like clicking in an external origin iframe"). Any route must keep these four rules:

- **No request.** **UNVERIFIED** until requests are counted at a server in a real Chromium for a memory-cached image,
  one evicted from the memory cache, a `no-store` image, a cross-origin one, one in a subframe, a redirected one, a
  `srcset` variant and a lazy image not yet loaded. A route that sends a request in any case is not used for that case.
- **Nothing in the page changes.** No element is added to its DOM (a page `MutationObserver` sees nothing), no load is
  started, no script runs in its main world.
- **No ask, on any route** (ruling 122). Reading an image is not one of the reserved actions the debugger's approval
  exists for.
  The `cdp` JSDoc (contract-config.ts) and CDP_CLICK.md gain one sentence: "Reading a file the current page already
  loaded is not a reserved action: it makes no request and changes nothing in the page, so it attaches without asking."
  Chrome's "is debugging" banner can then flash for a read (a detection-surface.md row).
- **Bounded before it allocates.** The pixel charge (ruling 105) is taken from the natural size before any decode;
  past the hard bound the read is the drawn pixels.

What the cell can tell is a fact on the image, not a mechanism. `img.source` is one of three values:
- `"file"`: the bytes as the page received them. Metadata is included and never printed in the text view, and an
  animation keeps its frames.
- `"pixels"`: decoded at the natural size, with metadata dropped. An animation gives the frame `drawImage` defines (the
  default image, else the first frame), and an SVG is the raster drawn at its natural size.
- `"drawn"`: the pixels on screen, at the size they are drawn, with whatever the page draws over them. It always
  carries a note.

**The route as built (non-normative; it can be replaced freely while the four rules hold).** The matching `<img>`, when
it is `complete` with a natural size above zero, is drawn on a canvas the content script makes in its own world. That
answers when the canvas is not tainted: a same-origin or CORS-enabled image. A tainted one, in practice cross-origin
and logged-in, is read over the debugger (`Page.getResourceContent`, the renderer's own copy) when the `cdp` setting is
on and the attach succeeds; a failed attach is not retried. Anything else, and a copy that is gone, is the element's
crop. Never a fetch.

## What the model sees of an image (ruling 123)

Reading, computing on or returning an image puts no pixels before the model (Shane, 2026-11-24: "Returning an image
just gives you a pointer. It doesn't give you the full object."). A returned image is shown to the person; the model
gets its pointer and its text view, one line of facts that POINTER_VALUES.md's stored image format defines as an
image's preview. Pixels reach the model only through `look` on the pointer, or `verify` on the cell, which is an
inline chained `look` (`verifyPyImage`: the image attached for a driver that sees, a vision reader's description
otherwise). Nothing else does. `ml.fetch` and `fetch_url` storing an image body follow the same rule: the text line
and the pointer.

Which returned values become an image pointer stays as on main (python-runtime.ts, "Auto-render by RETURN TYPE"): the
cell's value itself when it is a PIL image, a matplotlib Figure or Axes; and, for a cell that returns nothing (or only
plot artists) and did not fail, its open figures, the first six stacked into one image. An image inside a returned list
or dict is not one.

## Writing an image to disk (rulings 124, 125)

A cell writes an image under `/files/agent/` with the dialect's listed writers (ruling 125 builds ML_TABLE.md's "The
model's writable folder", which lands before this); there is no new member, and neither write asks.

- `img.save("/files/agent/x.png")` is the admitted `Image.save`, a `writes(path arg)` row. It RE-ENCODES: PIL writes
  the format the name or `format=` gives. NOT YET RUN in a worker-hosted run; the PR runs it first and names any format
  whose `save` does not reach the path checker.
- `img.bytes` holds the stored bytes as they are, for a `source="file"` image and for a fetched one (`None` for
  `"pixels"` and `"drawn"`). `ml.fs.writeFile("/files/agent/x.jpg", img.bytes)` writes the original unchanged, so a
  JPEG is not silently re-encoded. Its metadata (EXIF) goes to disk with it.
- `open(path, "wb")` stays outside the dialect and asks (ML_TABLE.md, "Not admitted"); its refusal names
  `ml.fs.writeFile`.
- From a pointer: `ml.image("@tool:…")`, then either write. This is the composed route ruling 119 chose over
  `ml.fs.cp("@tool:…")`, which stays deferred.
- The session's quota, the name mask (#2166) and the summary line naming what a turn wrote are what any write under
  `/files/agent/` has (FILE_ATTACHMENTS.md, "`/files`: the layout…" and "Writes"). Once `/files` is on the person's
  disk (ruling 119 (2)), the file is in their session folder.
- A page-started cell has no `/files`: the mount is attached only to a worker-hosted run's own worker
  (files-host.ts:22-29, `attachFiles` returns unless the principal is `run:`), and the tables removal's sentence for
  such a cell (#2158, src/ml/ml-python.ts:92 in `hoistTables`: "a cell started from a page has no /files/; read an
  attached file in an agent run's python_exec") is the model's explanation there.
- JS: a JS cell writes image bytes it holds with `ml.fs`'s write members (session-store's, ruling 119 (1)), which take
  bytes (Uint8Array, ArrayBuffer or a string), not a stored value or a pointer; turning a value into a write is the
  deferred `ml.fs.cp`.

## A data URL

Decoded in the cell, inside the dialect. The bytes must sniff as a raster image (`imageMime`); an SVG is refused, since
it carries scripts and outside references. Its decoded bytes are held to `ml.fetch`'s binary cap, 64 MB
(`FETCH_BINARY_MAX`, sw-fetch.ts), the one bound on an image's bytes whichever way it came, since a data URL and a
fetched image become the same stored value; what bounds memory is the pixel charge, taken before the decode allocates.
`IMAGE_FETCH_MAX` (16 MB) is the page's image fetch (sw-image-fetch.ts) and does not apply.

## Where it runs

Every source is read in a run the worker built. The bytes of a loaded image never reach a page: not in `res.outputs`
(`AgentOutput` kind "image" keeps what it holds today), not through a main-world `exec`, not in a page-started cell.
An `exec` member that runs in an isolated world is not excluded by this (ruling 122, below).

**A page-started cell** keeps what a page has today and gains nothing. The page's own `ml.pythonExec(code, { image })`
(contract.ts) keeps its `image` option unchanged: ruling 114 removes the TOOL's arguments, and the page's call is a
separate surface that captures the page's own element under the origin gate, as it does now. Inside that cell,
`ml.image` takes a data URL and a stored value its own gate let it hold. An element or a URL raises: "In a cell a page
started, ml.image reads only a data URL or a value this page was given; pass the element as pythonExec's image
option."

## What the model reads (each sentence to the coordinator for review)

- A URL that names no loaded image (RAISES): "ml.image reads only images this page has already loaded, and makes no
  request; this URL is not one of them. To download it, use ml.image(await ml.fetch(url)), which may need the person's
  approval like any fetch."
- A loaded image not yet loaded (lazy): with a rendered box in the viewport it RETURNS `"drawn"` with the note "This
  image has not finished loading; this is what is drawn there now." With no box in the viewport it RAISES "This image
  has not finished loading and is not on screen, so there is nothing to read yet."
- `cdp` off, for an image only the debugger could read (RETURNS `"drawn"` with the note): "This is the image as drawn,
  at the size it is drawn. Its file can be read only with the debugger, which is turned off (Settings → Advanced →
  Debugger-based actions and user scripts)." Label to be confirmed against the panel.
- Attach refused (RETURNS `"drawn"` with the note): "This is the image as drawn, at the size it is drawn. The debugger
  could not attach to this tab (DevTools may be open)."
- Either of the two above, with no rendered box in the viewport (RAISES): the same second sentence, after "This image
  can be read only as drawn, and it is not on screen."
- The hint on `ml.fetch` (worker-built runs only; computed from the page's `<img>` elements only when the fetch already
  asked or was refused, never causing an attach): "This image is already loaded on the page: ml.image(url) reads it
  without a request." In `fetch_url`'s result: "This image is already loaded on the page: in python_exec,
  ml.image(url) reads it without a request."
- The description's line: "a URL here names an image the page already loaded (read without a request); to download
  one, pass await ml.fetch(url)."

## Rows (red team, rule 10; each fails first)

- No route makes a request: counted at the server, for each case in the UNVERIFIED list, and for a lazy unloaded image.
- A page-planted image re-read many times makes zero requests (the subset channel); a URL that names no loaded image
  raises and names `ml.fetch`.
- A CSS background, a favicon and a fetched body are not read through `ml.image(url)`.
- A tainted image never answers through the canvas (it throws, and the read takes another route).
- The read leaves the page's DOM and its observers untouched: a page `MutationObserver` sees nothing.
- A read stays within the current page's frames; an element from before a navigation is not used.
- The bytes reach no page: `res.outputs`, a main-world `exec`, a page-started cell; a page-started cell's element and URL
  reads raise.
- With `cdp` on, an attach for a read happens only for a tainted image, and a refused attach is not retried.
- A data URL: SVG refused; past the byte cap refused; a decompression bomb stopped by the pixel charge.
- A detection-surface.md row: the banner now also flashes for a read, and a page where nothing else attached now
  attaches for it (a new attach occasion, not a new kind).

## Not decided here

- `IMAGE_NATURAL_MAX` and the pixel rate: ruling 105's capture bound, once the element-capture section names it.
- The JS REPL's read of a loaded image (ruling 122's second part): `exec` reads one under this contract and its four
  rules, in an isolated world only, never page-started, with its own red-team pass. Not scheduled; it follows this.
- Which frame `"drawn"` gives for an animation: the one on screen at capture time, by construction.
