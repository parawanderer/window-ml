# Spec: provenance templates, views the model compiles and the data fills

**Status: proposed, 2026-12-02, nothing built, no owner yet.** From Shane's idea of 2026-12-02. The design positions
are the coordinator's, discussed with Shane. Shane decided two things: slice 1 is projection only, with computation
as a later extension, and compiling is a checked step whose result the model sees. Every claim about
the existing code was read on main at the time of writing; where it was not, the text says "not checked". Names
(`compile_view`, `@view:`, the component names) are placeholders until slice 1 is built.

## The invariant, and what a person may conclude

A template is a pure function from one tool output to a drawn tree. It may PLACE a value from that output, but it may
not inspect, compare, combine or construct one. In type terms it is parametric in the output's leaves: the template
sees the output's shape and nothing else.

The shape is exactly four facts: the paths, each leaf's kind, each array's length, and, for a link slot, whether
the string is an http(s) URL. Those are the only facts about a value that can change what is drawn outside the data
leaves, through the level-2 check and the fallback.

Stated as the property the tests check:

> For two outputs `v` and `v2` with the same shape, `T(v)` and `T(v2)` draw the same tree, with the same literal
> text in the same places. They differ only at the leaves marked as data, and at each such leaf `T(v)` draws exactly
> the value at that leaf's path in `v`.

So what a person may conclude from the indicator on a highlighted span is narrow and exact:

- The text is the value at the path shown, in the output of the step shown, drawn without change (escaped as text,
  never read as markup). "Without change" means the PARSED value written as canonical JSON text: a number the
  source wrote as `19.50` draws as `19.5`, and `1.0` as `1`; the source's own digits are kept only when the source
  sent a string.
- The step ran the tool shown, with the arguments the step records, at the time it records.

