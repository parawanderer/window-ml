// propose-policy-tool.ts — the `propose_policy` tool: the model asks the person for a run policy over fetch_url, act or change_setting.

// It never adds one itself. The call is always gated; the worker checks it, measures its breadth and leads the card with
// that (policy-proposal.ts), and adds the policy only when the person approves (sw-run-host.ts, the gate's resolve). By
// the time this tool's own `run` is reached, the decision is made: it only reports it. Offered to a run the WORKER
// built alone (sw-run-start.ts); a page's start never carries it (`pageStartPayload`).

import type { MlTool } from "../contract/contract-agent";
import type { defineTool } from "../ml/ml-tool-factories";
import { PROPOSAL_ROWS_MAX } from "../sw/policy-valid";

/** What the tool needs of the worker. Absent: the descriptor alone, whose run refuses (only the worker runs it). */
export interface ProposePolicyDeps {
    /** The checked rows, in the order sent, or the error the model reads. */
    check(args: Record<string, unknown>): { proposals: { consumer: string; effect: string; source: string; label: string }[] } | { error: string };
    /** The stored label of the run's policy that is this exact rule (the person approved it), or undefined when it holds none.
     *  A rule the run already held keeps the label it was stored under, not the one sent now. */
    added(p: { consumer: string; effect: string; source: string }): string | undefined;
}

/**
 * Build `propose_policy`.
 * @param define the tool factory
 * @param deps the worker's check and store; absent for the descriptor a run's assembly lists
 * @returns the tool, always gated
 */
export function proposePolicyTool(define: typeof defineTool, deps?: ProposePolicyDeps): MlTool {
    return define({
        name: "propose_policy",
        summary: "Asks the person for a rule that answers matching fetch_url, click and type calls of this run without a card.",
        description: "Ask the person to let matching fetch_url calls (consumer \"act\": clicks and types; \"setting\": change_setting) go without asking (allow), be refused (deny), or always be put to them (ask). " +
            "They see your code and what it matches. Keep an allow narrow, e.g. one host. " +
            "Several rules go in `rules`; a deny beats an allow.",
        parameters: {
            type: "object",
            properties: {
                effect: { type: "string", enum: ["allow", "deny", "ask"] },
                when: {
                    type: "string",
                    description: "A read-only JS predicate over the call, e.g. (c) => c.host === \"docs.python.org\". " +
                        "Fields: url, host, method, credentials, rendered, interactive (a navigate). Act: url, host, action, element.tag, element.href, element.name. Setting: key, from, to, class, widens. " +
                        "Write `(c) => <expression>`, or a block of `const`s and `for (const x of xs) if (…) return …;` ending in one `return`. Operators: `===`/`!==`, `<`/`>`/`<=`/`>=`, `&&`/`||`/`!`, `?:`. Reads: `.length`, `.includes`/`.startsWith`/`.endsWith`, `.some`/`.every((x) => …)`, `/re/.test(x)`, `new Set([…]).has`. No `let`, helper functions, `try`, `typeof` or `+`. `const` lists may also come before the arrow.",
                },
                label: { type: "string", description: "One short sentence the person reads, e.g. \"Read docs.python.org\"." },
                rules: {
                    type: "array",
                    maxItems: PROPOSAL_ROWS_MAX,
                    description: "Instead of effect, when and label.",
                    items: {
                        type: "object",
                        properties: { consumer: { type: "string", enum: ["fetch", "act", "setting"] }, effect: { type: "string", enum: ["allow", "deny", "ask"] }, when: { type: "string" }, label: { type: "string" } },
                        required: ["effect", "when", "label"],
                    },
                },
            },
            required: [],
        },
        requiresApproval: true,
        run: async (args: Record<string, unknown>) => {
            if (!deps) return "Error: propose_policy runs only in a run the extension started for you.";
            const r = deps.check(args);
            if ("error" in r) return r.error;
            const rows = r.proposals;
            const stored = rows.map((q) => deps.added(q));
            if (stored.some((l) => l === undefined)) return "Not added: the person did not approve it. Matching calls still ask.";
            // What the person was told and what the store holds must agree: a repeated rule keeps its first label.
            const kept = rows.map((q, i) => (stored[i] === q.label ? "" : ` (the run already held the rule "${stored[i]}", so "${q.label}" was not kept)`));
            if (rows.length > 1) return `Added for this run: ${rows.map((q, i) => `${q.effect} "${stored[i]}"${kept[i]}`).join("; ")}. A deny beats an allow.`;
            const q = rows[0];
            const what = q.consumer === "act" ? "click and type calls" : q.consumer === "setting" ? "change_setting calls" : "fetch_url calls";
            const done = q.consumer === "act" ? "made" : q.consumer === "setting" ? "made for ordinary settings (a guarded one still asks)" : "fetched";
            return `Added for this run: "${stored[0]}"${kept[0]}. ${q.effect === "ask" ? `Matching ${what} now always ask the person.` : `Matching ${what} are now ${q.effect === "allow" ? done : "refused"} without asking.`}`;
        },
    });
}
