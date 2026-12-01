// files-rule-card-view.tsx — propose_files_rule's card: the rule, the model's reason, for a show the files it matches now.

// Every sentence on it was built by the worker (sw/files-rule-proposal.ts); only the reason and the paths are text the
// model or a folder chose. Each is drawn as a text node with a control, bidi or invisible character replaced by U+FFFD
// and listed beside it (`shownText`), so a file name with a newline or a right-to-left mark cannot pose as another.

import type { RenderDescriptor } from "../../contract/contract-render";
import { shownText } from "../../python/pkg-card";

type FilesRuleCard = Extract<RenderDescriptor, { type: "files-rule" }>;

/** One line of text with its hidden characters replaced, and those characters listed beside it. */
function Shown({ cls, text }: { cls: string; text: string }) {
    const s = shownText(text);
    return <span class={cls}>{s.text}{s.hidden.length ? <span class="pkg-escaped">{s.hidden.join(" ")}</span> : null}</span>;
}

/**
 * propose_files_rule's card: what it asks, the model's reason, the rule verbatim, and for a show the files it matches now
 * and what releasing them gives the model. Whether "Always" is offered is the answer row's (`ApprovalRow`'s `filesRule`).
 * @group card
 * @gallery {"d": {"type": "files-rule", "effect": "show", "title": "Show files to the model?", "reason": "The model says: \"The task configures the dev server, whose port is in .env.local.\"", "rule": "show /Users/me/proj/.env.local", "before": ["Files it matches now:"], "paths": [".env.local"], "after": ["The model's shell commands, scripts and Python can read and change released files. A value registered as a secret is still scrubbed from what they print.", "Everything else in these files, the model can read."], "always": true}}
 */
export function FilesRuleCardRender({ d }: { d: FilesRuleCard }) {
    return (
        <div class="frcard" data-effect={d.effect}>
            <div class="frcard-head">{d.title}</div>
            <div class="frcard-reason"><Shown cls="frcard-reason-text" text={d.reason} /></div>
            <pre class="frcard-rule"><Shown cls="frcard-rule-text" text={d.rule} /></pre>
            {d.before.map((t) => <div class="frcard-line" key={t}>{t}</div>)}
            {d.paths?.length ? <ul class="frcard-paths">{d.paths.map((p, i) => <li key={i}><Shown cls="frcard-path" text={p} /></li>)}</ul> : null}
            {d.after.map((t) => <div class="frcard-line" key={t}>{t}</div>)}
        </div>
    );
}

/** The answer a files-rule card offers beyond "This session": whether "Always" is drawn. Undefined for any other card. */
export function filesRuleAnswers(d: unknown): { always: boolean } | undefined {
    return typeof d === "object" && d !== null && (d as { type?: unknown }).type === "files-rule" ? { always: (d as { always?: unknown }).always === true } : undefined;
}