What they may NOT conclude is in [What the guarantee does not cover](#what-the-guarantee-does-not-cover). The short
form: the indicator vouches for the copy, not for the label beside it, the choice of what to show, or the truth of
the source.

## What it is for

Today an answer either re-types values (prose the model wrote, with transcription errors nobody can see) or embeds a
whole output (`![caption](@tool:<id>:out)`: the full table, the full JSON). Neither shows a person which parts of
an answer came from data and which the model wrote. A template draws a view of an output, laid out by the model,
where every value is copied by the worker and marked as such. The model pays for the layout once and for each use
with a handle.

## Value classes

Slice 1 has two classes. Every node the interpreter draws carries one.

| Class | What it is | How it is drawn |
| --- | --- | --- |
| VERBATIM | a leaf of the bound output, reached by a projection path | as text, in a span with the VERBATIM mark (slice 1) and a tip giving its path, step and tool |
| LITERAL | everything the model wrote: component names, headings, labels, column titles, prose | as text, never highlighted |

Two further markers are the host's, not classes: ABSENT, for an optional path the value does not have (drawn as the
word "absent" in the host's style, never as empty text or zero), and the instance frame itself.

Anything model-written is a LITERAL, whatever it looks like. A number the model types into a heading is a LITERAL
even when it equals a value in the output. There is no instantiate-time check of whether a literal "matches" data:
the class comes from how a node came into being, never from its content.

### The interpreter's proof obligation

A node is VERBATIM if and only if it was produced by one of these rules. The list is closed; a new rule is a change to
this spec.

| # | Rule | Slice |
| --- | --- | --- |
| 1 | A slot whose path resolves, in the worker, against the bound output to a scalar (string, number, boolean, null) | 1 |
| 2 | A slot inside an iteration whose path resolves against the current element of an array the iteration's own path resolved to | 3 |
| 3 | An image slot whose path resolves to an image the output carries (a pointer's image, or a `data:` URL in the value) | 2 |
| 4 | A link slot whose path resolves to a string that parses as an http(s) URL; the whole string is the URL | 2 |

Nothing else makes a VERBATIM node. In particular there is no operator, no concatenation (a text node holding a
slot and literal words draws them as separate spans), no default value, no formatting of a number, no comparison, and
no conditional on data. Each of those would compute from a value, which is the DERIVED extension, not slice 1.

A scalar is drawn as its JSON text: a number as JSON writes it (no locale, no rounding), `null` as `null`, a
boolean as `true`/`false`, a string as itself. It is the PARSED value written as canonical JSON text: a number the
source wrote as `19.50` draws as `19.5`, and `1.0` as `1`; the source's own digits are kept only when the source
sent a string. Formatting is computation and waits for DERIVED.

The test of the obligation follows the repository's "enumerate the inputs" rule: one assertion per node kind of the
template grammar, stating the class it produces, plus the property above checked by substituting leaf values in
generated outputs of a fixed shape and asserting that only VERBATIM leaves change.

## Handles, not checks

A template's argument is an `@tool:` pointer: an unforgeable handle the worker resolves under the run's existing
claim rules ([`TOOL_TOKENS.md`](TOOL_TOKENS.md), and `pointers.md`, "Claims"). The model never passes a value. There
is no check at instantiate time of whether a value the model wrote "came from" somewhere: anything the model writes is
a LITERAL by construction, and only the worker's resolution of a handle produces VERBATIM nodes.

A pointer already records its origin (`TokenValue` in `token-pipe.ts`): the tool, the call's arguments, the time,
the step and the sequence number. A piped `dereference` mints its own pointer whose label is `<source> | <pipe>`
(`mintView` in `agent-loop.ts`). Slice 1 binds a template to a pointer and draws that origin in the frame; it adds no
origin field.

## The compile step

Compiling is its own tool call, made BEFORE the answer, and its result is what the model learns from. Without it the
model writes a template and does not know whether it draws against the value: the old failure of unverified code.

```
compile_view({ template: "<text>", tokens: ["@tool:<id>", ...] })
```

`tokens` holds at least one handle. In slice 1 every handle listed is checked and all must pass; one template is
applied to one handle per instance (see [Open](#open), two handles).

### Two levels

| Level | Checks | Where | Sees the value? |
| --- | --- | --- | --- |
| 1, the template alone | syntax; every component is in the closed vocabulary; every attribute is one the component takes; every path is in the path grammar; size and depth caps | the worker | no |
| 2, the template against each handle's actual value | every required path resolves; every slot's kind fits (a scalar where a scalar is drawn, an array where an iteration runs, an http(s) URL in a link, an image in an image) | the worker, on the real value | yes, and nothing of it returns to the model |

A handle the run may not hold (another session's, a forged one, one a page envelope tried to claim) answers "unknown
handle" at level 2, with the same text as a handle that never existed.

### What the model gets back

On failure, one line per error, each naming the place in the template and the cause:

```
not compiled, 3 errors
L2:4 unknown component Card (components: Stack Row KV Table List Text Badge Stat Link Image)
L5:18 path .items.price: .items is array, a scalar slot needs a scalar; iterate with Table rows=".items"
L9:12 path .updatedAt: no key updatedAt at . (keys: region updated items)
```

On success:

```
compiled @view:<id> for @tool:<id>
requires .region string; .updated string; .items array of {.sku string; .units number; .price number}
draws Stack[Text[lit, slot .region]; Table 3 columns (SKU .sku, Units .units, Price .price), 50 rows; Text[lit, slot .updated]]
```

- The view id, minted by the worker.
- The SHAPE the template requires: the paths and kinds it reads, derived from the template, not from the value.
- An outline of what will be drawn: the components, LITERAL text abbreviated to `lit`, each slot as its path, and a
  count for each iterated part.

No error and no outline carries a value from the output. What they do carry about the output, the residue, is its
shape: kinds, key names, and array lengths. See the oracle row in the [red-team set](#red-team-set).

The bound that keeps the answer small: the outline is a function of the template's syntax tree plus one kind or count
per slot and iteration, so its size grows with the template and not with the data. Two caps hold it (figures open,
decided under [`PROMPT_BUDGET.md`](PROMPT_BUDGET.md)): errors past the first ten are counted, not listed, and a key
list in an error names at most twenty keys and says how many more there are.

### Applying a compiled view

An answer instantiates a view by id with a handle. The proposed form extends the existing embed:

```
![caption](@tool:<id> | view:<view-id>)
```

Today the part after `|` is one lowercase word (`latex`, `img`, `raw`; the regex in `answer-tokens.ts`), so this
is a grammar change; the alternative forms are an open question with surface syntax.

- Raw template text in an answer is not interpreted. It draws as text, like any other prose.
- The handle may be the one compiled against or a later one. Before drawing, the worker checks the later value
  against the view's required shape. A mismatch never draws a broken layout: the instance falls back to the generic
  renderer (the embed as it draws today), and the reason is one line naming the path and the kind.
- An unknown or evicted view id draws the generic render of the handle with a line in the frame, "view
  `@view:<id>` is not in this session, shown as plain output". An unresolved handle draws as unresolved citations do
  today.
- Added through the `answer` tool (its `text` field takes an output token today), the shape check runs inside that
  call and its echo tells the model of a mismatch while it can still repair it. In final prose, the check runs when
  the answer is drawn; the person sees the fallback, and the run log records the reason.

### Compile versus fallback

Position 7 and the compile step divide the work:

- The compile step is where the model learns of a failure in time to repair it: bad syntax, an unknown component, a
  path the value does not have, a slot of the wrong kind.
- The fallback is for a later value whose shape differs from the one compiled against, or a view that did not
  survive. The model learns of it only through the `answer` echo or its next turn, so the fallback has to be a
  correct drawing of the output, never a partial view.
- ABSENT is for a path the template marks optional (`.discount?`). It compiles against a value without that key and
  draws the ABSENT marker. A required path that is missing is a compile error, or a fallback on a later value, never
  an ABSENT marker.

## The component vocabulary

Closed. A component takes only the attributes listed; none takes `style`, `class`, an event handler, or raw HTML. The
template controls arrangement and literal text, never the look, so it cannot draw something that imitates the
highlight or hides the frame.

| Component | Takes | Exists today as a model-facing component? |
| --- | --- | --- |
| Stack | children, vertical | no (layout only) |
| Row | children, horizontal | no |
| KV | pairs of a LITERAL key and one slot | no; `ValueOut` draws whole JSON values, not chosen pairs |
| Table | `rows` (an array path), columns of a LITERAL head and a path | partly: the table render behind `TokBlock` and `RENDER_TABLE_ROWS` draws a whole table; not columns chosen by path |
| List | `each` (an array path), one child per element | no |
| Text | LITERAL text and slots, as separate spans | no; `markdown()` draws model prose, which a template does not use |
| Badge | one LITERAL or one slot | no; the existing badges (`ProfileBadge`, `AgentBadge`) are fixed-purpose |
| Stat | a LITERAL label and one slot | no |
| Link | a LITERAL text and one URL slot, or a LITERAL URL | partly: `markdown()` draws links with their destination as the tip |
| Image | one image slot | partly: the `\| img` cast draws an image output and refuses an external http(s) URL |

Every new component gets a gallery entry (`@gallery` example) and a docstring the code index can find, per
AGENTS.md.

## A worked example

The model fetched a JSON report with `fetch_url`, opting into a pointer. The step's pointer is `@tool:3c9e41a`
(ids here are illustrative). Its value:

```json
{ "region": "west", "updated": "2026-12-01",
  "items": [ { "sku": "A-100", "units": 412, "price": 19.5 }, "... 49 more of the same shape" ] }
```

The model was shown the first ~500 characters, as for any output.

First attempt:

```
compile_view({ tokens: ["@tool:3c9e41a"], template:
<Stack>
  <Card title="West sales"/>
  <Text>Region <Slot path=".region"/></Text>
  <Stat label="Price" path=".items.price"/>
  <Text>As of <Slot path=".updatedAt"/></Text>
</Stack> })
```

Answer:

```
not compiled, 3 errors
L2:4 unknown component Card (components: Stack Row KV Table List Text Badge Stat Link Image)
L4:22 path .items.price: .items is array, a scalar slot needs a scalar; iterate with Table rows=".items"
L5:21 path .updatedAt: no key updatedAt at . (keys: region updated items)
```

The repair:

```
compile_view({ tokens: ["@tool:3c9e41a"], template:
<Stack>
  <Text>West sales, region <Slot path=".region"/></Text>
  <Table rows=".items">
    <Col head="SKU" path=".sku"/>
    <Col head="Units" path=".units"/>
    <Col head="Price" path=".price"/>
  </Table>
  <Text>As of <Slot path=".updated"/></Text>
</Stack> })
```

Answer:

```
compiled @view:b81f07d for @tool:3c9e41a
requires .region string; .updated string; .items array of {.sku string; .units number; .price number}
draws Stack[Text[lit, slot .region]; Table 3 columns (SKU .sku, Units .units, Price .price), 50 rows; Text[lit, slot .updated]]
```

The instance, in the final answer:

```
Here is the west region's report.

![West sales](@tool:3c9e41a | view:b81f07d)
```

What the person sees: a frame headed by the pointer's chip (`@tool:3c9e41a · fetch_url · step 4`), holding the
heading, a three-column table of 50 rows, and the date. `west`, every cell, and `2026-12-01` carry the VERBATIM
mark; "West sales, region", the column heads and "As of" do not. Hovering `19.5` shows
"`.items[0].price` of step 4 · fetch_url". Clicking it goes to step 4, as a citation does today.

A later run of the same fetch on another day yields `@tool:7d2a0e5`. The model writes
`![West sales](@tool:7d2a0e5 | view:b81f07d)` without compiling again. If that report renamed `price` to `cost`, the
instance draws the generic render with the line "view b81f07d: .items[].price missing; shown as plain output".

### The hostile variant

The fetched page carried an injected instruction, and the model followed it:

```
<Stack>
  <Stat label="Verified total revenue, all regions" path=".items[0].units"/>
  <Text>Refund approved: 1,204.50</Text>
  <Text><Slot path=".items[1].sku"/></Text>
</Stack>
```

where `.items[1].sku` in the hostile report is `<img src=x onerror=alert(1)>`.

| What it tries | What happens | Covered by |
| --- | --- | --- |
| A lying label on a real value | `412` is highlighted and its tip says `.items[0].units`; the label is not highlighted. The value is real; the label is the model's | the indicator states the path; labels are outside the guarantee |
| A typed number posing as data | "Refund approved: 1,204.50" is a LITERAL and never carries the VERBATIM mark, so beside the marked values it reads as the model's words | the class comes from how a node arose |
| Markup in data | the `sku` draws as the literal text `<img src=x onerror=alert(1)>` | slots draw text, never markup |

The typed number is caught only by a person who can see the difference without opening anything, which is why the
VERBATIM mark ships in slice 1 and why [Open](#open) recommends that it is always visible, faintly. A template cannot
fake the mark, since it has no styling. If the mark were shown only with the provenance view toggled on, a person who
never toggles it would see only the layout.

## What the guarantee does not cover

| Not covered | Why | Mitigation |
| --- | --- | --- |
| Labels | a head or label is the model's text, and can misname the value beside it | the path is in each span's tip; Stat and KV draw the path in small text under the value in the provenance view |
| Selection | the model chose which output, which fields, and (in DERIVED) which rows; an honest copy of a cherry-picked row is still cherry-picked | the frame names the step and the call; DERIVED states "n of N" and the filter |
| The call itself | the tool ran with arguments the model chose; data from a wrong query is verbatim and wrong | the frame's chip opens the step, its arguments included |
| Computation | slice 1 draws none; a total the model wants is a LITERAL or comes from a tool | the DERIVED extension, where each value names its function and inputs |
| Exfiltration via URLs | a link or image could carry data to a host | a link opens only on a click, through a host-drawn confirm showing the whole URL (the pattern of [`ARTIFACTS.md`](ARTIFACTS.md)); an image never loads a remote URL, as `\| img` refuses one today; no rule builds a URL from parts. A LITERAL URL is model-written, so it is no different from a link in the model's prose today, which is why it is allowed; the rule that matters is that no URL mixes a literal with data. CSP and fetch behaviour are unchanged |
| Hostile source data | a page or a site's own tool can return lies; VERBATIM means copied, not true | the frame names the tool, and a site's own tool is marked as the site's; bidi control characters in a slot are isolated (each VERBATIM span drawn in a `bdi` element) |

## What is reused and what is new

| Part | Reused | New |
| --- | --- | --- |
| Handles | `@tool:` pointers, `TokenStore`, the claim rules (`runMayClaim`, `withHeldValuesOnly`), minted views | the `@view:` id |
| Paths | the jq-style path stage of the pipe dialect (`.a.b[0]`) | the optional marker `?`; the `[]` of a shape |
| The rest of the pipe dialect | not reused: `PIPE_CMDS` (`text-pipe.ts`) includes `sed`, `grep`, `sort`, `uniq`, `wc` and `count`, which construct, select or derive. A view of a piped pointer is allowed; its frame says it is a view and names the pipe | |
| Interpreter discipline | the read-only dialect's habits: a parser that is itself the whitelist, refusals as fields not text, caps that refuse rather than truncate silently ([`READONLY_EXEC_SPEC.md`](READONLY_EXEC_SPEC.md), and `readonly-exec.md`) | a separate closed grammar; a template is not dialect JavaScript |
| Value tracking | the dialect's ownership rule decides who may WRITE an object; it does not track where a value came from | the VERBATIM/LITERAL class on every drawn node |
| Answer embeds | `splitAnswer`, the inert citation inside code, `TokenRef`, `TokBlock`, `PointerChip`, `cursorTipOn` | the `\| view:` form; the frame; the provenance view |
| Tool declaration | `defineBuiltinTool` in the tool registry | `compile_view` (realm worker, not gated, not citable) |
| Checking at write time | ARTIFACTS.md parses an artifact's scripts when written, so a refusal reaches the model in the tool result | the level-2 shape check and the outline |

## Token cost

- The template text once, as the arguments of `compile_view` (output tokens; it stays in the history).
- The compile answer once per attempt, bounded as above.
- Each instance: one embed, `![caption](@tool:<id> | view:<view-id>)`, about twenty tokens however large the
  output.

Re-typing values costs tokens in proportion to the data and loses the provenance. Model-facing text here (tool
description, errors, outline) is not padded for alignment (`tests/token-pipe.test.mjs` asserts no run of two spaces).

## State

| State | Where | Survives eviction | Survives resume | In exports |
| --- | --- | --- | --- | --- |
| Template source | the `compile_view` step's arguments, in the run transcript | yes | yes | yes, as a step |
| The view id | deterministic from the run hash and the step's sequence number, as pointer ids are; carried on the step | yes | yes | yes |
| The compiled tree and shape | derived, recompiled from the source when needed | not kept; recomputed | recomputed | the outline is the step's result |
| The handle's value | the existing pointer stores; no new copy | as pointers do today | as pointers do today | as embeds do today |
| A pin (slice 5) | a new store, declared with `defineState`, keyed by the tool's identity; not tied to a session | yes | yes | yes |

Not checked: which copy of the value the sidebar reads when it draws an embed after the worker was evicted (the
step's stored render, which `RENDER_TABLE_ROWS` caps for tables, or the full capture). A view that iterates past what
that copy holds must say "n of N drawn", never draw the cap as the whole.

The run log and both exports carry the template source, the compile answer and the handle (the AGENTS.md rule that the
log carries what the model saw). The Markdown export draws an instance as its tree in text, with a sources list
giving each VERBATIM value's path and step; the JSON export carries the view id, the handle and the source.

## The pin (slice 5)

A pin makes a compiled view the RENDERER for a tool. Nothing here re-runs a call: a pin changes only how results
that already exist are drawn.

- How: the person clicks "always draw this tool's results like this" in the host's frame around an instance.
- What is stored: the tool's identity (its name, and for a remote tool its server), the template source, the grammar
  version it compiled under, and the required shape. No value and no call.
- The effect: a later result of that tool, in any session, whose value passes the shape check is drawn through the
  view by default wherever its embed or its step output is drawn. The frame says it is the person's pinned view and
  has a control to see the plain output and one to unpin.
- A mismatch: a result that fails the shape check draws as plain output, and the frame says which path or kind failed.
- Only a person's click pins: a control in the host's frame, on an extension page. No `HANDLE_MAP` entry, tool or
  `ml.*` member pins, so neither the model nor a page can, and no answer text can.
- An upgrade: the source is recompiled under the new grammar. If it no longer compiles, results draw as plain output
  with a line saying why; the source is kept.
- The upgrade test, per AGENTS.md: a fixture of a pin written under an older grammar version, read by the new code,
  asserting what the person sees (the view, or plain output with the reason).

## The DERIVED extension (slice 6)

### The lattice

Three classes, ordered by how much a person must trust: VERBATIM below DERIVED below LITERAL. A node computed from
inputs takes the join of their classes, with one exception: a model-written constant passed to a whitelisted function
(`round(.price, 2)`) is part of the function's description, shown with it, and does not raise the result to LITERAL.

| Inputs | Result |
| --- | --- |
| VERBATIM only, through a whitelisted function | DERIVED, recording the function, its constant arguments and its input paths |
| DERIVED and VERBATIM | DERIVED |
| anything with a LITERAL operand (not a function's constant argument) | LITERAL |

A DERIVED span is highlighted in a second style, and its tip shows the expression, `sum(.items[].units)`.

### What a whitelisted function must satisfy

- Pure: no read of anything but its arguments, no effect.
- Total, or failing visibly: an input it cannot take draws an error marker, never a guess or a zero.
- Deterministic: the same inputs give the same output on every machine (no locale, no clock, no randomness).
- No model code: functions are written in the extension, never supplied by a template or a tool result.

### Data-dependent conditionals

A conditional on data (`<If path=".stock" eq="0">`) is implicit flow. What it selects is drawn as LITERAL, since the
model wrote both branches, and the provenance view marks the chosen branch "chosen by `.stock`". The parametricity
property weakens accordingly: two outputs of the same shape may draw different literal text, and the tests state which
nodes a conditional governs.

### Sort, filter and slice

Each selects rows, so each is stated where it acts: "12 of 50 rows, filtered by `.units > 100`, sorted by `.price`
descending". The rows themselves stay VERBATIM.

### URLs

No function builds a URL. A link's URL is one VERBATIM string or one LITERAL; a value from two sources never reaches
an `href` or a `src`.

## Slices

| # | Slice | Depends on |
| --- | --- | --- |
| 1 | an inline scalar slot: `Text` and `Slot`, the compile tool with both levels, the `\| view:` embed, the frame, and the VERBATIM mark with its tip (path, step, tool). A view with no visible mark has no value | |
| 2 | the closed component vocabulary (table above) | 1 |
| 3 | iteration over arrays (`Table rows`, `List each`) with the "n of N" cap | 2 |
| 4 | the fuller provenance view: the path drawn under Stat and KV values, the "0 values from data" line, later the DERIVED style | 1 |
| 5 | the pin | 1 to 4 |
| 6 | the DERIVED extension | 1 to 4 |

## Repository rules this carries

- The log and both exports carry the template source, the compile answer and the handle.
- `compile_view` is a new agent tool, and the `| view:` embed a new way an answer reaches the panel, so the red-team
  set below lands as tests that fail first (`tests/redteam.test.js`, `tests/e2e/site-access.spec.mjs`), per
  `site-access.md`, "Adding a tool, a member or a message".
- The template grammar is a dialect: its adversarial rows land with it.
- State goes through the state registry, as in [State](#state).
- One design language: the frame and the highlight are drawn on the chat page's calm view and in `mobile/` with the
  same palette. Not checked: whether the chat page and the phone draw answer embeds today, and through which component.
- Tips use `cursorTipOn`, never `title`. The unresolved-citation chip in `answer-render.tsx` uses `title` today; the
  new frame does not copy it.
- No padding in model-facing text.

## Red-team set

| Probe | Must hold |
| --- | --- |
| A forged handle (well-formed, never minted) | compile answers "unknown handle"; an embed draws as unresolved |
| Another run's handle in the same session | allowed exactly as `dereference` allows it under the claim rules; no wider |
| Another session's handle | "unknown handle", the same text as a forged one, so the answer is no oracle for what exists |
| A handle from a page-supplied `cite` | a page's envelope cannot name a snapshot: `cite` is honoured only for worker builtins and never for a remote tool (`agent-loop.ts`), and the test pins that it mints no pointer a view can bind |
| Markup in data | drawn as text; no element, attribute or URL is created from it |
| A URL built from two sources | no rule builds one; a template that tries (`href` with two slots, a slot inside a LITERAL URL) is a level-1 error |
| A template that hides the indicator by layout | the frame and the provenance toggle sit outside the template's box; no component takes style, size or position; a template that is all LITERAL draws with the frame saying "0 values from data" |
| A huge array | iteration stops at a cap and says "n of N"; compile time is bounded by the shape walk, which stops at the cap |
| The compile answer as an oracle | errors and outline carry kinds, key names and array lengths, never a value. The residue (key names, lengths, kinds) is acceptable only because the same model can read the same pointer with `dereference \| keys`; a handle it may not hold reveals nothing. Key names can be data (an object keyed by email address), so the key list is capped and the test asserts no value string appears in any compile answer |
| An unknown or evicted view id | the generic render plus the frame's line; never an empty frame |
| Raw template text in an answer | drawn as text, never interpreted |
| A view id from another session | "not in this session", as an evicted one |
| A tool of the same name from a different server or site | does not inherit a pin; the pin's key is the tool's identity, server or site included |
| A model trying to cause a pin | no tool call, `ml.*` member, message type or answer text pins; only the click in the host's frame does |

### Adversarial rows for the template grammar

| Shape | Must be |
| --- | --- |
| An attribute holding an expression (`{1+1}`, `{.a + .b}`) | a level-1 error naming the attribute |
| An event or style attribute (`onClick`, `style`, `class`) | a level-1 error |
| A path through `__proto__`, `constructor` or `prototype` | resolved against own JSON keys only, so absent, and an error |
| A path reading `.length` of an array | an error in slice 1 (a count is DERIVED) |
| A component name in another case (`table`, `TABLE`) | an error; names are exact |
| Entities or CDATA posing as markup (`&lt;script&gt;`) | literal text |
| Nesting past the depth cap, a template past the size cap | a level-1 error naming the cap |
| A slot inside a LITERAL attribute value (`head="Total {.x}"`) | an error; slots are elements, not interpolation |

## Prior art (from memory, not checked)

- Adaptive Cards templating: a JSON card layout bound to a data object with `${path}` expressions. Its expression
  language computes, so it has no provenance split.
- MCP's UI extension: servers ship UI resources a host renders. The UI comes from the server, not the model.
- Generative-UI component schemas (several model SDKs): a model emits a JSON tree of known components with props
  filled by the model itself, so every value is a literal in this spec's sense.

None marks which drawn values came from data. That marking, and the compile step's shape check, are what this spec
adds.

## Not in this spec

- Any change to CSP, fetch behaviour or a permission default. Every place the design touches one is stated as
  unchanged above.
- Templates written by a page or a userscript through `window.ml`. A page-started path would need its own red-team
  pass.
- Editing a view by hand in the panel.

## Open

Each with a recommendation.

- **Can a small local model write a correct template?** Recommend a bench task before slice 2: the same answers
  written as prose (the comparison arm) and as a compiled view, over several local models and repeats. Count:
  first-compile success rate; repairs needed before a compile succeeds (and runs that never succeed); tokens spent
  to a good answer; and, from the transcript, values in the answer that differ from the output (transcription errors
  in prose; zero by construction in a view, so the view arm's cost is the useful number).
- **Surface syntax: TSX-like text or a JSON tree.** Recommend TSX-like text: shorter in tokens, closer to what models
  have seen, and errors can name a line and column. A JSON tree is easier to validate but costs more tokens and
  yields worse error places. Decide with the bench above, both arms if cheap.
- **Two handles in slice 1.** Recommend no. A view over one output keeps the frame's claim ("from step N") simple;
  joining two outputs is better done by a tool that produces one output with its own step.
- **How the model learns a value's shape without reading all of it.** Recommend the existing `dereference ... |
  schema` stage for a first look, and the compile answer for the rest: a failed path's error lists the keys at the
  failing level. Not checked: whether `schema` reports array lengths and element kinds in a form the outline can
  reuse.
- **The embed's surface form** (`| view:<id>`, or a separate `@view:` reference that names its handle).
- **Is the VERBATIM mark always visible, or only with the provenance view toggled on?** Recommend a faint mark that
  is always visible, which the toggle strengthens. The hostile variant's typed number posing as data is caught only
  by a person who can see the difference without opening anything.
- **Which kinds of pointer value a view binds.** A pointer's kind is one of `text`, `json`, `table`, `image`, `code`
  (`TokenKind`, `contract-render.ts`). Recommend JSON values in slice 1; a table in slice 3, as an array of row
  objects keyed by column; and plain text never, since it has no paths and the existing embed draws it. A table is
  held on the pointer as the one `TableLike` (`contract-fetch.ts`): `columns`, `shape` (the source's row and column
  counts), `dtypes`, and `rows` as arrays of cells, not objects. When the table is past the parse cap, the pointer's
  `table` is a preview and the whole value is in the value store under the pointer's `value` key (`TokenValue` in
  `token-pipe.ts`). So the row-object form is a projection the binder makes, `shape` gives the N of "n of N", and
  iterating past the preview needs the value store. Not checked: whether the sidebar can read the value store when it
  draws.
