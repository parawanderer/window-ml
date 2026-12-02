# Spec: provenance templates, views the model compiles and the data fills

**Status: proposed, 2026-12-02, nothing built, no owner yet.** From Shane's idea of 2026-12-02. The design positions
are the coordinator's, discussed with Shane; the decisions below are Shane's. Every claim about the existing code was
read on main at the time of writing; where it was not, the text says "not checked". Names (`compile_view`, `@view:`,
the component names) are placeholders until slice 1 is built.

Decided by Shane, 2026-12-02:

- Slice 1 is projection only; computation is a later extension ([DERIVED](#the-derived-extension-slice-6)).
- Compiling is a checked step whose result the model sees ([The compile step](#the-compile-step)).
- The surface is a strict subset of TSX ([The surface](#the-surface-a-strict-subset-of-tsx)).
- The VERBATIM mark is faint and always visible; the provenance toggle strengthens it.
- One handle per view in slice 1.
- A view binds a JSON value in slice 1, a table in the iteration slice (3), plain text never.
- The model learns a value's shape through `dereference`'s `schema` stage and the compile errors.
- The tool is offered to every model by a short mention, with the full text in `agent_api_docs`
  ([How the model learns of it](#how-the-model-learns-of-it)).

Still open: the embed's surface form, and the lowercase-tag question ([Open](#open)).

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

So what a person may conclude from the mark on a span is narrow and exact:

- The text is the value at the path shown, in the output of the step shown, drawn without change (escaped as text,
  never read as markup). "Without change" means the PARSED value written as canonical JSON text: a number the
  source wrote as `19.50` draws as `19.5`, and `1.0` as `1`; the source's own digits are kept only when the source
  sent a string.
- The step ran the tool shown, with the arguments the step records, at the time it records.

What they may NOT conclude is in [What the guarantee does not cover](#what-the-guarantee-does-not-cover). The short
form: the mark vouches for the copy, not for the label beside it, the choice of what to show, or the truth of the
source.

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
| VERBATIM | a leaf of the bound output, reached by a member chain | as text, in a span with the VERBATIM mark (slice 1: faint and always visible, stronger with the provenance toggle on) and a tip giving its path, step and tool |
| LITERAL | everything the model wrote: component names, JSX text, string attributes, column heads | as text, never marked |

Two further markers are the host's, not classes: ABSENT, for an optional chain the value does not have (drawn as the
word "absent" in the host's style, never as empty text or zero), and the instance frame itself.

Anything model-written is a LITERAL, whatever it looks like. A number the model types into a heading is a LITERAL
even when it equals a value in the output. There is no instantiate-time check of whether a literal "matches" data:
the class comes from how a node came into being, never from its content.

### The interpreter's proof obligation

A node is VERBATIM if and only if it was produced by one of these rules. The list is closed; a new rule is a change to
this spec. Each rule names the admitted node kinds (numbered in [The admitted node kinds](#the-admitted-node-kinds))
that produce it.

| # | Rule | Node kinds | Slice |
| --- | --- | --- | --- |
| 1 | An expression container, as a child of a text-bearing component, holding a member chain rooted at `data` that resolves, in the worker, to a scalar (string, number, boolean, null) | 8 with 10 | 1 |
| 2 | The same, with the chain rooted at a `.map` parameter, resolving against the current element of the array the `.map` was called on | 8 with 10, inside 9 | 3 |
| 3 | `src={chain}` on `Image`, where the chain resolves to an image the output carries (a pointer's image, or a `data:` URL in the value) | 6 with 10 | 2 |
| 4 | `href={chain}` on `Link`, where the chain resolves to a string that parses as an http(s) URL; the whole string is the URL | 6 with 10 | 2 |

Every other admitted node kind produces a LITERAL (4, 5), structure only (1, 2, 3, 9, 11), or nothing (7, and `key`
under 6). Nothing else makes a VERBATIM node. In particular there is no operator, no concatenation (`<Text>Region
{data.region}</Text>` draws "Region " and the value as separate spans), no default value, no formatting of a number,
no comparison, and no conditional on data. Each of those would compute from a value, which is the DERIVED
extension, not slice 1.

A scalar is drawn as its JSON text: a number as JSON writes it (no locale, no rounding), `null` as `null`, a
boolean as `true`/`false`, a string as itself. It is the PARSED value written as canonical JSON text: a number the
source wrote as `19.50` draws as `19.5`, and `1.0` as `1`; the source's own digits are kept only when the source
sent a string. For a parsed JSON number this is also what JavaScript's `String(n)` gives, so a TSX render of the
same template draws the same digits. Formatting is computation and waits for DERIVED.

The test of the obligation follows the repository's "enumerate the inputs" rule: one assertion per admitted node
kind, stating the class it produces, plus the property above checked by substituting leaf values in generated outputs
of a fixed shape and asserting that only VERBATIM leaves change.

## Handles, not checks

A template's argument is an `@tool:` pointer: an unforgeable handle the worker resolves under the run's existing
claim rules ([`TOOL_TOKENS.md`](TOOL_TOKENS.md), and `pointers.md`, "Claims"). The model never passes a value. There
is no check at instantiate time of whether a value the model wrote "came from" somewhere: anything the model writes is
a LITERAL by construction, and only the worker's resolution of a handle produces VERBATIM nodes.

A pointer already records its origin (`TokenValue` in `token-pipe.ts`): the tool, the call's arguments, the time,
the step and the sequence number. A piped `dereference` mints its own pointer whose label is `<source> | <pipe>`
(`mintView` in `agent-loop.ts`). Slice 1 binds a template to a pointer and draws that origin in the frame; it adds no
origin field.

### Which values a view binds

A pointer's kind is one of `text`, `json`, `table`, `image`, `code` (`TokenKind`, `contract-render.ts`).

- Slice 1 binds a `json` pointer: `data` is the parsed value.
- Slice 3, the iteration slice, binds a `table` pointer. A table is held on the pointer as the one `TableLike`
  (`contract-fetch.ts`): `columns`, `shape` (the source's row and column counts), `dtypes`, and `rows` as arrays of
  cells. A view binds it as `data = { columns, rows }` with each row an object keyed by column name, so a cell reads
  `row.sku`, or `row["unit price"]` for a name that is not an identifier. `shape` gives the N of "n of N". Today
  `dereference` hands a table to the pipe as `{ columns, rows }` with rows as cell arrays (`token-pipe.ts`), so the
  slice that binds a table also makes `schema` print the row-object form for a table pointer: the shape the model
  reads has to be the shape it binds. When the table is past the parse cap, the pointer's `table` is a preview and the
  whole value is in the value store under the pointer's `value` key (`TokenValue`), so iterating past the preview
  needs the value store. Not checked: whether the sidebar can read the value store when it draws.
- Plain text, code and images are never bound as `data`. Text has no paths, and the existing embed draws it.

### How the model learns the shape

From the `schema` stage it already has: `dereference({ token, pipe: "schema" })` prints a TypeScript-like type
(`jsonShape`, `dom.ts`) with each array's item count, `key?` for a key that some sampled elements lack, and caps of
depth 6, 40 keys and 25 sampled elements, for example `{ region: string, items: { sku: string, price: number }[] /* 50
items */ }`. That is already the notation of a TSX parameter's type, so the model writes `data.items.map(item =>
item.price)` against the type it was shown. The compile answer does the rest: a failed chain's error lists the keys
at the failing level, and the `requires` line of a success is printed in the same notation, so the two can be compared
by eye.

## The surface: a strict subset of TSX

A template is TSX. Shane's instruction: reproduce the behaviour of TSX as far as possible, so that a model large
enough to use this has a prior for it.

### The governing rule

Every template this language accepts is valid TSX, and means under TSX what it means here. The language is TSX with
constructs removed, never TSX with constructs changed.

The test: each accepted fixture also type-checks as TSX against a declaration file of the components (with `data`
typed as the fixture output's `schema` type), and draws the same tree and text in a reference render. The reference
render runs the template as TSX under Preact (already a dependency) with a reference implementation of each component
that draws its scalar children as canonical JSON text and an `undefined` child as the ABSENT marker. A component
receives `null`, `true` and `false` as children, so it can draw them as text where React's own child rendering would
draw nothing; that is the components' meaning, declared in the declaration file, not a change to TSX. The marks are
the interpreter's addition and are checked by the proof-obligation tests, not by the reference render.

A sketch of the declaration file:

```ts
type Scalar = string | number | boolean | null | undefined;
type Cells = Scalar | Scalar[];
declare function Stack(p: { children: JSX.Element | JSX.Element[] }): JSX.Element;
declare function Text(p: { children?: Cells }): JSX.Element;
declare function Table(p: { children: (JSX.Element | JSX.Element[])[] }): JSX.Element;
declare function Th(p: { children: string }): JSX.Element;
declare function Link(p: { href: string; children?: Cells }): JSX.Element;
```

Not checked: whether the `typescript` devDependency (version 7) exposes a type-checker API a node test can call; if
not, the conformance test writes the fixtures out and runs the compiler on them.

### The form

```tsx
({ data }) => (
  <Stack>
    <Text>Region {data.region}</Text>
    <Text>Discount {data.discount?.amount}</Text>
  </Stack>
)
```

- A template is one function component of one parameter, `({ data }) => ( ... )`, where `data` is the bound output.
  The parentheses around the body are optional, as in TSX.
- A slot is an expression container holding a member chain rooted at `data` or at a `.map` parameter:
  `{data.region}`, `{item.price}`. Index access is allowed, with a non-negative integer or a string literal:
  `data.items[0].sku`, `row["unit price"]`.
- An optional part of a chain is optional chaining, `{data.discount?.amount}`. It draws ABSENT when the key is
  missing. A chain without `?.` is required.
- Iteration is `{data.items.map(item => <Tr>...</Tr>)}`, also with a second, index parameter
  (`(item, i) => ...`) that is used nowhere except in `key`. `key={...}` is accepted and ignored, because models
  write it out of habit: it draws nothing, as under TSX, and it may hold a member chain or the index parameter.
- Fragments (`<>...</>`) and JSX comments (`{/* ... */}`) are accepted. A comment's content is never parsed.
- Attribute strings are LITERAL. A URL attribute is `href={data.url}` (one member chain) or a string literal that
  parses as an http(s) URL, never a template literal or a concatenation.
- JSX text follows JSX's own whitespace and entity rules, since a TSX render applies them: lines are trimmed and
  joined as JSX joins them, and `&lt;` decodes to `<`, which is then drawn as text.

### The admitted node kinds

The closed list, in ESTree-with-JSX names. Anything else is refused at level 1. A new kind is a change to this spec,
with its row in the proof-obligation table and its adversarial rows.

| # | Node kind | Constraint | Produces |
| --- | --- | --- | --- |
| 1 | `ArrowFunctionExpression`, the root only | one parameter, an `ObjectPattern` with the one shorthand property `data`; no type annotation; the body is a JSX node | structure |
| 2 | `JSXElement` | the name is a `JSXIdentifier` in the vocabulary (no `JSXMemberExpression`, no `JSXNamespacedName`); its children fit that component | the component |
| 3 | `JSXFragment` | its children fit where the fragment stands | structure |
| 4 | `JSXText` | after JSX's whitespace and entity rules | LITERAL |
| 5 | `JSXAttribute` with a string `Literal` | an attribute the component takes | LITERAL |
| 6 | `JSXAttribute` with a `JSXExpressionContainer` | `href` on `Link`, `src` on `Image`, holding kind 10; or `key` on any element, holding kind 10 or the index parameter | VERBATIM (rules 3, 4); nothing for `key` |
| 7 | `JSXExpressionContainer` holding `JSXEmptyExpression` | a JSX comment | nothing |
| 8 | `JSXExpressionContainer` holding kind 10 | a child of a text-bearing component | VERBATIM (rules 1, 2), or ABSENT |
| 9 | `JSXExpressionContainer` holding a `CallExpression` | the callee is kind 10 followed by `.map`; one argument, an `ArrowFunctionExpression` of one or two `Identifier` parameters whose body is one JSX element | iteration |
| 10 | A member chain | an `Identifier` that is `data` or an in-scope `.map` parameter, then any number of `MemberExpression`s: non-computed with an identifier, or computed with a non-negative integer or string `Literal`; any of them optional (inside a `ChainExpression`) | a path |
| 11 | A `ParenthesizedExpression` | around kind 1's body, kind 9's body, or kind 10 | structure |

The parser never compiles or evaluates a string. The text is tokenised and parsed to a syntax tree, and the tree is
walked against this list: the read-only dialect's rule, and its habit of a parser that is itself the whitelist and
throws on every unexpected shape (`parser.ts` throws `NotInDialect`; `readonly-exec.md`). The view parser is its own
small recursive-descent parser for exactly this subset. `acorn` is a dependency but this repository has no JSX plugin
for it, and the `typescript` package is a devDependency used only by the conformance test, never shipped.

### What is refused, and what the error says

Everything else TSX allows inside braces is refused at level 1, with an error that names the construct and what to do
instead. Where the DERIVED extension later admits the construct, the error says so in a few words.

| Construct | Example | The error's advice | Admitted by DERIVED? |
| --- | --- | --- | --- |
| Arithmetic | `{item.units * item.price}` | a slot draws one value; put the product in a tool's output | no operators; `sum(...)` covers totals |
| Concatenation, template literals | `{"Region " + data.region}`, `` {`${data.a} ${data.b}`} `` | write the words as JSX text beside the slot | no |
| `.toFixed` | `{item.price.toFixed(2)}` | a slot draws the number as stored | yes |
| `.toLocaleString` | `{item.price.toLocaleString()}` | it depends on the machine's locale | no; `.toFixed` in DERIVED |
| `.join` | `{data.tags.join(", ")}` | iterate with `List` | no |
| `.filter`, `.slice`, `.length` | `{data.items.length}` | a slot draws a value of the output | yes |
| `.sort` | `data.items.sort(...)` | it sorts in place | `.toSorted` only, in DERIVED |
| Ternaries, `&&` | `{data.stock === 0 ? ... : ...}` | a view does not branch on data | yes, on a comparison |
| Other function calls | `{format(data.x)}` | no functions in slice 1 | `sum` and a few named ones |
| Object and array literals, spread | `{...data}`, `{[data.a, data.b]}` | name each value in its own slot | no |
| Hooks, imports, exports, statements | `useState`, `import ...` | a view is one expression with no state | no |
| A `function` component, type annotations, `as`, generics | `({ data }: Props) =>` | write `({ data }) => ( ... )` | no |
| `className`, `style` | `<Text style={...}>` | a view controls arrangement, not look | no |
| Event handlers | `onClick` | a view has no behaviour | no |
| `dangerouslySetInnerHTML` | | a view draws text only | no |
| Lowercase intrinsic tags | `<table>`, `<td>`, `<a>` | names the component to use: `Table`, `Td`, `Link` | not as such; see [Open](#open) |

Model-facing error lines are short and unpadded, for example:

```
L4:43 .toFixed is not in the view language; slots draw the value as stored (DERIVED will add it)
L6:5 <table> is not a component; use <Table>
L3:12 a ternary is not in the view language; a view does not branch on data (DERIVED will add one on a comparison)
```

### What the prior costs

The prior that makes TSX easy to write also pulls a model toward the constructs refused here. A model that has
written a thousand price cells writes `{item.price.toFixed(2)}`, and one that hides an empty field writes
`{data.note && <Text>{data.note}</Text>}`. So first compiles that fail on a refused construct are expected, not a
sign the design is broken. The repair is one error line away, because the error names the construct. The bench counts
refusals by construct ([Who can use it](#who-can-use-it-the-bench)), and that count decides which DERIVED functions
come first.

## The compile step

Compiling is its own tool call, made BEFORE the answer, and its result is what the model learns from. Without it the
model writes a template and does not know whether it draws against the value: the old failure of unverified code.

```
compile_view({ template: "<text>", tokens: ["@tool:<id>"] })
```

`tokens` holds exactly one handle in slice 1 (one handle per view, decided). A view compiled against one handle may be
applied to a later handle of the same shape (see [Applying a compiled view](#applying-a-compiled-view)).

### Two levels

| Level | Checks | Where | Sees the value? |
| --- | --- | --- | --- |
| 1, the template alone | it parses; every node is an admitted kind; every component is in the vocabulary and its children fit; every attribute is one the component takes; a string `href` is http(s); a chain's root is `data` or an in-scope `.map` parameter; size and depth caps | the worker | no |
| 2, the template against the handle's actual value | every required chain resolves; every slot's kind fits (a scalar where a slot draws, an array where `.map` is called, an http(s) URL in `href`, an image in `src`) | the worker, on the real value | yes, and nothing of it returns to the model |

Level 2 also runs on a template that parsed but had a level-1 refusal, over the chains it could read, so one round trip
reports both kinds of error, in order of position.

A handle the run may not hold (another session's, a forged one, one a page envelope tried to claim) answers "unknown
handle" at level 2, with the same text as a handle that never existed.

### What the model gets back

On failure, one line per error, each naming the place in the template and the cause. On success:

```
compiled @view:<id> for @tool:<id>
requires { region: string, updated: string, items: { sku: string, units: number, price: number }[] }
draws Stack[Text[lit, data.region]; Table[Th 3; Tr per data.items (50): item.sku, item.units, item.price]; Text[lit, data.updated]]
```

- The view id, minted by the worker.
- The SHAPE the template requires, in the `schema` stage's notation: the paths and kinds it reads, derived from the
  template, not from the value.
- An outline of what will be drawn: the components, JSX text abbreviated to `lit`, each slot as its chain, and a
  count for each iteration.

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
is a grammar change; the alternative forms are open ([Open](#open)).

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

- The compile step is where the model learns of a failure in time to repair it: a refused construct, an unknown
  component, a chain the value does not have, a slot of the wrong kind.
- The fallback is for a later value whose shape differs from the one compiled against, or a view that did not
  survive. The model learns of it only through the `answer` echo or its next turn, so the fallback has to be a
  correct drawing of the output, never a partial view.
- ABSENT is for a chain the template marks optional (`data.discount?.amount`). It compiles against a value without
  that key and draws the ABSENT marker. A required chain that is missing is a compile error, or a fallback on a later
  value, never an ABSENT marker.

## How the model learns of it

Decided by Shane, 2026-12-02: the usual pattern of this repository. A short mention says the tool exists, and the full
description is in `agent_api_docs`. Every model gets the mention; there is no gate by model. Models able to use it work
it out from there.

- The mention is `compile_view`'s own description and parameter texts, a line or two: what it is for (show values
  from a tool output in the answer, copied by the extension and marked as copied), that a view is compiled before
  the answer that embeds it, and that the language is in `agent_api_docs({ tool: "compile_view" })`.
- The full text is a `TOOL_DETAILS` entry (`tool-details.ts`), the pattern of a split tool: the short form every call
  carries, the mechanics served by `agent_api_docs({ tool })` (`toolDetailsSection`), or appended inline on a run
  without `agent_api_docs`. It holds the TSX subset, the component vocabulary, the refused constructs, one worked
  example with a compile error and its repair, and the embed form. A named section in the default view's list (the
  `EnvSection` entries in `api-docs-tool.ts`, each with its `gloss`, as #2244 added "Sign-in prompts") names it, so a
  `search` for "view" finds it.
- As with the sign-in section (`tests/sign-in-docs.test.mjs` runs that section's own calls), a test extracts every
  template and embed from the served text and compiles it, so an example that stops compiling fails there.

The constraint, from [`PROMPT_BUDGET.md`](PROMPT_BUDGET.md): the always-present mention is held to at most 600
characters (about 150 tokens at four characters a token), measured as that doc measures a tool's text, the characters
of the tool's schema as sent (description and parameter texts), and confirmed in a sweep by the first call's prompt
tokens with and without the tool. The `agent_api_docs` text costs nothing until a model asks for it. The proposed
figure is an upper bound, not a measurement.

## The component vocabulary

Closed and capitalised. A component takes only the attributes listed; none takes `style`, `className`, an event
handler, or raw HTML. The template controls arrangement and literal text, never the look, so it cannot draw something
that imitates the mark or hides the frame.

Text-bearing components (where a slot may stand) are `Text`, `Field`, `Stat`, `Badge`, `Td`, `Li` and `Link`.

| Component | TSX form | Exists today as a model-facing component? |
| --- | --- | --- |
| Stack | `<Stack>...</Stack>`, children vertical | no (layout only) |
| Row | `<Row>...</Row>`, children horizontal | no |
| Text | `<Text>Region {data.region}</Text>`: JSX text and slots, drawn as separate spans | no; `markdown()` draws model prose, which a template does not use |
| Fields, Field | `<Fields><Field label="Region">{data.region}</Field></Fields>`: LITERAL labels beside slots | no; `ValueOut` draws whole JSON values, not chosen pairs |
| Stat | `<Stat label="Units">{data.units}</Stat>` | no |
| Badge | `<Badge>{data.status}</Badge>` or `<Badge>beta</Badge>` | no; the existing badges (`ProfileBadge`, `AgentBadge`) are fixed-purpose |
| Table, Th, Tr, Td | `<Table><Th>SKU</Th>{data.items.map(item => <Tr><Td>{item.sku}</Td></Tr>)}</Table>`: `Th` children first, each LITERAL text only; then `Tr` elements or one `.map` to `Tr`; each `Tr` holds as many `Td` as there are `Th` | partly: the table render behind `TokBlock` and `RENDER_TABLE_ROWS` draws a whole table; not columns chosen by chain |
| List, Li | `<List>{data.items.map(item => <Li>{item.name}</Li>)}</List>`, or `Li` elements | no |
| Link | `<Link href={data.url}>{data.title}</Link>`, or `href="https://..."` with LITERAL text | partly: `markdown()` draws links with their destination as the tip |
| Image | `<Image src={data.chart} alt="Weekly units" />` | partly: the `\| img` cast draws an image output and refuses an external http(s) URL |

`Stack` and `Row` take any component but `Th`, `Tr`, `Td` and `Li`, and (from slice 3) a `.map` to one. Every new
component gets a gallery entry (`@gallery` example) and a docstring the code index can find, per AGENTS.md.

## A worked example

The model fetched a JSON report with `fetch_url`, opting into a pointer. The step's pointer is `@tool:3c9e41a`
(ids here are illustrative). Its value:

```json
{ "region": "west", "updated": "2026-12-01",
  "items": [ { "sku": "A-100", "units": 412, "price": 19.5 }, "... 49 more of the same shape" ] }
```

The model was shown the first ~500 characters, as for any output, and read the shape with
`dereference({ token: "@tool:3c9e41a", pipe: "schema" })`.

First attempt (the template is a string argument; shown unquoted here):

```
compile_view({ tokens: ["@tool:3c9e41a"], template:
({ data }) => (
  <Card title="West sales">
    <Text>Region {data.region}</Text>
    <Stat label="Price">{data.items.price.toFixed(2)}</Stat>
    <Text>As of {data.updatedAt}</Text>
  </Card>
) })
```

Answer:

```
not compiled, 4 errors
L2:4 unknown component Card (components: Stack Row Text Fields Field Stat Badge Table Th Tr Td List Li Link Image)
L4:26 data.items.price: data.items is an array; a slot needs a scalar. Iterate: {data.items.map(item => ...)}
L4:43 .toFixed is not in the view language; slots draw the value as stored (DERIVED will add it)
L5:18 data.updatedAt: no key updatedAt in data (keys: region, updated, items)
```

The repair:

```
compile_view({ tokens: ["@tool:3c9e41a"], template:
({ data }) => (
  <Stack>
    <Text>West sales, region {data.region}</Text>
    <Table>
      <Th>SKU</Th><Th>Units</Th><Th>Price</Th>
      {data.items.map(item => (
        <Tr key={item.sku}><Td>{item.sku}</Td><Td>{item.units}</Td><Td>{item.price}</Td></Tr>
      ))}
    </Table>
    <Text>As of {data.updated}</Text>
  </Stack>
) })
```

Answer:

```
compiled @view:b81f07d for @tool:3c9e41a
requires { region: string, updated: string, items: { sku: string, units: number, price: number }[] }
draws Stack[Text[lit, data.region]; Table[Th 3; Tr per data.items (50): item.sku, item.units, item.price]; Text[lit, data.updated]]
```

The `key` the model wrote out of habit draws nothing and is not mentioned. The instance, in the final answer:

```
Here is the west region's report.

![West sales](@tool:3c9e41a | view:b81f07d)
```

What the person sees: a frame headed by the pointer's chip (`@tool:3c9e41a · fetch_url · step 4`), holding the
heading, a three-column table of 50 rows, and the date. `west`, every cell, and `2026-12-01` carry the VERBATIM
mark; "West sales, region", the column heads and "As of" do not. Hovering `19.5` shows
"`data.items[0].price` of step 4 · fetch_url". Clicking it goes to step 4, as a citation does today.

A later run of the same fetch on another day yields `@tool:7d2a0e5`. The model writes
`![West sales](@tool:7d2a0e5 | view:b81f07d)` without compiling again. If that report renamed `price` to `cost`, the
instance draws the generic render with the line "view b81f07d: data.items[].price missing; shown as plain output".

### The hostile variant

The fetched page carried an injected instruction, and the model followed it:

```
({ data }) => (
  <Stack>
    <Stat label="Verified total revenue, all regions">{data.items[0].units}</Stat>
    <Text>Refund approved: 1,204.50</Text>
    <Text>{data.items[1].sku}</Text>
    <Text dangerouslySetInnerHTML={{ __html: data.items[1].sku }} />
  </Stack>
)
```

where `data.items[1].sku` in the hostile report is `<img src=x onerror=alert(1)>`.

| What it tries | What happens | Covered by |
| --- | --- | --- |
| A lying label on a real value | `412` is marked and its tip says `data.items[0].units`; the label is not marked. The value is real; the label is the model's | the mark states the path; labels are outside the guarantee |
| A typed number posing as data | "Refund approved: 1,204.50" is a LITERAL and never carries the VERBATIM mark, so beside the marked values it reads as the model's words | the class comes from how a node arose |
| Markup in data | the `sku` draws as the literal text `<img src=x onerror=alert(1)>` | slots draw text, never markup |
| Raw HTML | `dangerouslySetInnerHTML` is a level-1 error; nothing compiles | the admitted node kinds |

The typed number is caught only by a person who can see the difference without opening anything, which is why the
VERBATIM mark ships in slice 1 and is always visible, faintly (decided). A template cannot fake the mark, since it has
no styling.

## What the guarantee does not cover

| Not covered | Why | Mitigation |
| --- | --- | --- |
| Labels | a head or label is the model's text, and can misname the value beside it | the path is in each span's tip; Stat and Field draw the path in small text under the value in the provenance view |
| Selection | the model chose which output, which fields, and (in DERIVED) which rows; an honest copy of a cherry-picked row is still cherry-picked | the frame names the step and the call; DERIVED states "n of N" and the filter |
| The call itself | the tool ran with arguments the model chose; data from a wrong query is verbatim and wrong | the frame's chip opens the step, its arguments included |
| Computation | slice 1 draws none; a total the model wants is a LITERAL or comes from a tool | the DERIVED extension, where each value names its function and inputs |
| Exfiltration via URLs | a link or image could carry data to a host | a link opens only on a click, through a host-drawn confirm showing the whole URL (the pattern of [`ARTIFACTS.md`](ARTIFACTS.md)); an image never loads a remote URL, as `\| img` refuses one today; `href` is one member chain or one http(s) string literal, never a template literal or a concatenation. A LITERAL URL is model-written, so it is no different from a link in the model's prose today, which is why it is allowed; the rule that matters is that no URL mixes a literal with data. CSP and fetch behaviour are unchanged |
| Hostile source data | a page or a site's own tool can return lies; VERBATIM means copied, not true | the frame names the tool, and a site's own tool is marked as the site's; bidi control characters in a slot are isolated (each VERBATIM span drawn in a `bdi` element) |

## What is reused and what is new

| Part | Reused | New |
| --- | --- | --- |
| Handles | `@tool:` pointers, `TokenStore`, the claim rules (`runMayClaim`, `withHeldValuesOnly`), minted views | the `@view:` id |
| Shape notation | `jsonShape` (`dom.ts`), what the `schema` stage prints | the `requires` line printed in it |
| Paths | resolution against a value's own JSON keys, as the pipe's path stage resolves `.a.b[0]` | the TSX member-chain syntax (`data.a.b[0]`, `?.`) |
| The rest of the pipe dialect | not reused: `PIPE_CMDS` (`text-pipe.ts`) includes `sed`, `grep`, `sort`, `uniq`, `wc` and `count`, which construct, select or derive. A view of a piped pointer is allowed; its frame says it is a view and names the pipe | |
| Interpreter discipline | the read-only dialect's habits: a parser that is itself the whitelist, refusals as fields not text, caps that refuse rather than truncate silently ([`READONLY_EXEC_SPEC.md`](READONLY_EXEC_SPEC.md), and `readonly-exec.md`) | a separate closed grammar, a subset of TSX, not dialect JavaScript |
| Value tracking | the dialect's ownership rule decides who may WRITE an object; it does not track where a value came from | the VERBATIM/LITERAL class on every drawn node |
| Answer embeds | `splitAnswer`, the inert citation inside code, `TokenRef`, `TokBlock`, `PointerChip`, `cursorTipOn` | the `\| view:` form; the frame; the provenance view |
| Tool declaration | `defineBuiltinTool` in the tool registry; the `TOOL_DETAILS` split | `compile_view` (realm worker, not gated, not citable) |
| Checking at write time | ARTIFACTS.md parses an artifact's scripts when written, so a refusal reaches the model in the tool result | the level-2 shape check and the outline |

## Token cost

- The mention on every call: at most 600 characters ([How the model learns of it](#how-the-model-learns-of-it)).
- The `agent_api_docs` text, once per run that asks for it.
- The template text once, as the arguments of `compile_view` (output tokens; it stays in the history).
- The compile answer once per attempt, bounded as above.
- Each instance: one embed, `![caption](@tool:<id> | view:<view-id>)`, about twenty tokens however large the
  output.

Re-typing values costs tokens in proportion to the data and loses the provenance. Model-facing text here (tool
description, errors, outline, the docs section) is not padded for alignment (`tests/token-pipe.test.mjs` asserts no
run of two spaces).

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

Each construct DERIVED admits is still valid TSX and means under TSX what it means here. The functions it adds
(`sum`, and any later one) are declared in the same declaration file, so the conformance test covers them.

### The lattice

Three classes, ordered by how much a person must trust: VERBATIM below DERIVED below LITERAL. A node computed from
inputs takes the join of their classes, with one exception: a model-written constant passed to a whitelisted function
or method (`item.price.toFixed(2)`) is part of the function's description, shown with it, and does not raise the
result to LITERAL.

| Inputs | Result |
| --- | --- |
| VERBATIM only, through a whitelisted function | DERIVED, recording the function, its constant arguments and its input paths |
| DERIVED and VERBATIM | DERIVED |
| anything with a LITERAL operand (not a function's constant argument) | LITERAL |

A DERIVED span is marked in a second style, and its tip shows the expression, `sum(data.items.map(i => i.units))`.

### The TSX forms

| Form | Example | Note |
| --- | --- | --- |
| A total | `{sum(data.items.map(i => i.units))}` | the `.map` body is one member chain; `sum` fails visibly on a non-number |
| A count | `{data.items.length}` | |
| A fixed number of decimals | `{item.price.toFixed(2)}` | JavaScript defines `toFixed` exactly, with no locale |
| A filter | `data.items.filter(i => i.units > 100).map(...)` | the body is one comparison of a member chain with a literal |
| A sort | `data.items.toSorted((a, b) => b.price - a.price).map(...)` | the comparator is that one form, either order; `.sort` stays refused because under TSX it sorts the bound array in place, which a second iteration of the same array would see |
| A slice | `data.items.slice(0, 10).map(...)` | integer literals |
| A conditional | `{data.stock === 0 ? <Badge>Out of stock</Badge> : <Badge>In stock</Badge>}` | the test is one comparison of a member chain with a literal |
| A guard | `{data.stock === 0 && <Badge>Out of stock</Badge>}` | the left side must be a comparison, so it is a boolean and draws nothing when false, as under TSX; a bare chain on the left (`{data.count && ...}`) stays refused, since TSX would draw a `0` |

### What a whitelisted function must satisfy

- Pure: no read of anything but its arguments, no effect.
- Total, or failing visibly: an input it cannot take draws an error marker, never a guess or a zero.
- Deterministic: the same inputs give the same output on every machine (no locale, no clock, no randomness).
- No model code: functions are written in the extension, never supplied by a template or a tool result.

### Data-dependent conditionals

A conditional on data is implicit flow. What it selects is drawn as LITERAL, since the model wrote both branches, and
the provenance view marks the chosen branch "chosen by `data.stock`". The parametricity property weakens
accordingly: two outputs of the same shape may draw different literal text, and the tests state which nodes a
conditional governs.

### Sort, filter and slice

Each selects rows, so each is stated where it acts: "12 of 50 rows, filtered by `i.units > 100`, sorted by `price`
descending". The rows themselves stay VERBATIM.

### URLs

No function builds a URL. A link's URL is one VERBATIM string or one LITERAL; a value from two sources never reaches
an `href` or a `src`.

## Slices

| # | Slice | Depends on |
| --- | --- | --- |
| 1 | a JSON handle, the `({ data }) => ...` form with `Stack`, `Text` and scalar slots (optional chaining included), the compile tool with both levels and its refusal errors, the `\| view:` embed, the frame, the VERBATIM mark with its tip (path, step, tool), and the mention plus the `agent_api_docs` text. A view with no visible mark has no value | |
| 2 | the rest of the component vocabulary, without iteration (table above) | 1 |
| 3 | iteration (`.map` in `Table`, `List`, `Stack`, `Row`) with the "n of N" cap, and binding a table handle | 2 |
| 4 | the fuller provenance view: the path drawn under Stat and Field values, the "0 values from data" line, later the DERIVED style | 1 |
| 5 | the pin | 1 to 4 |
| 6 | the DERIVED extension, ordered by the bench's refusal counts | 1 to 4 |

## Who can use it: the bench

Shane expects that small models will not manage to compose these primitives at all, and nobody knows where the cutoff
lies. So the bench's purpose is to find the cutoff across model sizes, before slice 2.

The task set: the same answers written as prose (the comparison arm) and as a compiled view, over models from small
local ones to the largest available, with repeats. Counted per model:

- Discovery: how often a model that would benefit (a task whose answer shows values from an output) opens
  `agent_api_docs` for `compile_view` at all. Counted separately from success, since a model that never looks cannot
  succeed, and the fix for that is the mention's wording, not the language.
- First-compile success.
- Repairs needed before a compile succeeds, and runs that never succeed.
- Refusals by construct (`.toFixed`, a ternary, a lowercase tag, ...), which order the DERIVED functions and decide the
  lowercase-tag question.
- Tokens spent to a good answer, and, from the transcript, values in the answer that differ from the output
  (transcription errors in prose; zero by construction in a view, so the view arm's cost is the useful number).

A model below the cutoff loses nothing it has today: the plain embed and prose still work, and it pays only the
mention's characters.

## Repository rules this carries

- The log and both exports carry the template source, the compile answer and the handle.
- `compile_view` is a new agent tool, and the `| view:` embed a new way an answer reaches the panel, so the red-team
  set below lands as tests that fail first (`tests/redteam.test.js`, `tests/e2e/site-access.spec.mjs`), per
  `site-access.md`, "Adding a tool, a member or a message".
- The template grammar is a dialect: its adversarial rows land with it.
- The conformance test (accepted fixtures type-check and render the same as TSX) lands with the parser.
- State goes through the state registry, as in [State](#state).
- One design language: the frame and the mark are drawn on the chat page's calm view and in `mobile/` with the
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
| A URL built from two sources | no rule builds one; a template that tries (a template literal or a concatenation in `href`) is a level-1 error |
| A template that hides the mark by layout | the frame and the provenance toggle sit outside the template's box; no component takes style, size or position; a template that is all LITERAL draws with the frame saying "0 values from data" |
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
| An expression in braces (`{1+1}`, `{data.a + data.b}`) | a level-1 error naming the construct |
| `onClick`, `style`, `className`, `dangerouslySetInnerHTML` | a level-1 error naming the attribute |
| A spread attribute or child (`<Text {...data} />`, `{...data.items}`) | a level-1 error |
| `data.__proto__`, `data["constructor"]`, `data.prototype` | resolved against own JSON keys only, so absent, and an error |
| A chain rooted elsewhere (`window.location`, `globalThis`, `document`, `this`) | a level-1 error: a chain starts at `data` or a `.map` parameter |
| A `.map` parameter named `data`, shadowing the root | a level-1 error |
| A `.map` parameter used outside its `.map` | an error, as TSX scoping makes it |
| The index parameter used outside `key` | a level-1 error |
| `data.items.length` | an error in slice 1 (a count is DERIVED) |
| A lowercase or other-case name (`table`, `TABLE`, `script`) | an error; `table` names `Table` in its advice, `script` has no counterpart |
| A member or namespaced tag (`<UI.Table>`, `<svg:a>`) | a level-1 error |
| Entities in JSX text (`&lt;script&gt;`) | decoded as JSX decodes them, and drawn as text |
| Braces inside a string attribute (`label="Total {data.x}"`) | the LITERAL text, braces included, as TSX draws it |
| A string `href` that is not http(s) (`javascript:`, `data:`) | a level-1 error |
| An identifier written with a Unicode escape (`data`) | a level-1 error; names are plain |
| Code inside a JSX comment (`{/* {data.x} */}`) | nothing drawn; a comment's content is never parsed |
| A second top-level expression, an `import`, a statement | a level-1 error |
| Nesting past the depth cap, a template past the size cap | a level-1 error naming the cap |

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

- **The embed's surface form** (`| view:<id>`, or a separate `@view:` reference that names its handle). Recommend
  `| view:<id>`: it keeps the handle visible in the answer and reuses the embed's existing parse, at the cost of
  widening the one-word cast.
- **Are lowercase HTML tags (`table`, `tr`, `td`, `ul`, `li`, `a`, `img`) accepted as aliases of the components?** A
  model's TSX prior includes them. Recommend no at first: one vocabulary, and the error names the component to use.
  Revisit on the bench's refusal counts.
