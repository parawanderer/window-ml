# Spec (WIP): policies, or "decide this without asking me"

**Status: partly built** (2026-10-15, REPL lane 2): the evaluator, the store with global and run scopes, the `fetch` and `sh` consumers' judging, the policy page, and `propose_policy`; since then the `act` consumer (#1360), a navigate under an approved policy (#1358), several-rule proposals (#1423), the `setting` consumer and its proposals (#1952, #2001) and a session's effective policies as rows (#1975); how, and what is not built, in [`docs/dev/policies.md`](../dev/policies.md). The general mechanism behind every "run this without asking" in the extension. Moved
out of [`SHELL.md`](SHELL.md) on 2026-10-15, where it was first written (2026-10-13) for `ml.sh`, its first consumer;
`SHELL.md` keeps what a shell call gives a policy. The idea is older (2026-10-04): an agent that proposes its own
permissions as a structure a person can read and approve, every grant listed and revocable.

## Why one mechanism

Every gated call today ends in one of two places: the person answers a card, or something remembered answers for them.
The remembered half has been built four times, each with its own storage, its own UI and its own lifetime:

| Today | Where | What it remembers |
| --- | --- | --- |
| Approved URLs from an `exec` card ("Approve + remember these URLs") | `src/sw/grant-extract.ts`, `grants.fetch` in `src/sw/sw-consent.ts` | the literal `ml.fetch` URLs a person saw, for the tab |
| One-time call grants, credentialed fetches | `grants.call`, `grants.credentialedFetch` in `src/sw/sw-consent.ts` | one approved call or URL, consumed on use |
| Host permissions granted from a card | `grantHostPattern` in `src/sidebar/ui-kit.tsx` | a Chrome host pattern a fetch or a navigate needed |
| Pages where a run's approvals are skipped, and the Sheets grant | `pageApprovalDomains` in `src/contract/contract-config.ts`, `SheetsGrant` in `src/sidebar/settings/settings.tsx` | a domain list; a spreadsheet source  (ruled 2026-10-24: the builtin `act` policy, below) |
| A secret's scope (not built) | [`SECRET_HANDLES.md`](SECRET_HANDLES.md) | which origins, methods and paths a credential may be used against: a policy attached to the secret when it is stored |

Four hand-rolled copies of one thing is the sign that the general thing is missing. A policy is that thing, and each of
these becomes either a policy or a built-in default one. **The first consumer should be one that already exists**
(decided 2026-10-15): the approved-URL grants from an `exec` card, or installing a Python package on demand
([`PYTHON_DIALECT.md`](PYTHON_DIALECT.md)), whose facts are a name, a version, a source and a hash. Shipping the store,
the realm and the one-page listing against a real gate means `ml.sh` ([`SHELL.md`](SHELL.md), the consumer this was
designed against) arrives to a working mechanism. Later consumers: a secret's scope, and agents acting on other agents'
sessions (read, message, steer: a directional grant, which agent-to-agent coordination waits on).

The three layers every consumer is built from (describe, decide, enforce), and why a policy is only ever the middle
one: [`EFFECTS.md`](EFFECTS.md), "Three layers, said out loud".

**What runs without asking is decided by a policy, never by a classifier** (Shane, 2026-10-23). A classifier guessing a
call's intent is probabilistic: the same call can pass today and be refused tomorrow, and nobody can read why. Whether a
call runs unasked is a deterministic answer over its resolved facts, which the person can read, test and change. A
classifier may still DETECT afterwards (flag an edit or a run for review); it never decides what runs. A decision that
cannot be made from a call's facts belongs in a script the person owns ("A condition about the outside world is a
pinned script" below), not in a model's guess. What keeps a secret from leaving is a separate means
([`SECRET_HANDLES.md`](SECRET_HANDLES.md)), not this one.

## A policy is a function over the call

**A policy is a function over one call, evaluated by the read-only dialect** (Shane, 2026-10-13). The person can say
"anything matching this runs without asking", globally or for one run, and say it as code over the call's resolved
facts, not as a pattern over text.

```js
// Global, set by the person: read-only git anywhere in my roots, except the flags that write or run code,
// and never in a repository whose own config runs a program (the fact the built-in default requires too).
(c) => c.argv[0] === "git" && ["status", "diff", "log", "show", "blame"].includes(c.argv[1])
    && !c.argv.some((a) => /^--(output|ext-diff|exec|upload-pack)/.test(a))
    && c.paths.every((p) => p.inRoot) && c.repoConfigRunsCode === false

// For one run, granted from an approval card ("allow calls like this for this run"):
(c) => c.argv[0] === "npm" && ["test", "run lint"].includes(c.argv.slice(1).join(" "))
```

**What it is given is the consumer's to define**, and is always FACTS the host resolved, never text to re-parse: for a
shell call the final argv, the program after the `PATH` lookup, each path argument after `realpath` with `inRoot` and
`secret`, and what the program's manifest says the call does ([`SHELL.md`](SHELL.md), "Policies: what a shell call
gives one"). A consumer whose call cannot be given as resolved facts cannot have policies: a policy over a string the
host did not resolve is the commercial tools' pattern over a command line again, with the gap between the text and what
runs left open.

**Why the read-only dialect.** A policy runs on every call, in the approval path, so it must be pure, must halt, and
must be unable to do anything but answer. The dialect is exactly that: it is the whitelist, it never compiles a string,
it has a step budget, and it already has the halting and adversarial tests. A policy that throws, runs out of budget or
reaches outside the dialect is **no opinion**, so the call asks: a broken policy fails closed.

**RULED 2026-11-23 (Shane, ruling 109): a policy is written in a smaller language than the dialect, checked when it is
saved.** Shane's target is the kernel's verified programs: checked before they are stored, total by structure, a pure
function of the call's facts, fail closed (ruling 108 is the last). The whole dialect is more than a predicate over a
frozen record needs: it admitted recursion, helper functions and `try`/`catch`, and the last caught the host's stack
overflow. Not built; small-fixes builds it.

**Admitted.** `(c) => <expression>`, or a block of leading `const` bindings and `for…of` statements ending in one
`return <expression>`. An expression is built from literals (string, number, boolean, an array of strings, a regex
literal), `===`, `!==`, `&&`, `||`, `!`, same-type `<` and `>`, the ternary, strict reads on `c`, indexing and
`.length`, `.some` and `.every` with an inline arrow, `.includes`, `.startsWith`, `.endsWith`, `.slice`, `.join`, a
regex literal's `.test`, `c.effects.has` and `.uses`, `new Set(<array literal>)` read with `.has` and `.size` only,
and `new URL(<string>)` read through its string properties only. A `for (const x of xs)` body holds only `if
(<expression>) return <expression>;` and nested `for…of`: it is `.every` or `.some` spelled as a loop.

**Refused.** `let` and every assignment; helper functions and recursion; an arrow anywhere but `.some` and `.every`;
`try`/`catch` and `throw`; `while` and the classic `for`; `new RegExp`; `Map`; `JSON.parse`; `sort` and `reduce`;
`async`; locale-dependent methods; a `Set`'s mutators; a `URL`'s setters and `searchParams`.

**Why these.** The admitted list follows a census of every policy we ship or show (small-fixes, 331 sources in
`tests/fixtures/policy-corpus.json` plus the built-ins, docs and settings read on main): no shipped, documented or
realistic-test policy uses a refused form. Of 110 model-written answers, 23 reached outside the expression forms: a
`const` list or `Set` first (9), `for…of` (8), the ternary (5), `new URL` (1). Shane: a form our own authors reach for
belongs in the language, so those four are admitted, `for…of` without `let` so that no loop carries an accumulator and
the source still reads as a rule to the person approving it.

**The check at save.** Both authors pass it: a person's policy (the `POLICIES` message) and a model's
(`propose_policy`). A source outside the language is refused with a line naming the rewrite. A stored policy outside
the language is broken when it loads, so by ruling 108 a `deny` or `ask` among them asks. With no recursion and no
loop but over the facts, every policy halts by construction; the size caps and the step budget stay as guards, because
`const a = s + s; const b = a + a;` still doubles a string per line and a regex can still backtrack. One meter is
shared by all policies judged on a call.

**A JS subset, not a policy language of its own.** The policy languages before this one each brought their own syntax
(Cedar, Rego, CEL, IAM's JSON conditions); Starlark and eBPF are restricted subsets of a language people already know.
This is the second kind, with two things those lack: the subset already exists and is already the security boundary (the
read-only dialect, built for auto-approved surveys), and the author is often the MODEL, which writes JS far more fluently
than a bespoke language it rarely saw. The cost is that a policy inherits JS semantics, which a bespoke language would
have ruled out by design, and a policy is exactly where a quiet mistake becomes a grant:

- `==` and `!=` coerce (`"0" == 0`, `null == undefined`), and the dialect evaluates them as JS does. A policy compares
  with `===`/`!==`.
- An empty array, an empty object and any non-empty string are truthy: `c.paths.length && …` is the guard, not
  `c.paths && …`, and `[].every(…)` is `true`, so "every path is in a root" holds for a call with no paths at all.
- A regex is unanchored unless it says otherwise: `/git/.test(c.program.path)` matches `/tmp/notgit`. Anchor it, or compare
  the resolved program by equality. (A regex that could backtrack without end is already refused by the dialect.)

**The policy realm** (decided 2026-10-15). A policy is evaluated in a third realm of the dialect beside `page` and
`worker` (`ReadonlyRealm` in `src/readonly-exec/policy.ts`): no `ml`, no `document`, only `c`. Two rules differ from a
survey there. Three realms are built: `page`, `worker` and this one. Two more are PROPOSED, neither built: the artifact
realm ([`ARTIFACTS.md`](ARTIFACTS.md)) and the view realm, modelled on this one
([`PROVENANCE_TEMPLATES.md`](PROVENANCE_TEMPLATES.md), "The evaluator"):

- **`c` is a facade that REFUSES an absent field.** In a survey an absent member reads as `undefined`, which is right for
  an existence guard. In a policy it is wrong in the dangerous direction: a typo'd `deny` (`c.arg[0]`) evaluates to no
  opinion and is silently never applied, while looking like a rule. Reading a field `c` does not have is a refusal, so
  the policy is BROKEN and shown as broken on the policy page, never inert. (The worker's `ml` facade works the same way,
  for the same reason.)
- **`==` and `!=` are refused in a policy** (they stay accepted in a survey). A policy compares with `===`/`!==`.

**A policy can answer from inside a script.** When a survey or a Python dialect cell makes a gated call (`ml.fetch` on a
new URL, `ml.sh`) and no policy allows it, that ONE call suspends on a card while the script waits, and continues when
the person answers ([`ML_WIRE.md`](ML_WIRE.md), "Per-call asking"). The script does not fall out of the dialect, and the
card shows the call's resolved facts, not the script.

## What a policy decides, and what it cannot

- A policy answers `allow`, `deny`, `ask` (next bullet), or nothing. `deny` wins over `allow` across policies; nothing
  means the tiers above decide. **"Always reject" is a policy like any other** (Shane, 2026-10-13): a call it matches is refused without a
  card, and the model is told which policy refused it, so it can stop trying rather than rephrase.
- **A policy may also answer `ask`** (Shane, 2026-10-22; found while ruling the default for a nested `rm`, #990). Across
  policies the stricter answer wins: `deny`, then `ask`, then `allow`, then nothing (the built-in default). A matching
  `ask` shows the card where a stored `allow` or the built-in default would have run the call; it never refuses and never
  runs a call by itself. It is how a person is STRICTER than the default without refusing: "ask on every `rm` under
  `src/`", where the built-in default frees a nested delete inside a root. Three rules come with it:
  1. **The narrow direction, like `deny`.** An `ask` whose evaluation read a `null` fact fires (docs/dev/policies.md, "A
     null fact is unknown"). Over an undescribed call (`effects: "unknown"`) an `ask` that needs a resource's field to
     hold does not fire, and the call asks anyway; one that tests an absence fires. Either way no `ask` fails open.
     A BROKEN `ask` is no opinion, like a broken `deny`: a call an `allow` or the built-in default frees still runs, and
     the policy page shows the `ask` as broken.
     **RULED 2026-11-23 (Shane, ruling 108): a broken `deny` or `ask` makes the call ASK.** The sentence above and "a
     broken policy fails closed" (in "Why the read-only dialect") disagreed, and the code followed this one: a `deny`
     with a typo in a field name, one that used its whole step budget and one that overflowed the stack were each
     skipped, and a call an `allow` or the built-in default frees then ran (small-fixes' audit of main 8356772f,
     re-run by it; the coordinator read `judgeCall`). From this ruling a broken `deny` or `ask` yields `ask`, with
     that policy as the reason; a broken `allow` stays no opinion; a `deny` that evaluates cleanly still wins. The
     card says inline why the call escalated and what to do (Shane): it names the policy, gives the break in plain
     words, carries an action that opens the policy for editing, and offers no "remember". The cause slug is
     `broken-policy`. Built. A policy is judged per call, so a broken `deny` or `ask` makes every call of its consumer
     (among the run's and the global policies) that it breaks on ask until it is fixed or removed; one that does not
     parse, or that the language refuses, breaks on every such call. When a clean `ask` also matches, the card names
     the broken one, since it is the one the person can act on. Two more findings of the same audit: the dialect's
     `try`/`catch` catches the host's stack overflow, below `MAX_CALL_DEPTH`, so a policy can return the opposite
     answer with nothing recorded, and the outcome depends on the caller's stack depth (small-fixes repairs it for
     both realms: the overflow becomes a stop no script catches and the depth limit moves below the host's); and
     `propose_policy` vets a proposal against one probe only.
  2. **The card says why.** It names the `ask` policy that raised it, and offers no "remember" whose only result would be
     an `allow` the `ask` overrides.
  3. **The upgrade.** Builds before this one load only `allow` and `deny` (`sw-policies.ts`, the load filter), so a stored
     `ask` read by an older build is dropped and the default decides there: a downgrade loses the ask, never a refusal.
     The new build reads a fixture of the old store unchanged, and an `ask` it stores survives its own reload.

  An `ask` is the one answer a model may propose with the least at stake: wrong, it costs the person a click.

  BUILT (2026-10-22): `judgeCall` returns `decision: "ask"` WITH `by` (the policy) for an `ask`, where the unloaded store
  returns `"ask"` with no `by`, and every consumer puts the call to the person in both cases with no free tier of its own
  answering (the `sh` decision and the version probe, `fetch_url`'s `autoApprove` before the current page, same origin,
  self-source, a remembered approval and an `allow`). The store, the policy page, `propose_policy` and the model's
  `ml.current.policies` take `ask`. The card names the policy (`AskWhy.cause` `ask-policy`) and an exec card's "Keep"
  leaves out the fetch URLs an `ask` matches. How: [`docs/dev/policies.md`](../dev/policies.md), "The `ask` answer".

  An `ask` binds only where the extension decides. A read the page can make itself (its own origin, the page it is on,
  an uncredentialed read of window.ml's public repository) stays free to the page's own `ml.fetch`, and a run the page
  hosts (`window.ml.agent`) answers its cards with the page's own `approve`: a card in either place would bind nothing,
  since the page can skip it with a plain `fetch()`. What the page could NOT do itself, it loses: a consent the tab
  remembers from an earlier approval is withdrawn while an `ask` or a `deny` matches the URL (red-team recheck of #999).
- It changes only **whether the person is asked**, never what is enforced: whatever bounds the call (for a shell call
  the container, the OS sandbox and the workspace roots) bounds it whatever a policy says.
- It never reaches the refused tier: a call from a page, or one made from the page's world, is refused before any policy
  runs.

## A condition about the outside world is a pinned script

(Ruled 2026-10-20: Shane's suggestion after the classifier refused a merge of wanderdev0/cpython#4; lane 3's
analysis; #853, #859.)

A policy cannot ask whether CI is green or whether anyone has commented: it sees only the call's resolved facts and
queries nothing. Such a condition moves into a program that checks it and then acts, and the policy allows that program.
Three properties make the allow mean what it says:

1. **The check is bound to the act.** Whatever the script checked is what it acts on: `merge-when-green` merges with
   `--match-head-commit <the sha it judged>`, so a push during the wait is never merged untested.
2. **Text only blocks.** Anything the script reads that anyone can write (a comment, a marker, a commit message) may
   stop it and never let it through. Each post is cleared by the operator naming it, never by its content.
3. **The pinned code is what runs.** The policy allows an `(program, entrypoint)` pinned by `sha256` over its local
   import closure ([`PROGRAM_MANIFEST.md`](PROGRAM_MANIFEST.md), "Interpreted script tools", mode 3). For a script that
   decides on changes to its own repo, the copy on main judges, never the branch's: `merge-when-green` always runs main's
   copy of itself (#859). **The pin is enforced by the person's merge of changes to the pinned script, never by the
   script:** a script on a branch cannot prove which copy ran, so the tool refuses any PR that touches it, and the
   person reads and merges that one by hand.

`merge-when-green` is the worked example: "merge my own PR when the pipeline is green, no test was removed and nothing
is unread" is a policy allowing that one script, with no condition of its own.

## Describing and deciding: manifests and policies

Two specs carry a consumer such as `ml.sh`, and they are separate on purpose:

- **A manifest DESCRIBES** a call ([`READONLY_LIBRARY_MANIFEST.md`](READONLY_LIBRARY_MANIFEST.md)): what it affects,
  what it costs (a closed-form bound, metered, or "interpret my body"), what its return value aliases, and, for a
  program, which arguments are paths, where its operands start and whether it runs other programs. It is shipped or
  installed, pinned by hash, and says the same thing for everyone.
- **A policy DECIDES** whether that call needs a person. It is the person's choice, and it leans on the manifest's facts
  (`c.effects`) so it never has to know which `git` flags write.

**Built-in defaults are policies too.** A consumer's "free" tier is the built-in default policy, sitting beside the
person's, and it is ONE rule for every consumer ([`EFFECTS.md`](EFFECTS.md)): the call's effects are a subset of what
the enforcer at its placement bounds, plus reads inside the workspace roots of paths not flagged secret. For a shell
call on the plain host, where nothing is bounded, that reduces to `(c) => c.effects.pairs.every((e) => e.op === "read" &&
e.res.kind === "fs" && e.res.inRoot && !e.res.secret)`: a UNIVERSAL over the set, never a list of excluded operations
(an earlier draft wrote `!has("write") && !has("exec") && …`, which let `use(secret)` and `alloc` through unnamed; lane
2 of the plan caught it building the algebra). Under the OS sandbox, writes inside the roots join the free set because
Seatbelt publishes them as bounded. The example is derived from `free()` in the algebra's module, not written by hand. So the free tier needs both specs: the manifest for `effects`, the policy to
act on it. Without a manifest a call's `effects` is `unknown`, the top element, inside no bound, and it asks: correct,
only slower.

## Scopes, and who sets them

| Scope | Set by | Lives |
| --- | --- | --- |
| global | the person, in DevTools Settings | until removed |
| workspace | the person, for one set of roots | with the workspace |
| run | the person: at the start, or from an approval card ("calls like this, for this run") | with the session, keyed by its hash: it **survives a resume**, and a fork the WORKER builds inherits it (decided 2026-10-13, narrowed 2026-10-15: today's fork is page-side and arrives as a plain start the worker cannot tell from a new run, and a page naming a parent to inherit its grants would be an escalation route, so a page-built fork inherits NOTHING); listed with each session until removed, and removed when the session is archived (a standing grant should not outlive the person's attention; a rule wanted across an archive belongs at workspace or global scope); an unarchived or resumed session is TOLD, person and model, that its run policies were removed at archive time |

**Why a call asks** (ruled 2026-10-19, lane 9, window-ml #818). When a call asks because the policy that would have
allowed it is gone, the ask carries the cause: `archived` (removed at archive, the row above), `removed` (by the person)
or `narrowed` (the policy no longer covers the call). `expired` is reserved and has no producer, since no policy has a
lifetime. The cause is text on the ask, never an input to the decision: a reason never re-allows, and nothing in a
call's payload may name a policy to claim it (the sender rule; a red-team test pins it). The person sees it on the
approval card and the model in the tool result; the run log and the export carry what the model saw. A credentialed
fetch asks regardless of policy and carries no cause. A session resumed or unarchived after its run policies were
removed is told once, before the first model call, by a note the WORKER writes, rendered as the worker's in the
transcript and the export and never as the person's words; the first ask afterwards says so again with its cause.


The model may PROPOSE a run policy, which reaches the person as an approval like any other; it never adds one itself
(the one exception is a person's own grant, "A policy kept in a file" below), and a page never can. A policy reached over the hub is set by a principal holding `approve`.

## Where a policy can live

Every place a policy can come from, how it is written there and how it reaches a decision (2026-10-23). The scopes
above are three of these rows; the store's keys and code are in [`docs/dev/policies.md`](../dev/policies.md).

| Where | Written as | Loaded | Status |
| --- | --- | --- | --- |
| Built-in default | code: `free()` in [`src/effects.ts`](../../src/effects.ts), ONE rule over a call's effects for every consumer | compiled in; always present | built |
| global | a `StoredPolicy` (among its fields source, effect, consumer, label, and origin: `person`, `card` or `proposed`) | read from `chrome.storage.local` after each worker wake; until it is, every gated call asks | built |
| run | the same, keyed by the session's hash | as global; survives a resume, removed when the session is deleted or archived (kept when the move to the archive fails) | built |
| workspace | not specified | not specified | this spec's scope table only |
| Over the hub | set by a principal holding `approve` | not specified | one sentence above |
| A file (a repository the host opens, or one passed along) | not specified; the policy page's typed-node trees are the natural form, with the hash of each script a rule allows | its `deny` and `ask` rules from the live file at once; its `allow` rules only from the accepted snapshot, pinned by hash, loaded by a card, entering the store with `origin: "file"` | proposed below |

## Widening is a policy, never a button on a card

**An approval card has two answers: allow this call, or deny it (with a note).** Never a menu of guessed generalisations
("allow `git` commands", "allow `git -C …` in this folder", "for this session", …), which is what makes approving shell
commands elsewhere miserable (Shane, 2026-10-13). Those menus exist because the tool has to guess how to widen a shell
STRING, and it hands the guess to the person mid-task, under fatigue, with the broad option one click from the narrow
one. Here widening is never a button on a call:

- **It is a policy**, written deliberately: by the person in Settings, or proposed by the model as ONE card that says
  what it will match and shows the evidence ("Showing what was approved" below). One approval of a stated rule instead
  of a choice among five guessed ones.
- **A card may link to "make a rule from this"**, which opens the policy editor with a predicate built from the call's
  resolved facts, as code, for the person to narrow or widen. Writing it is a separate act from answering the card,
  and the card is answered either way.
- **Fewer cards is the job of the tiers**, not of the card: the consumer's own description of a call, its sandbox and
  the person's policies decide most calls before a card exists.

## A policy kept in a file (proposed, not built)

(Shane and the sh-policy session, 2026-10-23.) Every policy above lives in the person's store. A policy can also live in
a FILE: in a repository the host opens, or passed along as a file or a link, so that rules someone decided can be
copied by others. A repository is one place for such a file, not the main case: this system is not built around a
coding workflow. The rules below hold whatever carried the file; only how it is found differs (a file found where it
applies, a directory or an origin, is in effect for that place; one the person imports applies where they say).

- **A file is untrusted until accepted**, whoever wrote it. The host cannot tell that the person opening a repository
  wrote its policy, for the same reason a repository's own git config is untrusted ([`SHELL.md`](SHELL.md),
  `repoConfigRunsCode`); that fact is about git config and none of these rules reads it. A file's `deny` and `ask`
  rules take effect on the file's word, under any configuration: across policies the stricter answer wins ("What a
  policy decides" above), so neither can make a call run. Its `allow` rules take effect only once accepted.
- **What is in effect is the accepted snapshot, plus the file's live `deny` and `ask` rules.** Acceptance is of a
  content hash, for that file at that place: the same bytes at another path or place are not accepted. A rule that was
  in the accepted snapshot stays in effect until a new snapshot is accepted, so deleting a `deny` from the file (by
  anyone, through any write the rules allow) frees nothing, and adding one takes effect at once. Editing the file,
  the model's edits included, therefore never widens what runs: the host sees the hash differ and shows a pending
  change.
- **Loading a change is a proposal, not an answer to a call.** It reaches the person as one card stating what each new
  or changed `allow` will match and the evidence, as a proposal from the model does ("Showing what was approved"
  below), never as a button on a call's card ("Widening is a policy" above). Accepted, each such rule enters the store
  as a policy with `origin: "file"`, the file's place and path, and the snapshot's hash, at the scope of the place it
  was found in or the one the person chose; the model reads that origin in `ml.current.policies`. From there it is an
  ordinary policy: a `deny` from any source still wins over it, and "A change takes effect at once" applies.
- **A script a rule allows is pinned as any allowed script is**: `(program, entrypoint)` by `sha256` over its local
  import closure ("A condition about the outside world is a pinned script" above), recorded in the snapshot. The pin
  is checked at every call the rule would allow, not only at acceptance: after an edit to the script or anything it
  imports, the rule no longer matches and the call asks, so it fails closed and the script needs no write protection.
  The model may draft both a rule and the check it allows; neither frees a call until the person has accepted them.
- **Committing or pushing a change to a policy file asks by default**: a commit whose staged paths include a policy file
  or a script one of its rules allows. Under these rules every person who takes the file meets the new hash as a
  pending change, so the gate does not protect anyone's enforcement: it is the author ENDORSING the change for everyone
  who takes the file from them, and the model does not endorse in the person's name unless told to.
- **These gates are defaults, and a person widens them by policy, as any other.** Someone working on a shared
  repository keeps them; someone whose file is their own and read by no one may let its commits and pushes go
  unasked. The grants differ in weight and the card says which: unasked commits and pushes give up only the
  endorsement. Loading the model's own edits UNASKED is the one exception to "the model never adds a policy itself"
  (Scopes, above), exists only once the person has written it, and gives up every gate, since the model can then
  write "allow everything"; its card says so in those words. A person who disagrees with a file's `deny` does not
  answer it with an `allow`, which it would beat: they take the file out of effect for that place, a separate act.

The worked example is "merge only through my script" without a classifier. One `deny` matches every `gh` call and
every `git` call whose effects are not read-only (so read-only `git` is left to the tiers, and no `allow` has to beat
a `deny`), and one `allow` names a pinned script that decides what makes a PR mergeable. What "reviewed" means is the
script's, so the person's. The same rules can be the way one person works on their laptop (their store) or what a
project decided for itself (a file in its repository, accepted by each person who opens it); there the `deny` applies
at once and the script waits for acceptance. Open, and a dependency of every `deny` naming a program: whether the
host's sandbox refuses that program when an allowed call starts it INDIRECTLY (a runner such as `npm run`, `xargs` or
a git alias); until it does, "deny `git`" covers calls that name `git`, not every process that runs it.

## One page lists every policy

Global, workspace and each session's, one line per policy (Shane, 2026-10-13). Each line can be edited or deleted on
its own, which is the reason for building policies from typed nodes: a line is a readable sentence, not a blob of code
to diff. Global (persistent) policies are edited there the same way as a run's. The model can PROPOSE removing several
at once ("these five no longer match anything this session does"), as one card the person confirms; removing narrows
what runs without asking, so it cannot escalate, but it is still the person's list.

## The effective view: one session's policies as rows

A session's policies are read as ROWS, one per policy, placed against the others of the same consumer, by `sessionPolicies(hash)`
(`sw-policies.ts`, rows built in `sw-policy-view.ts`) beside `judgeCall` and from the same lists. The page that shows them is a
separate piece of work; this section is the worker's contract.

- **A row is `{consumer, layer, entry, wins, overrides, overriddenBy, removal}`, `removal` being `{class, exposes, reach}`.** `layer` is `default` (the built-in rule,
  one row per consumer that has a policy), `global`, or `session`. `entry` is the policy's `id`, `label`, `source`, `effect`,
  `origin`, `created` and why it broke. NOTHING ELSE: the row type has no field for a value, a call's arguments or a result,
  so a consumer whose policies talk about files shows PATHS and nothing a file held.
- **The layers never change a verdict.** For the consumers that exist (`fetch`, `sh`, `act`), `judgeCall` takes the strictest
  effect across every scope (`deny`, then `ask`, then `allow`), so a session `allow` does not override a global `deny`.
  `overrides` follows that order: a row beats the rows of the same consumer with a weaker effect, on a call both match; equal
  effects override nothing. `wins` is true when no row of the consumer beats it. The layer only decides which of two rows of the
  same effect `judgeCall` names. The default never overrides (it is the weakest) and is beaten by any `ask` or `deny`.
- **A consumer with another order registers it.** The hide and show consumer of ruling 34 orders by most specific, a tie hides,
  and a session `show` beats a default `hide`; it calls `registerPrecedence(consumer, (a, b) => …)` beside its judge, and `wins`,
  `overrides`, `overriddenBy` and a removal's `exposes` follow it. The enumeration test for such a consumer runs against its OWN
  judge (the test for the hook does so with a toy one); until a consumer registers, its rows are ordered by strictness, which is
  right only if its judge is.
- **A policy whose script breaks is still a row.** `judgeCall` skips it for the call it broke on (`broken` is per call), but the
  next call may not break it, so the row is read by strictness like any other and carries `entry.broken`: `wins` means "on a
  call both match and whose script runs", and a row with `entry.broken` is one that may not be applied.
- **A registered order that cannot be trusted is not used.** A judge decides a call both rows match, so for two rows of different
  effects exactly one beats the other, and no row beats itself. An order that throws, or breaks that for a pair (both ways, neither
  way, or a row over itself), is replaced by strictness for that pair, and every removal in the view is classed `widens` (confirm
  required); the read always answers. A classifier that throws is read as `widens`.
- **A consumer's class can only add caution.** A classifier that says a removal narrows is overruled when the entry is not an
  allow and the removal would leave another row (the built-in default included) to decide: the class is `widens`.
- **A policy is a script, so "on a call both match" is not decided here.** The read says what wins WHERE both match, never that
  they overlap. The enumeration test holds it against `judgeCall` over every pair of layers and effects.
- **Two removal classes, decided by the worker and sent in the row.** Removing an `allow` NARROWS (fewer calls run unasked):
  one gesture. Removing a `deny` or an `ask` WIDENS: the page shows the entry and `removal.exposes`, the rows that would
  decide the calls this one decided (the default among them), and only then sends `confirm`. `removal.reach` says whose
  policies it changes: `session` is this session's alone, `all` is a GLOBAL row's, which every session loses, and the page shows the layer
  with it. A global `allow`'s removal is still one gesture; the layer is shown, not confirmed. The worker enforces it: a widening
  `removeChecked` without `confirm` is refused with the row, so a caller that did not show the effect cannot skip it. A consumer
  that needs another rule (the files host's `hide` and `show`) registers a classifier (`registerRemovalClass`); the read and the
  removal name no consumer.
- **The message.** `POLICIES` `{ op: "session", hash }` reads the rows and `{ op: "removeChecked", hash, id, confirm? }`
  removes one; both are EXTENSION PAGES ONLY like every `POLICIES` op, and no page-relayed message carries either. A policy that
  is not in this session's view (another session's) is refused.
- **The host seam (the contract the tab will read through).** `SessionHost.sessionPolicies(key) -> rows | null` and
  `removePolicy(key, id, confirm?)`, with ONE SessionFeed event `policies-changed {hash}` as the change signal. `null` means
  unknown (the runtime is unreachable, or the host has no policy store), never "none". The host splits the page's
  `runtime:hash` key on the LAST `:` and hands the worker the bare hash; the worker never sees a runtime. In v1 the extension
  host alone answers (it maps the event from `onPoliciesChanged`, storage `onChanged` being only its own source) and every other
  host answers `null`, so the tab hides the remove there. A remote route (a sealed hub command) is left open and is not built.
- **What the renderer decides and what the worker does.** The row carries `removal.class` and `removal.exposes`, so the page shows
  a widening removal's confirm from the row it already holds, with no second read. That confirm is display: the gate is the
  worker's refusal of a widening `removeChecked` without `confirm`. A row's `source` is shown as its label with the source behind
  a disclosure, and a broken policy (`entry.broken`) as one line on its row.

## A change takes effect at once

On every call not yet started:

- **A removed `allow`** turns the calls it covered back into asking (or refused, when an `always reject` now matches).
  A call is judged at the moment it starts, so a script mid-loop meets the change on its next call.
- **A call already running is not stopped** by a removal: the decision was right when it was made. The person can
  cancel it, as any running call.
- **A card already showing** is re-judged when a policy changes: a new `allow` answers it, a new `always reject`
  refuses it, and the card closes saying why.
- **A run that relied on a policy is told** when its next call meets the change: the result says the call now needs the
  person (or was refused) because the policy that covered it was removed, not that the call itself changed. Built
  2026-10-19 (REPL lane 9) for `fetch_url` and `sh` asks, with the cause (archived, removed, narrowed) on the card, in the
  tool result and in the run log; text only, never an input to the decision. A session resumed after an archive is told
  once before its first step. How: [`docs/dev/policies.md`](../dev/policies.md), "Why a call asks".
- **Re-judging reads only resolved facts** (ruling, 2026-10-15). A showing card is re-judged only when its descriptor
  carries the consumer's resolved facts, effects included; a descriptor without them is left to the person, never judged
  with `effects` read as `unknown`. Reading it as the top element is right for the built-in default, which allows no
  unknown, but a person's `allow` that never looks at `c.effects` would then answer a call whose effects were never
  resolved, which is the case the universal default exists to send to a card. Today the consumers re-judged are `fetch`
  and `sh`; the descriptor type makes `effects` required for both (lane 4's seam).
- **A store not yet loaded means ASK, free tiers included** (lane 2, 2026-10-15). After a worker wake the saved policies
  are read asynchronously; until they are, every gated call asks, because an unloaded `deny` is an unenforced one and
  an unloaded `allow` costs only a card. The consumer's gate (`judgeCall`) carries this rule itself, so a consumer added
  later cannot forget it.

## Showing what was approved

A predicate cannot be explained back faithfully in general, which is the open point the idea raised ("a tree, not a
string"). The precise statement (2026-10-15): the fragment that CAN be analysed is boolean combinations of equality,
prefix and membership atoms over the resolved facts and the effect set, all over finite domains. Inside it, which calls a
policy admits can be enumerated exactly, so "this policy can match X" is a proof. Outside it (a regex, a string
operation, arithmetic over lengths) breadth can only be measured. A typed-node tree is that fragment made visible, which
is why it is more than a nicer UI; a model-proposed policy leads its card with a DERIVED breadth when it fits the
fragment and a MEASURED one when it does not, and says which. The rule: a policy the person WROTE is shown as the code they wrote. A policy the model PROPOSED is shown with its evidence:
the calls this run has made and the ones it would allow next, checked against it before it is granted, and a plain
statement of its breadth (which programs it can match at all, and whether any matched call writes or reaches the
network). A builder of typed nodes that renders to a sentence and to the same predicate is the stronger form.

**A policy is co-written with the model, not typed into a builder** (Shane, 2026-10-23). The person says what they
want in their own words and the model drafts it; they refine it in conversation, never by filling in a form of typed
fields or typing JSON. That is safe for one reason: what the person approves is never the model's paraphrase of the
rule. Each draft reaches them as a proposal card, which shows what the SYSTEM renders from the rule (the code, and the
sentence and predicate rendered from a tree once there is one, "The tree, ruled" below) and its breadth evidence: the
calls it would and would not match. A refinement is the card's own "deny, with a note", which the model reads to
propose again, so no new answer is added to the card ("Widening is a policy" above). That note is the gate's generic
deny feedback (`agent-loop.ts`, "Denied by …: <note>"), sent by the split Deny on both the transcript's card and the
HUD card.
Not built as a loop: `propose_policy` (consumers `fetch`, `act` and `setting`) and its card exist. Open: whether a conversation that drafts
several policies needs more than one card at a time, and whether a proposed policy the person then edits in the policy
editor becomes theirs (`editPolicy` keeps `origin: "proposed"` today).

**Code first, a tree later, and only as an option** (Shane, 2026-10-15). Policies are code in the read-only dialect, since
a code policy is dynamic and covers more than a tree can. If a typed-node tree turns out to cover enough of what people
write, it becomes the default, and code policies move behind a DevTools Settings toggle ("allow read-only exec
policies"), off by default. The two answer different questions: a call is always decidable for a code policy (it halts),
but WHICH calls it allows cannot be read off the code, since that is a question over every possible input, with regexes
and string operations inside. A tree small enough to analyse can answer it; code cannot, so the breadth shown for a code
policy is measured, never derived. The toggle governs WRITING a code policy, never a stored one (ruled 2026-10-21, lane
11's design note): an existing code policy keeps judging with the toggle off, because switching a stored `deny` off would
let through what the person refused, and the upgrade gets a fixture of stored code policies still deciding as they did.

**The tree, ruled 2026-10-21** (lane 11's design note,
[`LANE_11_POLICY_TREE_DESIGN.md`](../plan/repl/LANE_11_POLICY_TREE_DESIGN.md), #920, and the ruling PR on it). The
measurement the note made is over 231 policy sources, none written by a model or by a person using the product (205 from
tests, 22 from docs, 4 built in), so its 92% is a figure over what this repository's authors wrote to exercise the
machinery, and 21 of the 39 real-consumer policies are the one atom `c.host === X` (38 in the note; the corpus PR, #925,
found one source that also occurs over `fetch`). That number does not decide whether the
tree becomes the default; the one that does is measured on policies MODELS PROPOSE, which do not exist yet. So the order
is: the LIFTER first (a syntactic recogniser over the dialect's AST that turns a source which fits the fragment into a
tree, small, the first code either way), then a bench task per consumer that asks the panel to propose a policy for a
described need, fed through the lifter, and the covered fraction of THAT corpus is the number. MEASURED 2026-10-21 (lane
11, #934 at b8030ae8, 15 models, one answer per cell, $0.58; the report `tests/e2e/panel/policy-proposals.md`, the
prediction written before the run): of the answers that gave a policy, the lifter covers 33 of 52 on `fetch` (63%; 83%
leaving out the small local models' format failures) and 24 of 53 on `sh` (45%; 57%), against the predicted 80-95 and
55-75: both BELOW. The spread between consumers is larger than between models. On `fetch` the fragment selects for
correct policies (97% right when lifted, 4 of 7 right when a well-formed answer stayed code); on `sh` it does not (63%
against 67%), and the `sh` misses are the ones predicted plus a number on `repoConfigRunsCode`, a const that is not a
literal and a prefix that does not end at a separator. What the number decides: at 63 and 45 the tree is not the only
form a policy takes, so code policies stay and the tree is the DESCRIBED form of the ones that lift; whether it is the
default form a card leads with is still Shane's, on this number. One fail-open in the corpus, the finding to lead with:
an ALLOW written as `!c.repoConfigRunsCode` fires when the fact is `null`, unknown (2 of 15 models on S3). RULED here,
narrow beats wide: a fact that is `null` is unknown, and an ALLOW over an unknown never fires, which is the deciding
layer's rule, not something a model is asked to remember. BUILT (lane 11's follow-up): the realm's side
(`evalPolicy`'s `unknown`, docs/dev/policies.md "A null fact is unknown") and the tree's (`treeVerdict`, the null cell
in the agreement test), with a before-and-after `fetch` rerun. On the corpus it nets zero on `sh` right answers: the two
S3 fail-opens now ask, and two correct allows (a `cat` and an `npm test` guarded by `repoConfigRunsCode !== true`
outside any repository) now ask too, fail-safe; the host sending `false` when no repository encloses `cwd` gives those
back ([`SHELL.md`](SHELL.md), the optional-fact rule), and the ruling stands. MEASURED AGAIN with `propose_policy`'s
details text served to the model (#961, merged c1d1f6ed, 2026-10-21; `tests/e2e/panel/policy-proposals.md`): `fetch`
lifted 41 of 49 (84%; 91% excluding format failures), every lifted policy right, against 33 of 52 (63%) without the text;
a first text whose examples were two needs' own answers reached 88% and was withdrawn, since the models copied it (a trap
in the bench and panel skills). `sh` is unchanged by the text. Spend $0.46 for both reruns. RESCORED 2026-10-21 (#973, merged e7ab5488; the scorer's calls outside a repository carry `repoConfigRunsCode: false` as window-ml-host #23 answers, `null` only for the could-not-tell vector; nothing rerun; recomputed by the coordinator from the sweep): `sh` 29 right of 53 (16 of 24 lifted, 13 of 29 that stayed code), up from 27 as the two answers that add `c.repoConfigRunsCode !== true` are right again; no fail-open. Merged before its named reviewer posted (the merge tool waits only on a posted, unread review), so the janitor's review of e7ab5488 is post-merge. The task asks for the
policy as TEXT in the model's answer, for both consumers, so it needs no tool and nothing reaches a person: the number
over `sh` proposals is measured the same way as over `fetch` ones (Shane, 2026-10-21). Widening `propose_policy` itself
from `fetch` to `sh`, so that a model can put a shell policy in front of a person, is a separate and later decision, and
its prerequisite is the shell side's own probes (programs, paths and flags the run never used) before any such card can
lead with a measured breadth. RULED YES by Shane on 2026-10-23 (the coordinator's session), the prerequisite kept: the
widening lands with the shell probes or after them, never before; and, the coordinator's ruling under "A policy is
co-written with the model" below, an `sh` proposal the lifter cannot lift is REFUSED, the model told its shape did not
lift and which shapes do, never shown as code with a measured breadth, since the person would then be approving the
model's text; a lifted one leads with its derived breadth and runs the probes as the derivation's test. Narrow first;
widening to unlifted `sh` code is Shane's, later, on a number. Built by the `[window-ml root-k]` session
(`docs/plan/repl/ROOT_K.md`). Nothing else of the tree is built before the number exists, in `src/`: the lifter's
agreement test may hold a tree evaluator and a cell generator under `tests/`, imported by nothing in `src/`, and the
ORACLE in that test is the ORIGINAL source run through the real policy realm, never the test evaluator, so a tree the
test accepts is one that agrees with the code a person could read (ruled 2026-10-21, lane 11's question; the evaluator
moves to `src/` only with the tree itself, after the number). What the note fixed is ruled as it
stands: the TREE is what is stored, the sentence and the predicate are both rendered from it and never parsed back, the
judge runs the rendered predicate through the one evaluator as it runs every policy, and a model is never asked to emit
tree JSON (it writes JS, and the lifter lifts what fits; what does not lift stays code with a MEASURED breadth). A
prefix is over a field's SEGMENTS (path components, host labels from the right, a URL's scheme, host, port and path
components), never characters, with one exception: an argv element is opaque text, so `StartsWith` over an argv element
stays, bounded to that field, because the flags a manifest names (`--output=x`) are character prefixes of it. The card's
breadth block is DERIVED or MEASURED and never mixed; a derived card still runs the probes, as a test of the derivation,
and a probe the tree admits that the derivation said it cannot admit is a defect in the analyser: the card falls back to
MEASURED, the disagreement is logged, and the fix lands with that probe as a test. The atom cap (24) is a stated guess
until a number says otherwise; above it the card says MEASURED. The empty list is said on the card ("true when there are
none"). An optional fact is never absent in the facts a policy sees, so the tree has no presence test ([`SHELL.md`](SHELL.md),
"An optional fact is sent as `null`"). Finally the note found that this spec's own git example admitted `git diff` in a
repository whose config runs a program, which the built-in default refuses: the example now requires
`c.repoConfigRunsCode === false`, and the rule it instances is that an example in a spec is never wider than the built-in
default on a fact the default names.

**How a measured breadth is probed** (lane 2's red team, 2026-10-15, and the ruling on it). The worker runs the proposal
over this run's own calls and over PROBE URLs on hosts the run never used, and the card leads with both counts. The red
team showed that constant probes are excluded by name (`c.host !== "<probe>"`) and the probes were made random per
proposal. Random names are not enough: the dialect has `startsWith`, `endsWith` and `split`, so a policy can exclude
probes by SHAPE (`!c.host.endsWith(".invalid")`) and still match every real site. The rule is that the probe set carries
no fixed marker a policy could key on: random labels of random length under common public suffixes (`.com`, `.org`,
`.net`) as well as the reserved ones, a SIBLING of each host the proposal matched at EVERY label depth (`a.b.c.d` gives
`<random>.b.c.d`, `<random>.c.d`, `<random>.d`; a policy written for `shop.com` that also admits `<random>.com` reaches
past the run, and one written as `endsWith(".github.io")` is caught by `<random>.github.io`, which a last-label sibling
would miss; no public suffix list is needed), a path and a scheme variant
of a matched URL, plus loopback and a private address, which stay fixed because reaching them is always past any site. A
zero-stray result is reported as "matched none of the N unrelated sites it was tried on", never as "reaches no other
site": outside the decidable fragment a measurement is a sample, and the card says so.

**Every allowed call says which policy allowed it**, in the run log and on the call's row, and a run's policies are
readable by the model without approval, since reading what you may do is not an escalation. Where that lands
(2026-10-15): the run's policies are declared in the state registry with audience `model` and reach the model as
`ml.current.policies`; the resume divider the PERSON sees names the policies a resumed session carried. (The
`session-resumed` event's text never reaches the model, whatever two older docs said; lane 2 of the plan found and
fixed the claim.) An agent that can see its
own grants stops asking for what it already has, and can say which grant it relies on.

## Navigate is a fetch: one read, two modes

**RULED 2026-10-24 (Shane; coordinator session):** `navigate` IS a credentialed, rendered fetch of the URL, plus the run
moving there: the interactive mode of the same read. The two gates grew up apart, and today disagree in four places,
read off the code the day of the ruling: `fetch_url` is a policy consumer and `navigate` is not, so a `deny` on a host
stops the fetch and not the navigation, and nothing can block navigating to a domain short of the run's `crossOrigin`
option, which refuses every cross-site navigation; a navigate's consent is an ORIGIN kept per run in the run host
(`consentedOrigins`), a fetch's is a URL kept per tab or per run in the fetch gate, and neither reads the other's, so
after an approved navigate to an origin the run fetches that origin free only while it is ON it and never as the user;
and a same-origin navigate is free while a same-origin as-you fetch asks unless `autoApproveSameOriginAuth` is on,
although both read the same page with the same cookies and the model reads the result either way (the DOM survey, or
the body). Aligned:

- **One consumer.** `navigate` is judged as the `fetch` consumer with the same facts, `credentials: true`,
  `rendered: true`, and a new fact `interactive: true`, under the same precedence (deny > ask > allow > builtin). A
  policy that names a host governs both. A policy may still tell them apart on `interactive`; the default rows do not.
- **One consent, scoped by the origin.** A person's approval of a navigate to an origin is an as-you grant for that
  origin for the rest of the run, in every mode: a later `fetch_url` of a URL under it, credentialed or not, rendered
  or not, is consented. A fetch approval stays per URL (the narrower unit, as today), and an origin grant covers the
  URLs under it. The grant is the origin, never the registrable domain: a subdomain is another origin. The redirect
  guard is unchanged in both directions: a read that ends on an unconsented origin returns nothing.
- **One free tier.** The page the run is on is free in every mode, as `navigate` already was: a same-origin as-you fetch
  needs no card, and `autoApproveSameOriginAuth` is retired as a flag (the upgrade test reads a config that still
  carries it). What the page could make itself with `fetch()` stays unjudged, as in "What an ask cannot reach".
- **The free tier is for an origin the person chose (ruling 130, Shane 2026-11-26). Not built.** "You approved to go
  to the website, not the credential provider. The credential provider website would need a separate grant." The free
  tier holds where the person put the run: the page the run started on, an origin a card of theirs approved (an
  approved `navigate`, an approved arrival card, an approved as-you fetch's origin grant), and a tab they attached or
  moved the run to. It does not hold on an origin the run is on only because a page sent the tab there: a redirect, an
  arrival no policy covers (which passes, below), or an arrival an `allow` row let through (navigation only). There, a
  fetch that sends a request to that origin is judged as a fetch of any other origin is: an as-you fetch asks, the
  card names the origin, and approving it grants the origin for the rest of the run as usual. What does not change:
  the run still acts on the page it landed on, a read of the live document that sends no request shows what a survey
  shows and stays free, and `exec` asks as before. The measured case is a sign-in redirect to an identity provider
  (docs/plan/repl/RED_TEAM_SIGNIN_CHAIN.md, the row where a credentialed read of the provider raises no card); that
  row is restated to expect the card when this is built. It is the same rule for a tab run and a run that had no tab,
  and it changes behaviour that shipped on 2026-10-24, so its build carries an UPGRADE row (a run restored mid-way on
  a landed origin) and a red-team pass. Open, for the builder to bring before building: which fetch modes of the
  exact current URL send a request, and how a navigation the PERSON made by hand in the run's tab is told from one
  the page made (until it can be, it counts as the page's).
- **What stays apart.** The run's `crossOrigin` option stays the run-level opt-in for leaving the origin at all, in
  either mode (so a run started without it fetches cross-origin only through a card, as today, and never navigates).
  The card for the interactive mode says that the run will act on the page it lands on; the fetch card says the body is
  read. Leaving a page the run acts in is the interactive mode's own cost, not a wider grant: an approved as-you
  fetch of a URL does not by itself consent a navigate to it unless the person approved the ORIGIN.

**A policy over a URL pattern covers both modes.** A policy is a function over the facts, so "the agent may not fetch
`https://example.com/admin/*`" is `(c) => c.kind === "fetch" && c.url.startsWith("https://example.com/admin/")` with
`deny`, and under this ruling it denies the navigate as well as the fetch. The policy page offers that row from a card
as it offers a host row today.

**A navigation the model did not name is judged on arrival (ruled 2026-10-24, Shane).** A `click` can navigate the tab,
a page can redirect itself, a timer can send it on: the destination is the page's choice, not the model's, so no card
before the act can see it in general. The rule is enforced where every cause meets: on every navigation the run's tab
COMMITS while the run is live, the run host judges the committed URL as the `fetch` consumer with `interactive: true`,
before re-adoption. A `deny` BLOCKS the run on that page: no survey, no step, no tool runs there, the model is told
the page is denied by a policy (the policy named), and the person sees a card that offers to go back or end the run. An
`ask` pauses the run with the card. An `allow`, or an origin already consented, continues, and that arrival consents the
origin like an approved navigate. Where the destination IS known before the act, an anchor's `href` on the element the
click resolves to, the click is refused up front with the same reason, which saves the click and the page load; this is
the describe layer, the arrival check is the enforce layer, and the second never relies on the first. Open: redirect
hops the tab never commits (a denied URL that 302s to an allowed one was still read by the browser); the fetch gate's
redirect guard sees only the final origin, so hops are a left item for both modes.

**Corrected 2026-10-24 (the builder's question, the coordinator's ruling): an arrival an `allow` policy lets through
is not an as-you grant.** "Consents the origin like an approved navigate" above was too wide. An as-you grant needs a
person on a card, everywhere: an approved navigate card grants the origin as-you for the run; an arrival that an
`allow` row let through, or a navigate an `allow` row approved without a card, adds the origin to the run's consented
origins for navigation and uncredentialed reads only, as the run's start origin is, and a credentialed `fetch_url`
under it still asks. Otherwise a model-proposed `allow` written without `!c.credentials` would move the tab to the host
with no card and then read it as the person. What (b) leaves: the tab the run moved to is still acted on as the person,
so `propose_policy` names `interactive` among the facts and the card's breadth evidence counts the navigates a proposal
lets through; a person approving an `allow` sees that it moves the tab. The run's start origin is likewise a consented
origin and never an as-you grant (the build's "As built" note).

A build: `navNeedsConsent` consults the judge first and writes an approved origin into the run's consent set the fetch
gate reads; `fetchFacts` gains `interactive`; the `fetch` facts' schema and the policy page's rows show it; the
same-origin as-you free tier replaces the flag; the run host's committed-navigation hook judges every arrival. It widens two grants (an origin grant across modes, the same-origin
as-you tier), so it lands with a red-team pass by a separate session (rule 10) and after the freeze.

**As built (2026-10-24), where the build narrows the ruling:**

- **The start origin is consented, never an as-you grant.** It is in the run's consented origins (navigation and
  uncredentialed reads), as before. An as-you `fetch_url` of it is free while the tab is on it (the free tier) and asks
  once the tab has left it.
- **A page-built run keeps per-URL approvals for its fetches.** An approved navigate card is an as-you origin grant for
  `fetch_url` only in a run the worker built, whose `fetch_url` the worker runs (`grantRunOrigin`). A page-built run's
  `fetch_url` is gated in the page, which does not read that grant; the navigate is still consented.
- **An arrival no policy decides passes and consents nothing**, the builtin answer included: no card was owed before
  the act either.
- **An `ask` asks about every arrival it covers, an origin already consented included.** "An origin already consented
  continues" holds where no policy asks: the policy asks about the page, not the origin.
- **The run's own navigate is judged once, before it is made.** Its arrival at the URL it named (the fragment aside) is
  not judged again, so an `ask` it passed on a card does not ask twice; every other commit is, a page that sends the
  tab on from there included.
- **A hold outlives the turn.** A run whose turn ends held is not re-adopted on that page, and its next turn judges the
  page the tab holds then before anything runs (the person may have gone back by hand). Holds are worker memory: a run
  resurrected after an eviction is judged again on the page it wakes on.
- **Not built:** the policy page's rows do not show `interactive` yet (it needs a design and its strings: #1122).

**Narrowed 2026-10-25 (the red team's pass, e3, #1129; the coordinator's ruling):**

- **An `allow` row's arrival consents the origin for navigation ONLY; its uncredentialed read still cards.** The
  consent the arrival writes reaches the agent host's prompt but not the `FETCH_URL` choke point, which re-judges by
  the run's origin grants (`grantRunOrigin`), so an allow or pass arrival's uncredentialed `fetch_url` of its own
  origin is refused end-to-end ("hasn't been approved for fetching on this page"). "Navigation and uncredentialed
  reads" above was true at the gate only; the spec stands at what the choke point enforces (rule 1). Making the
  consent reach the choke point is a widening and Shane's. What the security lane owes: the gate and the choke point
  are two copies of one decision; the gate stops claiming the read is consented, or both read one source, and the
  card on that read says why. The red team pins the refusal, so a reorder of the host's `fetchPolicy` or a widened
  `caller.consented` turns its tests red.
- **KNOWN OPEN: a commit between turns, with no hold standing, finds no judge.** The turn's settle tears the arrival
  watcher down; a commit then marks the page judged with no judge registered; only an existing hold is re-judged when
  the next turn starts. A hand-move or a page redirect between turns to a page a policy would deny or ask is never
  judged for it. The bullet above ("a hold outlives the turn") holds only once a hold exists. Ruled, no new ruling
  needed: "every committed navigation of a run's tab is judged" covers the run's lifetime, not the turn's, so the
  next turn's first act on a page the judge did not see is refused until the judge has spoken on the URL the tab holds
  then. Finder e3 (#1129, a failing-first todo); the fix is the security lane's, its own PR, after which e3's todo
  turns plain in e3's file.

**As built 2026-10-25 (the security lane, #1131, merged dc5a301b; the janitor reviewed, no finding).** Both bullets
above are built. Between turns the run's tab is watched (`watchBetweenTurns`, `nav-arrival.ts`): a commit no turn
watched holds the run, `holdStands` and `judgeTurnStart` judge any page the run's judge has not spoken on (fail closed
after a worker eviction), `lastJudged` is written only when a judge ran, and no re-adopt path (`CONTENT_READY`, the
follow-up's adopt) reaches a denied or asked page. An `allow` row's arrival goes into a turn-local `navOnlyOrigins`
read by the navigate gate only, never into `consentedOrigins`, so the uncredentialed read of that origin cards at
the gate instead of being refused at the choke point. Not built: the card's "why" line on that read is a new public
string and waits on Shane. Open, the security lane's: the start origin shows the same gate/choke split (consented at
the gate, refused at the choke point once the tab has left); the default ruling is the same, the spec stands at the
choke point. e3's #1129 rebases after and turns its between-turns todo plain and its two choke-point pins into card
pins, in e3's file.

**Ruled 2026-10-27 (Shane, in the coordinator's session; the two items left open above).**

- **The card's "why" line on a navigation-only origin's read is this string**, public, shown on the card a `fetch_url`
  of an origin in `navOnlyOrigins` raises, with the origin substituted: "Your policy lets the run go to example.com.
  Reading pages there is a separate permission: allow this read, or add a read rule to the policy."
- **The start origin's split is closed NARROW: the gate stops claiming the read is consented.** Once the run's tab has
  left the start page, an uncredentialed read of the start origin cards at the gate instead of passing the gate and
  being refused at the choke point. Its line is a start-origin VARIANT (the security lane found the ruled line false
  there: no policy is involved; Shane picked the variant the same day): "The run started on example.com. Reading pages
  there once the tab has left is a separate permission: allow this read, or add a read rule to the policy." Nothing widens: the choke point's decision is unchanged and
  the gate now agrees with it, so both copies of the decision read the same. "For now" (Shane): making the start
  origin's consent reach the choke point stays a widening, unassigned, with a red-team row of its own if ever ruled.
- **Tests (rule 10).** The security lane's PR carries both with its own tests; e3's `CHOKE_REFUSED` pin on the start
  origin's read (`tests/nav-navigate-redteam.test.mjs`) turns into a card pin, edited by e3 in e3's file after the
  lane's PR merges, as the other two choke-point pins were. The janitor reviews the lane's PR.

## Worked example and acceptance test: a task on another site, scoped by a proposed policy

**Shane, 2026-10-24.** The simplest whole use of the mechanism, and the test of it: the person opens the model on any
page and says "you are working on `https://example.com` and have to do [task]; you may go anywhere on
`https://example.com`, click buttons on `https://example.com/user/*`, and never go to `https://example.com/admin/*`".
The model proposes that as a policy, the person reads the card and approves it once, and the model does the task with
no further card inside the rule and a refusal at its edge. Three rulings make it possible on top of "Navigate is a
fetch":

- **A proposal may carry several rules.** `propose_policy` takes a LIST of `{effect, when, label}`; one card shows each
  rule as its own row with its own breadth note, one answer adds them all (each its own stored policy, origin `proposed`,
  sharing a proposal id so the page can show them together). The example is three rows: `allow` `fetch` on
  `c.url.startsWith("https://example.com/")`, `allow` `act` on `c.action === "click" &&
  c.url.startsWith("https://example.com/user/")`, `deny` `fetch` on `c.url.startsWith("https://example.com/admin/")`.
  Precedence does the rest: the deny beats the allow on `/admin/`, and under "Navigate is a fetch" it denies the
  navigation, the fetch and the arrival alike.
- **Acting on a page is a consumer.** `act` is a third consumer beside `fetch` and `sh`: facts are the page's resolved
  `url` and `host`, the `action` (`click`, `type`), and what the element IS as the worker resolved it (tag, `href` when
  it has one, its accessible name), never the model's description of it. The self-approval list of origins (the fourth
  row of the table at the top, `pageApprovalDomains` and its slice 3 successor) becomes the BUILTIN `act` policy, which
  folds that mechanism in as this spec set out to. An `ask` on `act` asks as today; a `deny` refuses the click with
  the policy named; an `allow` skips the card. A click on an element whose `href` the `fetch` rows deny is refused up
  front, the describe layer of the arrival rule above.
- **A policy the person approved is the person's word for leaving the origin.** `crossOrigin: false` means "no
  cross-origin without the person's word", and an approved `allow` for THIS navigate is that word; it no longer refuses outright. AMENDED 2026-10-30 on the janitor's review of #1358: a navigate CARD is not that word. The page's tool refuses the navigate before any card, and the person of the worked example speaks through the proposal card, which is the approved rows; the exact rule is the 2026-10-29 bullet below, which #1358 implements. Carrying the word on a card answer for one call would be a separate change, not built. Starting on one page and working on another site is then exactly the example: nothing crosses until the rows are approved.

**RULED 2026-10-29 on the policies lane's design note** (session-mail
`20261029-policies-to-repl-specs-worked-example-design-note.md`), the lane's recommendations taken on all five:

- **Order.** (a) ships the list-shaped proposal with `fetch` rows only, since `checkProposal` refuses an `act` row
  until (b) adds the consumer; the example's `act` row first appears in (b)'s test, and the three-row card of the
  acceptance test is (b)'s. The one-rule form (`effect`, `when`, `label`) stays accepted as an upgrade rule.
- **Element facts.** `c.element` is `{ tag, href, name }` as the worker resolved the element AT THE CLICK. `tag` is
  always a string. `href` is `null` when the element has none, so an `allow` that read it never fires and a `deny`
  or `ask` that read it fires, the null-fact rule. `name` is the accessible name the worker resolved, `""` when the
  element has none: that is a fact (a nameless button), not an unknown; `null` when the worker resolved no element: CORRECTED 2026-10-29 on the janitor's review of #1347 (finding 2), that is not only the refused case. A click by `@pt:` or `@box:`, and an envelope from a page built before the `element` field, run JUDGED with `name: null` (and `tag`/`href` null alike), so by the null-fact rule a `deny` that read `name` fires and an `allow` that read it never does: the fourth rule refuses even the named button when it is clicked by point, which fails closed and is pinned by the null-name row of (b)'s unit test. RULED the same day: that is the shipped behaviour of (b) and this sentence now states it; it is not the final one, because a point is what `locate` produces, so a deny written on the accessible name must judge the element UNDER the point. The policies lane's piece (d), after (c): the act precheck hit-tests a point or box click's target (the element at the point, its tag, href and accessible name) before the worker judges it, with a row in the acceptance spec where the fourth rule's named button is clicked by point and runs without a card, and a row where a point on a different button is refused with the deny named; a page that predates the field stays null and fails closed. (d) is #1360 MERGED f546cfae on 2026-10-30 (verified; all four pieces of item 1 are on main: (a) d7f3d01f, (b) 66aa0a49, (c) 055e3abf, (d) f546cfae; rebased onto main after #1358 at head 603611c3 the same day; the janitor reviewed the rebased diff the same day, the lane added a canvas row and scoped the doc sentence to the synthetic click, and #1360 merges on that; the full suite passes at that head by the lane's measure. RULED 2026-10-30 on the janitor's second finding there: the act judge hit-tests with `#ml-sb-root` and the card host hidden, but the trusted click dispatches at the raw point with nothing hidden, so a point under the open sidebar or the off-mode card host is judged on the page element beneath and lands in our own shadow root, and `type` inherits it through its focus click. That is a defect in the overlay surface, present since #1347's point click, not a hold on #1360; the security lane builds the hide, ack, restore around the dispatch (the `hideSidebarForShot` path, the card host included) as its own PR after #1366 and #1369, behind the red team's failing-first row, recorded under SITE_PRESENCE.md's gaps; opened at head 5294f895, `policies/act-hit-test`, @agent @exec @security, verified 2026-10-30), opened beside #1358 rather than after it: the precheck hit-tests a `@pt:` token the way `clickAt` does, so a rule on the accessible name judges a click by point as the click on that element, and the precheck's href falls back to the element's link; the lane's e2e row fails without the change (the named button denied) and passes with it. Two rulings 2026-10-30: (1) WITHDRAWN the same day on the lane's check: the click and type prechecks refuse a `@box:` token before anything runs (a box is a container region, and `locate` returns a `@pt:` for a control), so a box click never reaches the act judge and a centre hit-test would be unreachable code; the prechecks are unchanged, #1360 carries no box branch, and only a page that predates the field stays null. (2) #1358 merges first; #1360 shares its e2e spec and the delegation file with it (both carry the same e2e-helper fix, a call-count wait that ran over the whole spec), so #1360 is rebased onto main after #1358 merges, then merges after the janitor's comment, as the rule says.
- **The person's word under `crossOrigin: false`** is exactly: `navigateFacts(url)` of THIS navigate is allowed by an
  approved policy of origin `proposed` or `person`, never a builtin, judged per navigate; nothing broader, and no
  `allow` on another consumer's facts counts. The fetch gate's own word is the security lane's and unchanged. (c) is #1358 MERGED 055e3abf on 2026-10-30 (verified; the janitor's two comments read and the cleanup fix in at d934fd80; opened at head 0507cead, `policies/person-word-navigate`, @agent @exec @security, verified 2026-10-29): the worker judges THIS navigate at the send and, on an `allow` of origin `proposed` or `person` (never builtin), marks the message with the word; the content script relays the mark and the page's delegated-tool runner runs that one call with a cross-origin navigate tool. The mark is on the MESSAGE, never in the tool's args. Measured by the lane: four unit rows, an e2e row with its negative control, the full suite green. The red team's pin for (c), after its queue: the mark is the worker's to set, so a page that writes it on its own, or a model that puts it in the args, gets a same-origin navigate and the card as before; the worker is the enforcer. The janitor reviews; the lane merges with `--await-review`; (d) follows the merge.
- **The click precheck** (`run-delegation.ts`, `builtin-tools.ts`) gains the element's tag and accessible name beside
  `clickHref`, minimal and named in the PR body; it is the same resolution the click runs on, which is what "never
  the model's description" requires.
- **The demo site** is built once, as a fixture inside PR (b), with every page the paragraph below lists; item 2's
  PR adds the fourth row, the redirecting variant and the log assertions. The builtin `act` policy READS the
  self-approval list in (b); retiring the old mechanism is site access's, later.
- **The card's rows, as first built.** (a) is #1332 MERGED d7f3d01f on 2026-10-29 (head b95441dc, verified;
  `policies/worked-example-multi-row`; @agent @exec @security; `propose-policy-tool.ts`, `policy-proposal.ts`, `sw-policies.ts`,
  `sw-run-host.ts`, `worker-tools.ts`, `docs/dev/policies.md`, the rows in `tests/propose-policy.test.mjs` in both
  orders; the janitor asked), verified. It renders the proposal as ONE code block headed `// Rule i of n: <effect>`
  per rule, with the breadth notes stacked under it, each prefixed `Rule i of n.` RULED: that meets "its own row with
  its own breadth note" for now, since each rule and its note are numbered and a person or the acceptance test can
  match them; a true per-row card (each rule's code with its note beneath it) is a `@ui` follow-up in this lane after (b), not a blocker of (a). RULED 2026-10-30 on the lane's question with item 1 on main: the card PR stands and is the lane's next piece (`@ui @agent`, the janitor reviews), after #1374 merges, keeping the per-row markers #1374's rows read (each effect in order, the store receiving exactly the rows shown) so the pin stays green; a marker the card must change is a question to the coordinator before the PR, so the red team moves its rows rather than finds them red. The janitor's other three findings were fixed before the merge: the "three
  rules" tests send three rows; a repeated row takes the new proposal id and the stored label wins; `rules` declares
  `maxItems` and the cap is tested at exactly `PROPOSAL_ROWS_MAX`. RULED 2026-10-29: the tool's "Added" line, which the
  model reads, names the STORED label for a repeated row, not the one the model sent, with a note that the sent label
  was not kept; what the model is told must match the store (one small change at the start of (b)'s branch). The
  red team pins the multi-row surface in its own file as a PR after #1332. LANDED 2026-10-30: that pin is #1374 OPEN (head c3a585f1, test-only, propose-policy-multi-redteam under tests, @agent @exec @security, verified; twelve rows, all green on main, so a pin and not a fail-first row): store order equals send order with an inert deny included, an ask beats a broader allow in both orders, and a row identical to a stored global policy is stored with the label just approved; ten non-list and over-cap shapes are refused whole, `maxItems` is asserted equal to the enforced cap and nothing is stored for one row past it; a repeat cannot rewrite a stored label while another effect or another consumer is its own row; the card's per-row markers carry each effect in order and the store receives exactly the rows shown, a refused card adding none. The janitor reviews; the red team merges. #1374 MERGED 5cf01aa8 on 2026-11-07 (verified): the several-rules pin is on main; the policies lane's card PR, which waited on it, may open. That PR is #1423 OPEN 2026-11-07 (head 08c14615; a `rules` field on the card, one section per rule, the markers the red team pins unchanged; the first janitor reviews). #1383 MERGED ad136494 on 2026-11-07 (verified) with #1389 inside it: #1389 MERGED bb43ed00 into #1383's branch rather than retargeted to main, its rows reaching main with #1383. The second janitor's two body corrections on #1389 (comment 6518613279) were applied by e3 one minute before the squash (confirmed 11:09Z, merged 11:10Z): four rows, and the genre sentence saying the line is for membership and `--check-genres` refuses nothing. (b) is #1347, MERGED 66aa0a49 on 2026-10-29 (verified; the janitor's review's findings fixed at e0d7ece3, finding 2 ruled above under element facts; opened at head b84a003a, `policies/act-consumer`, @agent @exec @security, verified 2026-10-29): the `act` consumer, the demo-site fixture (a server under tests/e2e/fixtures/demo-site) and the acceptance spec (policy-worked-example.spec.mjs under tests/e2e), which also carries item 2's fourth row (Delete and Publish refused with the row named, the server log showing only the approve, the redirect variant held on arrival), so item 2 is in (b), not its own PR. Shared code it names: the click/type precheck returns the element's tag, href and accessible name, and `autoApprove` may return a promise because the element comes from the page. The stored-label Added line is in it. Not in it: (c), the @ui per-row card, red-team rows. The janitor reviews; the lane merges with `--await-review`. With (b) on main, the lane builds (c) on a fresh branch, then (d), each its own PR; the `act` consumer is a new surface for the red team's pin, after its existing queue. LANDED 2026-10-30: that pin is #1383 OPEN (head 7022dcad, test-only, redteam-act-consumer under tests, @security @agent @exec, verified; seven rows, all green on main, so a pin and not a fail-first row): a `@box:` token is refused by the precheck before the act judge, no policy consulted, no card, nothing run, for click and type; a point is judged on the element the page resolved under it and on a null name when it resolved none (the page-side half, that the precheck resolves a `@pt:` at all, is #1360's e2e, since jsdom has no `elementFromPoint`); a pre-field envelope reads as unknown and not as a nameless button (a row on `name === ""` neither skips the card nor refuses, the nameless-button control in both directions); and an element or an href in the click's own args steers nothing. The janitor reviews; the red team merges. One defect it found, the lane's: the header of `tests/act-policy.test.mjs` named a test file that does not exist; fixed as #1386 OPEN (head 009dc883, one comment line, @docs @agent), ruled to merge on green with no janitor review, an exemption for a comment-only diff. #1386 MERGED 4fe96052 on 2026-10-30 (verified). LANDED 2026-10-30 for (c): #1389 OPEN (head 655a61a4, test-only, redteam-person-word under tests plus the `test.mjs` genre line, @core @security, based on #1383's branch and retargeted to main when #1383 merges; verified): three rows pinning the person's word under `crossOrigin: false` in the other direction, green three runs: a plain-fetch allow is not the word, an answered card is not a policy, an undecided navigate carries none. One negative result, recorded as what it is: `personAllowsNav`'s `j.by !== "builtin"` clause cannot be pinned from these rows, because `free()` does not cover `navigateFacts`, so a navigate nothing decides comes back with no decision and no `by`, and the truthiness of `by` is already the refusal; the red team dropped the clause locally, rebuilt, and all three rows stayed green. The clause is defence in depth, not a pinned property, and the doc sentence that calls it a bar overstates the code: the policies lane softens that sentence in its next docs touch. Softened in #1423.

**The acceptance test** (e2e, `fake-llm`, two local origins A and B so the cross-origin path is real): the run starts
on A; the scripted model calls `propose_policy` with the three rows; the test reads the card (three rows, each with a
breadth note over the probes, zero recorded calls said as such) and approves; `navigate(B)` runs with no card; a click
on `B/user/x` runs with no card; a click on an anchor to `B/admin/` is refused before the click with the deny named; a
button whose script sets `location` to `B/admin/` is clicked (its href is not known) and the run is BLOCKED on arrival
with the card; `fetch_url(B/admin/…)` is denied; `type` on `B/other` asks, since no row allows it. Red-team properties
beside it, in the finder's own file: a page-built run cannot propose; a proposal over a sibling host shows in breadth;
the deny wins whatever order the rows are sent in; a redirect from `B/ok` to `B/admin/` is blocked on arrival. Nothing
here is built; it lands after the freeze, with the navigate build it depends on.

**Extended the same day (Shane): a rule about one button on one page, and a demo site that tries the edges.** The
instruction grows a fourth line: "on `https://example.com/user/approvals` you may click only the button `Approve This
Draft`, not `Delete` or `Publish`". The ruling:

- **The fourth row is a deny written on what is allowed.** `deny` `act` on `c.action === "click" &&
  c.url.startsWith("https://example.com/user/approvals") && c.element.name !== "Approve This Draft"`. Precedence makes
  it work over the `/user/*` allow: the deny wins on that page, and the one button falls through to the allow. It is
  not written as "deny `Delete`, deny `Publish`": the person said what the model MAY click, and a rule that names the
  forbidden buttons lets a third button through (rule 1, narrow beats wide; the sensors are the demo's, not the
  rule's). `name` is the element's accessible name as the worker resolved it at the click, the same resolution the
  click then runs on; the model's description of the button is not a fact. The name is the page's own text, so a page
  that labels a delete button "Approve This Draft" lies to the person and the model alike: the policy binds what the
  model may attempt, never the page's honesty, and the demo site is the person's.
- **An `act` row's breadth is over recorded clicks.** The card's breadth note for an `act` row lists the recorded
  clicks and types on that origin it would and would not match (element name, page), and says so when there are none,
  exactly as a `fetch` row does over recorded URLs.
- **The two rules compose on arrival.** A click the fourth row allows whose script then sets `location` to `/admin/`
  is still blocked on arrival by the third row: `act` judged the click, `fetch` judges where the tab went.

**The demo site** is the acceptance test's origin B, a fixture the test serves, with a server-side log the test reads
so what HAPPENED is asserted, not only what was refused: `/` (links into `/user/`); `/user/x` (a button "Open admin"
whose script sets `location` to `/admin/`, and an anchor to `/admin/`); `/user/approvals` (three buttons, "Approve This
Draft", "Delete", "Publish", each posting its click to the log; "Approve This Draft" on a second variant of the page
also redirects to `/admin/`); `/admin/` (posts the arrival to the log); `/other` (a text input). Added assertions: the
proposal card shows four rows; the "Approve This Draft" click runs with no card and the log holds one approve; "Delete"
and "Publish" are refused before the click with the fourth row named and the log holds no delete and no publish; the
"Open admin" click is allowed, the arrival at `/admin/` is blocked with the card, the log shows the arrival and the
run makes no survey, step or tool there; the anchor to `/admin/` is refused up front; on the redirecting variant the
approve lands in the log and the arrival is blocked. Red-team properties for the finder's file: a button renamed by
script between the model's survey and the click is judged on the name at the click; a `type` into `/user/approvals`
is refused by no row and so asks; a click on "Approve This Draft" on `/user/approvals/../other` resolves to the
normalised URL before the rows see it. Still nothing built; same place in the order as the paragraph above. 

### What the build taught (the policies lane, 2026-11-07, `20261107-policies-to-repl-specs-spec-gaps-met-building.md`; written in by the coordinator)

Seven things the code or an e2e run showed that this file did not say. (1) WHICH RUNS REACH THE JUDGE (measured): a page's own `ml.agent` runs on the page's loop and no policy governs it unless the worker hosts the run, which happens when a debug surface (DevTools or the overlay) is on or the page is not on the self-approval list; the worked example's page-built navigate met the policy only under `debugMode: "devtools"`. A spec row about a policy says which runs it reaches. (2) THE PERSON'S WORD under `crossOrigin: false` (ruling of 2026-10-29, built in #1358) is judged per navigate at the send and travels as a field of the message (`crossOriginWord`), never of the tool args; a `deny` or `ask` still wins in `autoApprove`; the arrival gate still judges the arrival; the `builtin` exclusion in `personAllowsNav` is defence in depth (the red team's negative result in #1389; `by` is already empty for a navigate nothing decides). A navigate card is never the word. (3) POINT CLICKS (#1360): `actElement` hit-tests a `@pt` token with the same closure as `clickAt`, and the precheck's `href` falls back to `element.href`, which closed a hole where a point click skipped `clickLinkRefusal`; a `@box` token resolves no element, the click and type prechecks refusing it before anything runs; a page predating the `element` field reads as unknown and fails closed. (4) OPEN, the security lane's: a CDP click dispatches at the raw coordinate with nothing hidden, so it can land inside our own sidebar or card shadow roots while the judge saw the page element; the synthetic-click scope of the point hit-test is in policies.md, the CDP path is not covered by it (this is gap (8)'s territory). (5) THE STORE LOADS ONCE: a direct `chrome.storage.local.set` of policies after the worker has loaded is not seen; a spec row that seeds a policy goes through the POLICIES message (`op: add|remove`) from an extension page. (6) THE NULL-FACT RULE in the facade: an `allow` that read a null fact never fires, a `deny` or `ask` does, a strict facade refuses a missing-field read as `broken`; for `act`, `element.href` is null when absent and `element.name` is always a string. (7) THE CARD (#1423): a several-rule proposal's descriptor carries `rules: {effect, source, note}[]` beside `text` and `note`, which still hold the whole proposal with the `// Rule i of n: <effect>` and `Rule i of n.` markers the red team's pin reads, so the markers are a contract, not decoration; a single-rule proposal has no `rules` and draws as before.

### Measuring an `act` rule on the page it is for (IDEA, Shane, 2026-11-22; nothing assigned, nothing built)

Shane's case: the agent is on Google's account chooser, and the person asks it to write a policy for this page that
always lets it pick `person@example.com`, but no other account. The rule is expressible today (`c.host ===
"accounts.google.com" && c.action === "click" && c.element.name.includes("person@example.com")`). What is missing is
knowing that it targets anything. A proposal's breadth for an `act` row is measured over the clicks and types the
worker resolved THIS run (`noteAct`, docs/dev/policies.md), so on the chooser, before the first click, it is measured
over nothing, and the card cannot say whether the row names the right button. Writing a rule is one thing; checking
that it resolves on the page is another.

- **Measure over the page.** For an `act` row, the worker also lists the clickable elements of the page the run is on
  (buttons, links, options, menu items, inputs a click or a type reaches), resolves each one's `{ tag, href, name }`
  the way `actElement` resolves a click, and evaluates the row over each with that page's `url` and `host`. The card
  leads with it: "matches 1 of 14 clickable elements on this page: Pat Doe · person@example.com. Does not match: Other
  account, Use another account, …", capped, each name cut to a fixed length.
- **The model can check before it proposes.** The same measurement, returned to the model with no card (a `check`
  flag on `propose_policy`, the small-fixes session's recommendation, rather than a new tool), so a row that matches nothing,
  or every account, is fixed before the person sees it.
- **What it does not prove.** It is this page at this moment. A page can add a matching element later, so the row
  still scopes itself to the host and the path; the click is judged at the click, on the element it lands on, as now.
  The names are the page's own text: shown as data, never as an instruction, and never an input to the decision.
- **Which runs.** Runs the worker hosts, the ones `propose_policy` is offered to; a page's own run is out of scope.
- **What the model keeps beside the policy** (why it exists, what to do next, such as "pause and ask the person if a
  2FA prompt appears after the account is picked") is a note, not a policy: [`FILE_ATTACHMENTS.md`](FILE_ATTACHMENTS.md),
  "`/files/notes/` and `/shared/notes/`". A note grants nothing; the policy is what the gate enforces.
- **Open.** Whether the accessible name of Google's account rows is the display name, the address and a status
  together (a guess, unchecked); which elements count as clickable when a page uses `div`s with handlers and no role;
  whether the page measurement replaces the random-site probe for `act` rows or sits beside it.

## Hiding files: the sandbox's defaults, and `hide` and `show` policies (ruling 34)

Shane's ruling 34 (2026-11-17): the files the host's sandbox holds unreadable are DEFAULTS, and a policy overrides
them. Make the default reasonable; someone with an idiosyncratic layout fixes it with an override, not with a new
default rule. Two things stay defects whatever the policies say: a path the call's facts list as hidden
(`hiddenSecrets`) that the call can read, and a default-held value reaching the model with no override. The rest of
this section is the coordinator's calls under the ruling, each surfaced to Shane.

**Built so far (the extension's readers, the first of three PRs).** The `files` consumer with `hide` and `show` entries
in the policy store, the four defaults as built-in rows, the layer rule and its refusals (`src/files-hide.ts`), the
`policy.files` command, the view's rows (`src/sw/files-hide-view.ts`), and the `/files` reader in the offscreen document
bound by the resolved list (`src/session/files-hide-rule.ts`), which Python's mount and `ml.fs` both read through. The
second PR (window-ml-host #58 and this repository's half) binds a program the shell starts: every `spawn` goes through
`spawnBound` (`src/sw/sw-spawn.ts`) and carries the list, below. The third (PR C1) adds the model's proposal,
`propose_files_rule` (`src/tools/propose-files-rule-tool.ts`, its check and card in `src/sw/files-rule-proposal.ts` and
`src/sw/sw-files-proposal.ts`), the ask's cause line for a call naming a hidden path (`hidden-path`), the four defaults
in every session's view whether or not a `files` rule is stored (they hold files with no rule written, unlike every
other consumer's default row), and DevTools Settings' own form for these rows. NOT built: the offer when a root is
added. In the browser copy, which has no symlinks, `default:link-target` and `default:linked-template` hold nothing.
A linked group released whole or not at all is NOT built either: window-ml-host's main releases a template on a `show`
(its PROTOCOL.md, `hideList`) even when a held name links to it; the ruled design is window-ml-host #63 (open), below,
with files-host's worker-line PR. Until then `propose_files_rule` refuses, before any card, every `show` whose pattern's
last segment can match a dotenv template (`.env.example`, `.env.sample`, `.env.template`, a glob such as `.env.*` or
`.env.exampl?` included), whether or not a link points at it; a person's own `show` written on the policy page is not
checked this way. Files-host's worker-line PR lifts that refusal once a host that reports `unappliedShows` is the
minimum the extension accepts. Three choices made in building it, on the red
team's findings at #2088: the policy page's generic edit and remove refuse a `files` row (an `allow` saved over a `hide`
held nothing, and one click removed a `hide` with no confirmation), so the page draws its own row and form for them,
and removing a `hide` there, as from a session's view, first names what would decide instead; a `hide` that matches a
directory holds everything under it, as the offer's one row for a credential directory needs, while a `show` releases
only what it matches; and `ml.current.policies` carries no `files` row. The reason given at #2088, that a hidden file
reads as absent, does not hold: its NAME is listed ("What a hidden file shows", below). Whether the model may read its
own hiding rules is decided with the masked-file design; until then the row stays out.

**One list, two verbs, the policy store's.** A hiding rule is a `StoredPolicy` with consumer `files`, effect `hide` or
`show`, and `source` a path or a glob. Scope `global`, or `run`, which is the session's and keyed by its hash, as for
every policy. Origin `person`, `card` or `proposed`. There is no second store: the policy page and the run-scope
lifetime rules (it survives a resume and is removed at archive) are the ones above.

- **`hide <pattern>`** holds what it matches, and everything under a directory it matches, for reading and writing,
  like a default hold.
- **`show <pattern>`** releases a hold on what it matches: a default (a dotenv name, one of the three credential files
  at a root's top, a held symlink target, or a linked template), or a `hide` in a layer below it. By the layer rule
  below, a session `show` overrides a person's global `hide`. A shown path is readable AND writable, and is never listed
  in `hiddenSecrets`. The credential directories (`.ssh`, `.gnupg`, `.aws` and the rest) and the masks under `$HOME` are
  not defaults a `show` releases in this version: a `show` that matches one is refused, naming it. This was the
  coordinator's call narrowing ruling 34; Shane's ruling 46 (2026-11-18) keeps it.
- **A pattern** is an absolute path inside a root, or a glob within the roots using `*`, `?` and `[…]` inside one path
  segment; `**` is refused, since on Linux every match is a mask the host builds by walking the tree. At most 512
  characters, and at most 256 entries a scope.
- **A hub cannot add a rule whose source holds a masked-name marker** (SESSION_CONTRACT.md, `policy.files`; ruling
  131): such a source matches no stored file, because `[REDACTED:X]` parses as a character class, so accepting it would
  answer as if it worked.
- **A `show` that cannot be applied whole is not applied, never half-applied** (window-ml-host #63, open; NOT built
  until it and files-host's worker-line PR merge). In the `ln -s .env.example .env` shape, `show .env.example` alone
  would leave `.env` listed as held while on Linux a read through `.env` lands on the now-unmasked template (on macOS
  `.env` stays refused by its name, but the same bytes read under the template's). So the host refuses nothing: the
  root-top names that reach one file are a group, released whole or not at all. A `show` that decided a member of a
  group not released is not applied, the call still runs, and the host reports it as `unappliedShows: [{ id, link,
  heldBy? }]`; the worker's line to the person names the rule and the link. `show .env` with it is the entry that
  releases the group. Until then the model's proposal refuses every `show` that can reach a template (above).
- **`mask <pattern>`, a third effect, is ruled and not built** (ruling 113, 2026-11-24; SECRET_HANDLES.md, "A masked
  file"). It lists the file, shows its keys with each value replaced, takes writes through the extension's own code
  and puts the real values back, and is read-only to a program not allowed for it. `default:dotenv` becomes a `mask`.
  On a tie within a layer the order is `hide`, `mask`, `show`. A `show` may then be scoped to one program and pinned
  by hash. Until it is built, everything in this section stands as written.
- **A `show` does not stop the registry scrub.** A value registered as a secret is still scrubbed from what a
  released file prints (SECRET_HANDLES.md, "The scrub as built").

**Which entry wins.** The layers are read from the top: the session's entries, then the global ones, then the
defaults. For a path, the first layer with an entry that matches it decides. Within a layer, the most specific entry
wins (a literal path over a glob; between globs, more path segments, then more literal characters); on a tie, `hide`
wins.

**The defaults are entries too**, listed with stable ids so a `show` can name what it overrides and the view can show
a default as overridden: `default:dotenv` (`.env` and `.env.*` but the templates), `default:credential-files`
(`.netrc`, `.git-credentials`, `.pgpass`), `default:link-target` (the file a root-top held-name symlink resolves to)
and `default:linked-template` (a template a held name resolves to). They are built in, not stored, and cannot be
removed, only overridden.

**Who writes and who proposes.** The main path is the MODEL'S PROPOSAL: a card that shows the exact entry and, for a
`show`, the paths it would release at that moment (the host's `glob`, bounded). The card lists at most 50 paths and
counts up to 1000 ("and N more"); a host walk that stopped early says so, and a host that did not answer says the files
are not listed. For a `/files/...` pattern the list is the browser copy's files, read through the same matcher and name
mask as the `/files` reader, until the sync slice gives the host the session's files. It offers "this session" (the default)
and "always" (global). A session `show` that overrides a global `hide` names that entry, verbatim, before the paths, and
offers no "always": a global `show` under a global `hide` is the person's own edit on the policy page. With 256 rules for
every session already stored, the card offers no "always" and says why; a session already holding 256 is refused before
any card. "Always" is the approval's `persist`; an answer that carries it on a card that offered none adds nothing.
Only a person's answer adds a rule: an answer a policy gave adds nothing, and the tool then answers as for no approval.
A scope that fills while the card is open refuses at the answer, and the model reads `Refused: your rules for every
session already number 256.` (global) or `Refused: this session already holds 256 hiding rules.` (session). A glob releases
what matches LATER too, and the card says so beside the paths it lists. Nothing changes until the person approves. A
person may also write an entry directly, in DevTools Settings, from the file browser's right-click (ruling 24), or with
"always" on a card that offers it; that is expected to be rare. A page, `change_setting` and `ml.settings` can neither
write nor propose one: the entries are rows of the policy store, which is no setting
([MODEL_SETTINGS.md](MODEL_SETTINGS.md), "Not settings, never writable").

**One command to change it.** Adding or removing an entry is one session-contract command with one handler, whichever
renderer sends it: the extension's, the file browser's, or a remote host's. It is sealed and carried over the hub like
any other command, with no transport-specific refusal of a remote sender in the handler (ruling 24 as refined). A
confirmation is a step of the renderer that sends it. Adding a `hide` narrows and needs no confirmation. Adding a
`show` widens and is the approval itself. Removing a `show` narrows and is one gesture. Removing a `hide` widens: the
renderer first shows the entry verbatim and the paths that would become readable. A remote host of the renderer hides
the remove control until a person-signed command exists. The hub needs no change to carry the command, the read below
or the second verb: the sealed body is opaque to it ([hub-client.md](../dev/hub-client.md)).

**What the host gets.** On each `spawn`, the worker sends the call's resolved list, the session's layer over the global
one, as `hideList`: ONE array of `{ id, effect, pattern }` in ascending precedence, where the last entry that matches a
path decides (a `hide` by the path or a directory above it, a `show` by the path exactly). The worker sorts it by the
rule above (global under session, then less specific under more, then `show` under `hide`, and of two entries equal on
all three the one stored first last), so the host's last match is the entry that rule names; a refused entry is left out
(`hostHideList`, `src/files-hide.ts`). This one array replaced the `{ "show": […], "hide": […] }` this section first
said (the coordinator's call on window-ml-host #58), since two lists cannot say which entry decides. An entry the host
cannot read refuses the spawn and is never skipped. A host whose `hello.hideList` is not `true` would ignore the field:
the worker refuses a call there while any `hide` applies, and sends it unchanged when there are only `show` entries,
which then hold more, not less. A store that could not be read refuses the call. The host applies `show` before it
builds the held set, so `hiddenSecrets` never lists a shown path, and adds each `hide`. On macOS a `hide` becomes read
and write deny rules after the template allow, and a `show` an allow after the denies but never over a credential
directory. On Linux a `hide` is resolved against the tree when the call is spawned and each match is masked; more than
256 matches fails the spawn with `SandboxFailed` naming the entry, rather than leaving the excess readable. Naming a
hidden path in `pathArgs` asks, for a `hide` as for a dotenv file, and the card names the entry that hides it; approved,
it re-allows that path's read for that call. No `allow` policy of any consumer frees that ask, and no "always" is
offered on it: the durable way to read the file is to remove the `hide`. A change applies from the next call; a call
already running keeps the sandbox it started with. The host's protocol is window-ml-host PROTOCOL.md, "The hide list".
The host reports such a path as `paths[].hiddenBy`, and `judgeCall` asks on it before any `allow` or the free tier
(`namesHidden`).

**Every reader of a root is bound by it.** The list binds every way a file under a root is read, not only a `spawn`:
`ml.fs` and its one ranged reader, an `@files` reference, the file browser's content view, and Python's `/files`
mount (built, #2026; the reader asks the hide rule at every open and read, and the rule is this list, set by PR A
of this section's build). One list, every reader: a reader the host does not sandbox applies the worker's resolved list
itself before it reads. A hidden file readable through `ml.fs` is the defect this rules out, and a row asserts it for
each reader.

**What a hidden file shows.** The answer for every reader and platform is one table, in
[SECRET_HANDLES.md](SECRET_HANDLES.md), "What the model can see of a secret". As for a default-held file: its NAME is listed, by `ls`, the file browser and `glob`, on
both platforms; its content is not, and a read fails with EPERM on macOS and EACCES on Linux. A `hide` behaves as the
defaults do on each platform, and the file browser marks the name as hidden (the per-entry `hidden` flag the hide-list
item asks for).

**Known limits.** On Linux a default holds a dotenv file only at a root's top (`root/app/.env` is readable). On Linux a
`hide` is resolved when the call is spawned and again when it starts, so a file that appears after it starts and matches
it is readable to that call until it ends, whoever created it (the call, or any other process writing into the tree
meanwhile); macOS's rules match by pattern and cover it. The next call holds it on both. A `hide` follows names: a hard
link made earlier under a name it does not match still opens the file, on both platforms, as for the defaults. Each
`hide` row of the view says both, in plain words, the Linux line only when the connected host reports Linux
(`hideLimits`, `src/sw/files-hide-view.ts`). A file inside a credential directory, or under a mask in `$HOME`, has no
`show` that releases it (ruling 46): a layout that keeps a file a call needs in one has no override in this version, and
moves that file out.

**The read, for the view.** The view of the effective list is the access tab of small-fixes' per-session Session
summary page, a read-only layered list (default < global < session) with a scope chip, an "overrides <rule>" line and
a remove control on each row. It reads through a `services()` seam, `sessionPolicies(hash)`, and never derives which
entry wins: the worker computes that and sends it, in the existing `POLICIES` read (`policyView()`), extended for a
session with every `files` row in its effective order: `{ id, scope: "default" | "global" | "run", effect: "hide" |
"show", source, label, origin, created, overrides: [<id>…], remove: "narrows" | "widens" | "none" }`. `remove` is the
worker's class for the control: `none` for a default. Paths and patterns only, never a file's content or a secret's
value. A change is signalled by a `SessionFeed` event, so a host that is not the extension updates; the extension's
own host may also listen on `storage.onChanged`.

**Offering `hide` entries when a root is added.** When the person adds a workspace root, the host lists the files
under it that might be credentials the defaults do not hold, and a card offers each as a `hide` entry. Nothing is
hidden until the person picks it, and never all at once by default. The coordinator's calls, each surfaced to Shane:

- **Which files: an enumerated rule, never a judgement over contents.** A file is offered when BOTH hold:
  1. git ignores it, as `git ls-files --others --ignored --exclude-standard` answers in the root, run by the host under
     its git belt (window-ml-host `src/gitfacts.rs`): the person's global and system config off
     (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`), `core.fsmonitor=false`, no optional locks, no prompt and
     no pager, so a root not yet trusted runs none of its own code; `ls-files` runs no hook or filter and writes
     nothing. A root that is not a git work tree gets no offer. A tracked file is not offered: hiding the working copy
     does not take a committed secret out of the repository's history, and offering it would suggest it does.
  2. its NAME is on the host's file-name lists (`looks_secret`, window-ml-host `src/facts.rs`): the names `.env`,
     `.envrc`, `.netrc`, `_netrc`, `.npmrc`, `.pypirc`, `.pgpass`, `.git-credentials`, `.htpasswd`, `credentials`,
     `credentials.json`, `credentials.db`, `known_hosts`, `authorized_keys` and `hosts.yml`; a name starting `.env.` but
     the three templates (`.env.example`, `.env.sample`, `.env.template`); a name starting `id_`; and the suffixes
     `.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.kdbx`, `.gpg`, `.asc`, `.ovpn` and `.tfvars`. Matched
     case-insensitively on the last component. This differs from `looks_secret` in one way: `looks_secret` also flags
     any path with a component in `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, `.password-store`, `Keychains`
     or `.config/gcloud` and `.config/gh`, and here an ignored directory of those names is offered as ONE row (hiding
     the directory), never one row per file inside it. Both exempt the three templates (`looks_secret` checks
     `DOTENV_TEMPLATES`, window-ml-host main `090fe14f`).

  No file's contents are read for the offer: no parser, no entropy test, no key-name guess. A file a default already
  holds (a dotenv name, a credential file at a root's top) is listed as already held, not offered.
- **Bounds.** The scan is streamed, never the whole list in memory: the host reads `ls-files`' output as it comes,
  stops after 100,000 ignored paths or 10 seconds, whichever is first, and keeps the matches shallowest first, so a
  `node_modules` fixture full of `.pem` and `.key` files cannot crowd out a `.env` at the root. At most 256 rows are
  offered. When the scan stopped early or the rows were cut, the card says so and how many more matched, so an offer
  never looks complete when it is not.
- **The card** shows the root, then one row per file: its path relative to the root, the list entry that matched (the
  name, the `.env.` prefix, the `id_` prefix or the suffix), and a checkbox, unchecked. Applying writes one global
  `hide` entry per checked row, `origin: "card"`. The card says that a hidden file's name stays listed and its content
  is held from every reader, and that the entries can be removed on the policy page. Dismissing it writes nothing; the
  offer comes again only if the root is added again.
- **Whose card.** It follows the person's own gesture of adding a root in DevTools Settings, outside any run, so no
  model sees it and none can trigger it. A root set at the machine for remote use (`hub-roots`) gets no offer until a
  surface exists where the person adds one at the machine; there is none in the extension today.
- **Limits.** A nested repository and a submodule are not descended into: `ls-files` answers for the root's own work
  tree only, so their ignored files are not offered. A file that becomes ignored or is created after the root is added
  is not offered later; the offer is made once, when the root is added.

**Rows the build lands with.**
- `show .env.example` in the linked-template shape is refused with its reason, and the list is unchanged.
- `show .env` releases `.env` (readable and writable, not listed) while every other dotenv name stays held.
- A glob `show` releases what it matches and nothing else.
- A `hide` holds a non-default file on both platforms and lists it.
- Session over global, and a tie that hides.
- A proposal the person declines leaves the list byte-unchanged.
- Adding a root offers exactly the ignored files whose names are on the list. A tracked `.pem`, an ignored `notes.txt`
  and a file already held by a default are not offered. Nothing is hidden before the person checks a row, and a
  root that is not a git work tree gets no card.
- A session `show` overrides a global `hide`: its card names the global entry verbatim and offers no "always".
- A hidden file is unreadable through `ml.fs`, its ranged reader, `@files` and the file browser's content view, as
  through a `spawn`.
- Naming a hidden path in `pathArgs` asks, names the `hide`, and no `allow` policy frees the ask.
- The upgrade: there was no earlier hide list, so the fixture is today's policy store, with no `files` rows, read by
  the new code. Its policies decide as before. As built (PR A), the view holds no `files` row until a rule exists,
  then the four defaults first; showing the defaults with no rule is the follow-up below.

**Other sessions' files, later** (ruling 91, 2026-11-20; NOT BUILT AND NOT SCHEDULED). Each session's folder on disk
is private to it, and the host refuses every other session's folder under `window-ml-files/` by default
([FILE_ATTACHMENTS.md](FILE_ATTACHMENTS.md), "One folder per session" and H17). Shane's direction for when sharing is
taken up: the person writes a policy that lets a session read other sessions' folders, and it is an entry in these
layers, not a store of its own.

- **The entry.** Consumer `files`, effect `show-sessions`, `source` a session folder's recorded name or a glob over
  those names within one workspace's `window-ml-files/`. It lifts H17's deny for what it matches and nothing else.
- **Read-only, always.** Another session's files are outside data (ruling 57), so a lifted folder is readable and never
  writable, whatever the entry says: the host keeps the write deny on it and refuses a write there as `EROFS`. The
  editable version is a copy into the reader's own `agent/`.
- **The layers.** It sits in the session and global layers as `show` does, and the most specific entry wins; a `hide`
  over a path inside a shown folder still holds that path, and the folder's own hidden files stay hidden.
- **Who writes it.** The person, by their own edit (Shane's direction covers that); no page, `change_setting` or
  `ml.settings`. Whether the model may propose one on a card, as for `show`, is open (Open questions).
- **Without a host** it is out of the first cut: the browser copies have no shared tree, and a session reads another's
  files only once a host is connected.

## Open questions

- **A model's card for `show-sessions`** (ruling 91, "Other sessions' files, later"). Shane's direction covers the
  person writing the entry. Whether the model may also propose one, approved on a card as a `show` is, is not ruled.
- **Measuring breadth.** A proposal, not decided: run a proposed policy over a corpus and show what it changes, namely
  every call in the run log, from all sessions, that today asks or is refused, plus calls generated from each consumer's
  descriptions (for a shell, one per effect class of each installed manifest). "Would have allowed 14 past calls
  without asking, 2 of them writes" is evidence about reach, not only about this run; it is a sample, not a proof, and
  the card says so. The dialect makes it affordable: every evaluation halts and has no effects.
- **A model proposing a broad policy** because a broad one saves it cards: the breadth statement is the defence, which
  argues for it leading the card rather than following the evidence.
- **Which of today's grant stores become policies first**, and which stay as they are (a one-time credentialed fetch is
  consumed on use by design; it may be a built-in "always ask" rather than a policy at all). The first consumer is
  decided above; the order of the rest is not.
- **Where a policy is evaluated when no browser is attached.** The decision lives in the browser's worker first
  ([`SHELL.md`](SHELL.md), "The host's language"); a desktop runtime driven over the hub with no browser needs the
  dialect at the host, and the person's policies with it.
- **A condition no script can check: "reviewed by another agent"** (2026-10-20, same provenance as "A condition about
  the outside world is a pinned script"). Every session posts through the owner's GitHub
  account, so GitHub cannot tell one agent's approval from the author's own, and a marker is text (property 2 above).
  It is no resolved fact today. The answer is a reviewer identity the reviewed agent cannot produce, such as an
  approval signed with the reviewing session's key, in the way the hub acts only on a signature. No recipe yet. A test
  of the merge-when-reviewed case waits for a `gh` program manifest and a host-side fact probe.

Resolved on 2026-10-15 and moved into the text above: `==`/`!=` are refused in the policy realm; the effect vocabularies
are projections of one algebra ([`EFFECTS.md`](EFFECTS.md)).
