# agent_api_docs "Secrets" section, for bench's three-arm sweep (main at 54a0b071)

Model-facing text. No run of two spaces (checked), no padding. Costs in characters and tokens at four characters each, as PROMPT_BUDGET.md states them (no tokenizer is vendored).

## 1. The section (`search` arm)

An env section in `apiDocsTool` (src/tools/api-docs-tool.ts), beside "Sign-in prompts": `{ name: "Secrets", body, gloss }`. The default view NAMES it by its gloss line, as it does the other env sections; `search` and the name return the body.

gloss (65 chars, ~16 tokens, paid by every default view):

    what a redaction mark or an RDCT fake means, and writing one back

body (2277 chars, ~569 tokens, paid only by a call that returns it), between the fences:

```
## Secrets
The person registers secrets in Settings (`settings/extension/advanced/secrets`). A registered value never reaches you. What stands in its place:
- `[REDACTED:NAME]`: the value registered as NAME. A tool result that had one ends with a count line such as `[2 secrets redacted (A, B)]`. A message from the person can carry it too.
- `[REDACTED]` with no name: the same, in a request or an error a page started.
- `[a GitHub token]`: a GitHub token, registered or not.
- `RDCT` and letters and digits: a fake of the same length, in what code reads (files under /files through Python's mount or `ml.fs`, `ml.table`, `ml.dereference`, stored tables, the strings `ml.*` members answer). One value has one fake for the whole session. A run of `*` is part of a hidden value too.
- `EACCES: '<path>' is hidden`: `.env`, `.env.*` and files a hide rule names are listed with `hidden: true` and cannot be read through /files. The person can release one with a show rule.
Do not guess a value, rebuild it, or ask the person to paste it: a pasted value is cut the same way.
Writing one back. A `[REDACTED:NAME]` or a fake is restored only when written to a file under /files that already holds that value, by a Python cell (at the file's close) or by renaming a file onto it. The k-th mark or fake of a name gets that name's k-th value in the file as it was, so keep same-name values in their order. Written anywhere else, it stays text. `ml.fs` cannot write yet. A program run through `ml.sh` is never restored: to change a file it reads that showed a mark or fake, edit it in place (`sed`, a patch, the program's own config command), never rewrite it whole from what you read, which puts the mark over the value.
`gh` through `ml.sh` gets the person's GitHub token from the process host where it holds one; that call always asks them.
If you see what looks like a credential that was not cut (a key, a token, a password), do not repeat it in your answer, in tool arguments or in a file beyond what the task needs. Tell the person you saw it and where (the file, the page, the key name), without quoting it; that if this was not intended, they should consider rotating it; and that registering it in [Secrets](window-ml:settings/extension/advanced/secrets) cuts it from then on.
```

## 2. The count-line pointer (`pointer` arm = the section plus this)

Appended inside the bracket of the count line `redactedNote` writes (src/sw/sw-scrub.ts:233), only on a tool result through the loop's hook (sw-run-host.ts:1390) and only when the run's toolset has `agent_api_docs`. Not on the person's turn note (`forTurn().note()`). Today:

    [1 secret redacted (PLUG_PASSWORD)]

Pointer arm:

    [1 secret redacted (PLUG_PASSWORD); what this means: agent_api_docs({search: "Secrets"})]

Cost: +54 chars, ~14 tokens, once per tool result that had a cut; 0 on every other result and on every run without the docs tool.

## What changed from the 2026-11-29 draft, under the coordinator's conditions

- Fake and write-back written as built: `RDCT` fakes in what code reads (#2205, #2219 ruling 133 BUILT); restore of `[REDACTED:NAME]` and fakes into a /files file that already holds the value, by Python's close and by a rename onto it, by order (SECRET_HANDLES.md "The splice"); `ml.fs` writes are EROFS (ml-fs.ts:9); a program's write is never restored (Shane, 2026-11-29). The GAP brackets are gone.
- No evasion-shaped limits: the "Not cut" list (unregistered key shapes, under 8 characters, cut up or encoded, images, password fields, the model's own arguments) is removed. Nothing in the text says what the scrub misses. The D10 branch (a slot past the last occurrence) is not stated either.
- The conduct sentence Shane confirmed is the last paragraph: do not repeat an uncut credential, tell the person where it was without quoting it, suggest rotating if unintended, point at Secrets.
- The section is named in the default view (the gloss above), not search-only as drafted.
- The `show`-rule line drops "(not to ml.sh programs yet)": the host applies `show` since window-ml-host 0.11.0 (#2155).

## Each claim and its source on main

| Claim | Source |
| --- | --- |
| `[REDACTED:NAME]`, its forms, the count line | SECRET_HANDLES.md table row 1, "The scrub as built"; `redactedNote`, `valueForms` |
| A message from the person carries it | row 3 (ruling 39), `forTurn` |
| Bare `[REDACTED]` for a page's request or error | row 2 |
| `[a GitHub token]` | row 7, `secret-scrub.ts` |
| `RDCT` fake, same length, one per value per session, in /files, `ml.table`, `ml.dereference`, stored tables, read-only members | row 5 (#2205), "What the worker serves to code is faked (ruling 133)", BUILT (#2219); `FAKE_PREFIX`, `FAKE_MIN = 8` (secret-fake.ts) |
| `*` for the rest of a match | row 5; ruling 133's "any other match becomes `*`" |
| `EACCES: '<path>' is hidden`, listed with `hidden: true` | `hiddenRefusal` (ranged-reader.ts:437), file table's dotenv and `hide` rows (#2088) |
| Restore: only into a /files file holding the value, Python close or rename, k-th by k-th, elsewhere literal | "A redacted value written back to its own file is restored" and "The splice" (rulings 100, 101; D1, D6) |
| `ml.fs` cannot write | ml-fs.ts:9, :58 (EROFS until slice 3) |
| A program's write is never restored; edit in place | "What is built, and what is not" (Shane, 2026-11-29) |
| `gh` gets the token where the host holds one; always asks | PROGRAM_MANIFEST.md "The credentialed profile" (`judgeCall`, `credential.held`) |
| Settings address | `scrubPersonInput: { tab: "advanced", section: "secrets" }` (contract-config.ts:462), section title "Secrets" (:583) |

## For the bench

- `search: "Secrets"` returns every section whose text has the term, not only this one. That is the search arm as it would ship; say if the sweep wants it pinned by name instead.
- The pointer is the only text a run that never searches pays for (~14 tokens per cut result) plus the gloss line on a default view (~16 tokens).

## Accepted 2026-12-03 with two edits (applied above, the text bench measures)

1. `[REDACTED:NAME]` bullet: the spelling list removed (a list of covered encodings reads as a list of uncovered ones).
2. `RDCT` bullet: "A run of `*` is part of a hidden value too."
