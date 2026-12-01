// files-rule-proposal.ts — what the worker checks of a `propose_files_rule` call before any card, and what that card says.

// The checks run before the person is shown anything: a proposal the worker would not add is told to the model and
// never drawn (POLICIES.md, "Hiding files", "Who writes and who proposes"). The card's words are built here, once, so
// every surface draws the same sentences and the stored step holds what the person read.

import type { FilesRuleCard } from "../contract";
import { globMatch, HIDE_ENTRIES_MAX, patternRefusal, patternsOverlap, resolveHidden, type HideEffect, type HideEntry } from "../files-hide";

/** The longest reason the card shows, in characters; a longer one is cut with an ellipsis. */
export const PROPOSAL_REASON_MAX = 200;

/** The most paths a show's card lists; up to {@link PROPOSAL_PATHS_COUNTED} are counted, for its "and N more". */
export const PROPOSAL_PATHS_SHOWN = 50;

/** The dotenv templates a proposal may not show: one a held name links to would release that name's content too. */
const TEMPLATE_NAMES = [".env.example", ".env.sample", ".env.template"];

/** A stored `files` rule as the check reads it. */
export interface HeldFilesRule { effect: string; source: string }

/** What the check needs of the store and the settings. */
export interface FilesProposalContext {
    /** The workspace roots ml.sh runs in (`shellRoots`). */
    roots: readonly string[];
    /** The session's own `files` rules. */
    session: readonly HeldFilesRule[];
    /** The person's `files` rules for every session. */
    global: readonly HeldFilesRule[];
}

/** A proposal the worker would put to the person. */
export interface FilesProposal {
    effect: HideEffect;
    pattern: string;
    /** The reason as the model wrote it; the card cuts and scrubs it. */
    reason: string;
}

/** Whether a pattern's last segment can match one of the dotenv templates, by the rule's own matcher. */
export function matchesTemplate(pattern: string): boolean {
    const last = pattern.slice(pattern.lastIndexOf("/") + 1);
    return TEMPLATE_NAMES.some((t) => globMatch(last, t));
}

/** The root a pattern is inside, by its leading literal segments: a `shellRoots` entry, or `/files` for the session's own files. */
export function rootOf(pattern: string, roots: readonly string[]): string | undefined {
    if (pattern === "/files" || pattern.startsWith("/files/")) return "/files";
    const under = roots.map((r) => r.replace(/\/+$/, "")).filter((r) => r !== "" && (pattern === r || pattern.startsWith(`${r}/`)));
    return under.sort((a, b) => b.length - a.length)[0];
}

/**
 * Check a `propose_files_rule` call as the worker would add it, before any card.
 * @param args the call's arguments, as the model sent them
 * @param ctx the roots and the rules already held
 * @returns the proposal, or the text the model reads instead of a card
 */
export function checkFilesProposal(args: Record<string, unknown>, ctx: FilesProposalContext): FilesProposal | { error: string } {
    const bad = (why: string) => ({ error: `Error: invalid arguments for "propose_files_rule": ${why}` });
    const { effect, pattern, reason } = args;
    if (effect !== "hide" && effect !== "show") return bad(`"effect" must be "hide" or "show".`);
    if (typeof pattern !== "string") return bad(`"pattern" must be a string.`);
    if (typeof reason !== "string" || reason.trim() === "") return bad(`"reason" must be a non-empty string.`);
    const why = patternRefusal(pattern, effect);
    if (why) return { error: `Refused: ${why}.` };
    if (effect === "show" && matchesTemplate(pattern))
        return { error: "Refused: a show cannot release a dotenv template (.env.example, .env.sample, .env.template): one a held name links to would release that name's content too." };
    if (rootOf(pattern, ctx.roots) === undefined) return { error: "Refused: the pattern is not inside a workspace root." };
    const same = (r: HeldFilesRule) => r.effect === effect && r.source === pattern;
    if (ctx.session.some(same)) return { error: `Not added: this session already holds "${effect} ${pattern}".` };
    if (ctx.global.some(same)) return { error: `Not added: a rule for every session already holds "${effect} ${pattern}".` };
    if (ctx.session.length >= HIDE_ENTRIES_MAX) return { error: `Refused: this session already holds ${HIDE_ENTRIES_MAX} hiding rules.` };
    return { effect, pattern, reason };
}

/**
 * The reason as the card draws it: one line, cut to {@link PROPOSAL_REASON_MAX} characters with an ellipsis. The scrub is
 * the caller's (the model's: the card is stored with the session), applied before the cut so a cut cannot split a value it would have caught.
 * @param reason the reason, already scrubbed
 */
export function cardReason(reason: string): string {
    const line = reason.replace(/\s+/g, " ").trim();
    const chars = Array.from(line);
    return chars.length <= PROPOSAL_REASON_MAX ? line : `${chars.slice(0, PROPOSAL_REASON_MAX - 1).join("")}…`;
}

/** The files a show's pattern matches now, as the card lists them: paths relative to the root, at most {@link PROPOSAL_PATHS_SHOWN}. */
export type FilesPreview =
    | { paths: string[]; more: number; stopped: boolean }
    | { unanswered: true };

/**
 * The words of a proposal's card.
 * @param p the checked proposal
 * @param o the reason as drawn, the person's global hide a session show overrides (verbatim), whether the global
 *  layer is full, and for a show, what it matches now
 */
