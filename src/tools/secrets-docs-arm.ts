// secrets-docs-arm.ts — the "Secrets" section of agent_api_docs and the count line's pointer to it, built ONLY into a
// bench variant (`--define __SECRETS_DOCS__='"search"'` or `'"pointer"'`) for the three-arm secrets sweep
// (tests/e2e/bench/specs/secrets-arms.bench.ts). The shipped build is `none`: no section, no pointer, agent_api_docs
// as it was. The text is tests/e2e/bench/secrets-arm-texts.md byte for byte (small-fixes, accepted by the coordinator
// 2026-12-03 with two edits); tests/secrets-docs-arm.test.mjs holds the two equal.

declare const __SECRETS_DOCS__: string | undefined;

/** Which arm this build is: `none` (what ships), `search` (the section, found by its gloss or a search), `pointer` (the
 *  section, and the count line names the call that returns it). */
export const SECRETS_DOCS_ARM: "none" | "search" | "pointer" =
    typeof __SECRETS_DOCS__ === "string" && (__SECRETS_DOCS__ === "search" || __SECRETS_DOCS__ === "pointer") ? __SECRETS_DOCS__ : "none";

/** The section's line in agent_api_docs's default view. */
export const SECRETS_GLOSS = "what a redaction mark or an RDCT fake means, and writing one back";

/** What the count line's bracket gains in the `pointer` arm, after the names. */
export const SECRETS_POINTER = "; what this means: agent_api_docs({search: \"Secrets\"})";

/** The section's text, as agent_api_docs returns it in the `search` and `pointer` arms. */
export function secretsSection(): string {
    return [
        "## Secrets",
        "The person registers secrets in Settings (`settings/extension/advanced/secrets`). A registered value never reaches you. What stands in its place:",
        "- `[REDACTED:NAME]`: the value registered as NAME. A tool result that had one ends with a count line such as `[2 secrets redacted (A, B)]`. A message from the person can carry it too.",
        "- `[REDACTED]` with no name: the same, in a request or an error a page started.",
        "- `[a GitHub token]`: a GitHub token, registered or not.",
        "- `RDCT` and letters and digits: a fake of the same length, in what code reads (files under /files through Python's mount or `ml.fs`, `ml.table`, `ml.dereference`, stored tables, the strings `ml.*` members answer). One value has one fake for the whole session. A run of `*` is part of a hidden value too.",
        "- `EACCES: '<path>' is hidden`: `.env`, `.env.*` and files a hide rule names are listed with `hidden: true` and cannot be read through /files. The person can release one with a show rule.",
        "Do not guess a value, rebuild it, or ask the person to paste it: a pasted value is cut the same way.",
        "Writing one back. A `[REDACTED:NAME]` or a fake is restored only when written to a file under /files that already holds that value, by a Python cell (at the file's close) or by renaming a file onto it. The k-th mark or fake of a name gets that name's k-th value in the file as it was, so keep same-name values in their order. Written anywhere else, it stays text. `ml.fs` cannot write yet. A program run through `ml.sh` is never restored: to change a file it reads that showed a mark or fake, edit it in place (`sed`, a patch, the program's own config command), never rewrite it whole from what you read, which puts the mark over the value.",
        "`gh` through `ml.sh` gets the person's GitHub token from the process host where it holds one; that call always asks them.",
        "If you see what looks like a credential that was not cut (a key, a token, a password), do not repeat it in your answer, in tool arguments or in a file beyond what the task needs. Tell the person you saw it and where (the file, the page, the key name), without quoting it; that if this was not intended, they should consider rotating it; and that registering it in [Secrets](window-ml:settings/extension/advanced/secrets) cuts it from then on."
    ].join("\n");
}

/** The section in this build: its body, or empty (the default view drops an empty section) in the `none` arm. */
export const secretsSectionInBuild = (): string => (SECRETS_DOCS_ARM === "none" ? "" : secretsSection());

/**
 * A tool result's count line (`redactedNote`), with the pointer inside its bracket in the `pointer` arm when the run's
 * toolset has agent_api_docs; unchanged otherwise, and empty stays empty. The toolset is the run's own (the tools the
 * model is offered), so a run without agent_api_docs is never pointed at a tool it cannot call.
 * @param note `\n[1 secret redacted (NAME)]`, or empty
 * @param toolset the tools the run offers the model
 */
export function withSecretsPointer(note: string, toolset: readonly { name: string }[], arm: string = SECRETS_DOCS_ARM): string {
    if (arm !== "pointer" || !toolset.some((t) => t.name === "agent_api_docs") || !note.endsWith("]")) return note;
    return `${note.slice(0, -1)}${SECRETS_POINTER}]`;
}
