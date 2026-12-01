// sw-files-proposal.ts — the worker's side of `propose_files_rule`: the check before any card, the card's preview, the person's answer and the outcome the tool reports.

// The rule stored is the one the card showed, at the scope the person picked, and only through `addFilesRule`, the one
// write path the `policy.files` command uses too (POLICIES.md, "One command to change it").

import { getConfig } from "./sw-llm";
import { globalPolicies, runPolicies } from "./sw-policies";
import { addFilesRule } from "./sw-files-hide";
import { listSessionFiles } from "./sw-files-list";
import { withShell } from "./sw-shell";
import { recordRunLog } from "./sw-run-log";
import { HIDE_ENTRIES_MAX } from "../files-hide";
import { checkFilesProposal, filesRuleCard, hostGlobArgs, overriddenGlobalHide, previewOf, previewSessionFiles, rootOf, cardReason, PROPOSAL_PATHS_COUNTED,
    type FilesPreview, type FilesProposal, type ListedFile } from "./files-rule-proposal";
import type { FilesRuleCard } from "../contract";
import type { FilesRuleOutcome } from "../tools/propose-files-rule-tool";

/** The workspace roots the check reads: the settings' own, as ml.sh is offered from them. */
async function roots(): Promise<string[]> {
    const cfg = await getConfig();
    return (cfg.shellRoots ?? []).map((r) => String(r).trim()).filter(Boolean);
}

const filesOf = (list: { consumer: string; effect: string; source: string }[]) => list.filter((p) => p.consumer === "files");

/**
 * Check a proposal as the worker would add it, against the store as it is now.
 * @param runId the run (its session's rules are the session layer)
 * @param args the model's arguments
 */
export async function checkFilesRuleProposal(runId: string, args: Record<string, unknown>): Promise<FilesProposal | { error: string }> {
    return checkFilesProposal(args, { roots: await roots(), session: filesOf(runPolicies(runId)), global: filesOf(globalPolicies()) });
}

/** Every entry of one directory of the session's files, page by page; null when the listing failed. */
async function listAll(runId: string, path: string): Promise<ListedFile[] | null> {
    const out: ListedFile[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 100; pages++) {
        let r;
        try { r = await listSessionFiles(runId, path, { ...(cursor !== undefined ? { cursor } : {}), detail: true }); }
        catch { return null; }
        if ("fail" in r) return r.fail === "not-found" ? out : null;
        for (const e of r.ok.entries) out.push({ name: e.name, ...(e.realName !== undefined ? { realName: e.realName } : {}), kind: e.kind });
        if (r.ok.next === undefined) return out;
        cursor = r.ok.next;
    }
    return out;
}

/**
 * What a show matches now: the session's own listing for a `/files/...` pattern, the host's `glob` in its root for any
 * other. A host that does not answer gives `unanswered`.
 */
async function previewOfShow(runId: string, pattern: string, root: string): Promise<FilesPreview> {
    if (root === "/files") return previewSessionFiles(pattern, (path) => listAll(runId, path));
    try {
        return await withShell(async (h) => {
            const g = await h.client.glob({ ...hostGlobArgs(pattern, root), limit: PROPOSAL_PATHS_COUNTED });
            return previewOf(g.matches, g.truncated);
        });
    } catch { return { unanswered: true }; }
}

/**
 * The card for a checked proposal, as the worker freezes it: what the person reads, and whether "Always" is offered.
 * @param runId the run
 * @param p the checked proposal
 * @param scrub the scrub the reason goes through before it is cut: the model's, since the card is stored with the session
 *  and reaches every surface, so neither a registered value nor the backend's own key is drawn
 */
export async function filesRuleCardFor(runId: string, p: FilesProposal, scrub: (text: string) => Promise<string>): Promise<FilesRuleCard> {
    const global = filesOf(globalPolicies());
    const overrides = p.effect === "show" ? overriddenGlobalHide(p.pattern, global) : undefined;
    const root = rootOf(p.pattern, await roots())!;
    return filesRuleCard(p, {
        reason: cardReason(await scrub(p.reason)),
        ...(overrides !== undefined ? { overrides } : {}),
        globalFull: global.length >= HIDE_ENTRIES_MAX,
        ...(p.effect === "show" ? { preview: await previewOfShow(runId, p.pattern, root) } : {}),
    });
}

/** The outcome each answered card leaves for its tool's run, by run and rule: set on the answer, read once. */
const outcomes = new Map<string, FilesRuleOutcome>();   // state: plumbing — one card's answer, taken by the call it answered
const outcomeKey = (runId: string, effect: unknown, pattern: unknown): string => `${runId}\u0000${String(effect)}\u0000${String(pattern)}`;

/**
 * Store the rule a card showed, on the person's yes: at the session, or for every session when they picked "Always"
 * and the card offered it. An "Always" on a card that offered none stores nothing, and the model reads a denial. A scope
 * that filled while the card was showing refuses, naming the scope.
 * @param runId the run
 * @param card the card as the worker froze it
 * @param p the proposal it showed
 * @param always the person picked "Always" (the decision's `persist`)
 */
export function approveFilesRule(runId: string, card: FilesRuleCard, p: FilesProposal, always: boolean): void {
    const k = outcomeKey(runId, p.effect, p.pattern);
    if (always && !card.always) { outcomes.delete(k); return; }
    const scope = always ? "global" as const : "session" as const;
    const r = addFilesRule(runId, { effect: p.effect, source: p.pattern, scope, origin: "proposed" });
    if ("refused" in r) {
        const full = scope === "global" ? `Refused: your rules for every session already number ${HIDE_ENTRIES_MAX}.` : `Refused: this session already holds ${HIDE_ENTRIES_MAX} hiding rules.`;
        outcomes.set(k, { error: /already holds/.test(r.refused) ? full : `Refused: ${r.refused}.` });
        return;
    }
    recordRunLog(runId, { subsystem: "policy", kind: "added", reason: `${p.effect} ${p.pattern}`, detail: { policy: r.id, effect: p.effect, tool: "propose_files_rule", scope } });
    outcomes.set(k, { effect: p.effect, pattern: p.pattern, scope });
}

/**
 * The outcome of this call's card, once; undefined when the person did not approve it.
 * @param runId the run
 * @param args the model's arguments
 */
export function filesRuleOutcome(runId: string, args: Record<string, unknown>): FilesRuleOutcome | undefined {
    const k = outcomeKey(runId, args.effect, args.pattern);
    const o = outcomes.get(k);
    outcomes.delete(k);
    return o;
}