export function filesRuleCard(p: FilesProposal, o: { reason: string; overrides?: string; globalFull: boolean; preview?: FilesPreview }): FilesRuleCard {
    const before: string[] = [];
    const after: string[] = [];
    let paths: string[] | undefined;
    if (o.overrides !== undefined) before.push(`This overrides your rule for every session: ${o.overrides}`, "Only for this session. Your rule for every session is changed on the policy page.");
    else if (o.globalFull) before.push(`Only for this session: your rules for every session already number ${HIDE_ENTRIES_MAX}.`);
    if (p.effect === "show") {
        const pv = o.preview ?? { unanswered: true as const };
        if ("unanswered" in pv) after.push("The host did not answer, so the files it matches now are not listed.");
        else if (pv.paths.length === 0) after.push("No file matches now.");
        else {
            before.push("Files it matches now:");
            paths = pv.paths;
            if (pv.more > 0) after.push(`and ${pv.more} more`);
            if (pv.stopped) after.push("The list stopped early; more files may match.");
        }
        if (/[*?[]/.test(p.pattern)) after.push("A pattern also releases files that match later.");
        after.push("The model's shell commands, scripts and Python can read and change released files. A value registered as a secret is still scrubbed from what they print.",
            "Everything else in these files, the model can read.");
    } else after.push("Hidden files keep their names listed; their content is held from every reader, from the next call.");
    return {
        type: "files-rule", effect: p.effect,
        title: p.effect === "show" ? "Show files to the model?" : "Hide files from the model?",
        reason: `The model says: "${o.reason}"`,
        rule: `${p.effect} ${p.pattern}`,
        before, ...(paths ? { paths } : {}), after,
        always: o.overrides === undefined && !o.globalFull,
    };
}

/** Is `v` a proposal card as {@link filesRuleCard} builds it. */
export function isFilesRuleCard(v: unknown): v is FilesRuleCard {
    return !!v && typeof v === "object" && (v as { type?: unknown }).type === "files-rule";
}

/**
 * The person's global `hide` a session show of this pattern would override, named verbatim (`hide <pattern>`): one
 * that could match a path the show matches, or a directory above one (a `hide` holds what is under a directory it
 * matches). Undefined when there is none.
 * @param pattern the show's pattern
 * @param global the person's global `files` rules
 */
export function overriddenGlobalHide(pattern: string, global: readonly HeldFilesRule[]): string | undefined {
    const segs = pattern.split("/");
    const hit = global.find((h) => h.effect === "hide" && h.source.split("/").length <= segs.length
        && patternsOverlap(h.source, segs.slice(0, h.source.split("/").length).join("/")));
    return hit ? `hide ${hit.source}` : undefined;
}

/** One entry of a session-files listing, as the walk reads it: the name shown (masked), the stored name, and its kind. */
export interface ListedFile { name: string; realName?: string; kind: "file" | "dir" }

/** How the walk lists one directory of the session's files (session-relative path, as `files.list` takes it). */
export type ListDir = (path: string) => Promise<ListedFile[] | null>;

/** The most directory entries the walk reads before it stops, as the host's glob does. */
const WALK_ENTRIES_MAX = 20_000;

/** The most matches a preview counts: past it the card says the list stopped early, as it does for the host's glob. */
export const PROPOSAL_PATHS_COUNTED = 1000;

/**
 * A preview from every match found, in order: the first {@link PROPOSAL_PATHS_SHOWN}, how many more, and whether the
 * search stopped before it had them all.
 */
export function previewOf(matches: readonly string[], truncated: boolean): FilesPreview {
    const more = Math.max(0, matches.length - PROPOSAL_PATHS_SHOWN);
    return { paths: matches.slice(0, PROPOSAL_PATHS_SHOWN), more, stopped: truncated };
}

/**
 * What a `/files/...` show matches now, from the session's own listing: each path the reader would release for this rule
 * alone (`resolveHidden`, the reader's own decision over the stored name), named as the listing shows it (masked).
 * @param pattern the show's pattern, under `/files/`
 * @param list how to list one directory
 * @returns the preview, or `unanswered` when a listing failed
 */
export async function previewSessionFiles(pattern: string, list: ListDir): Promise<FilesPreview> {
    const segs = pattern.split("/").slice(2);   // "", "files", then the segments under /files
    if (segs.length === 0) return previewOf([], false);
    const rule: HideEntry[] = [{ id: "proposal", effect: "show", source: pattern, layer: "session" }];
    const found: string[] = [];
    let read = 0;
    let truncated = false;
    // false: a listing failed. A cap reached sets `truncated` and ends the walk.
    const walk = async (depth: number, shown: string, real: string): Promise<boolean> => {
        const entries = await list(shown);
        if (entries === null) return false;
        for (const e of entries) {
            if (truncated) return true;
            if (++read > WALK_ENTRIES_MAX) { truncated = true; return true; }
            const realName = e.realName ?? e.name;
            if (!globMatch(segs[depth], realName)) continue;
            const s = shown ? `${shown}/${e.name}` : e.name;
            const r = real ? `${real}/${realName}` : realName;
            if (depth === segs.length - 1) {
                if (resolveHidden(`/files/${r}`, rule).by !== "proposal") continue;
                if (found.length >= PROPOSAL_PATHS_COUNTED) { truncated = true; return true; }
                found.push(s);
            } else if (e.kind === "dir" && !(await walk(depth + 1, s, r))) return false;
        }
        return true;
    };
    if (!(await walk(0, "", ""))) return { unanswered: true };
    return previewOf(found, truncated);
}

/**
 * A root pattern as the host's `glob` takes it: the root as `cwd`, and the rest with a literal path's metacharacters
 * escaped (the host reads `\x` as `x`).
 * @param pattern the show's pattern
 * @param root the root it is inside
 */
export function hostGlobArgs(pattern: string, root: string): { cwd: string; pattern: string } {
    const rest = pattern.slice(root.length + 1);
    const literal = !/[*?[]/.test(rest);
    return { cwd: root, pattern: literal ? rest.replace(/[\\*?[\]]/g, (c) => `\\${c}`) : rest };
}
