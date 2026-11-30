// propose-files-rule-tool.ts — the `propose_files_rule` tool: the model asks the person to hide or show files under a workspace root.

// It never adds a rule itself. The call is always gated; the worker refuses what it would not add before any card
// (files-rule-proposal.ts, sw-files-proposal.ts), shows the person the rule and, for a show, the files it matches now, and adds the rule
// only when the person approves, at the scope they picked (sw-run-host.ts, the gate's resolve). By the time this
// tool's own `run` is reached, the decision is made: it only reports it. Offered to a run the WORKER built, and only
// where ml.sh is offered (sw-run-start.ts); a page's start never carries it (`pageStartPayload`).

import type { MlTool } from "../contract/contract-agent";
import type { defineTool } from "../ml/ml-tool-factories";
import { PROPOSAL_REASON_MAX } from "../sw/files-rule-proposal";

/** What the person's answer did, as the gate's resolve recorded it: the rule stored and its scope, or why nothing was. */
export type FilesRuleOutcome = { effect: "hide" | "show"; pattern: string; scope: "session" | "global" } | { error: string };

/** What the tool needs of the worker. Absent: the descriptor alone, whose run refuses (only the worker runs it). */
export interface ProposeFilesRuleDeps {
    /** The outcome of this call's card, read once; undefined when the person did not approve it. */
    outcome(args: Record<string, unknown>): FilesRuleOutcome | undefined;
}

/**
 * Build `propose_files_rule`.
 * @param define the tool factory
 * @param deps the person's answer, as the worker recorded it; absent for the descriptor a run's assembly lists
 * @returns the tool, always gated
 */
export function proposeFilesRuleTool(define: typeof defineTool, deps?: ProposeFilesRuleDeps): MlTool {
    return define({
        name: "propose_files_rule",
        summary: "Asks the person to hide files under a workspace root from every reader, or to show files the sandbox holds.",
        description: "Ask the person to hide matching files under a workspace root (no reader gets their content; their names stay listed) " +
            "or to show held ones (a .env file, a credential file, a file a hide rule holds) so ml.sh, ml.fs and Python can read and write them. " +
            "The person sees the rule and, for show, the files it matches now, and picks this session or always. " +
            "Propose show only for a file the task needs. Files inside .ssh, .aws, .gnupg and the other credential directories cannot be shown.",
        parameters: {
            type: "object",
            properties: {
                effect: { type: "string", enum: ["hide", "show"] },
                pattern: { type: "string", description: "An absolute path inside a root or under /files/, or a glob with * ? [...] within one path segment (no **), e.g. /Users/me/proj/.env.local." },
                reason: { type: "string", description: `One short sentence the person reads, at most ${PROPOSAL_REASON_MAX} characters: why the task needs it.` },
            },
            required: ["effect", "pattern", "reason"],
        },
        requiresApproval: true,
        run: async (args: Record<string, unknown>) => {
            if (!deps) return "Error: propose_files_rule runs only in a run the extension started for you.";
            const c = deps.outcome(args);
            if (!c) return "Not added: the person did not approve it. Matching files stay as they were.";
            if ("error" in c) return c.error;
            const where = c.scope === "global" ? "for every session" : "for this session";
            return c.effect === "show"
                ? `Added ${where}: show "${c.pattern}". From the next call, matching files are readable and writable; a value registered as a secret is still scrubbed from output.`
                : `Added ${where}: hide "${c.pattern}". From the next call, no reader gets the content of matching files; their names stay listed.`;
        },
    });
}
