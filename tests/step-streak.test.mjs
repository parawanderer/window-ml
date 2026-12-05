// step-streak.test.mjs — folding a run of the same tool in the reading view. Every clause of the rule is here,
// because each one is a thing the fold must NOT swallow: a gate, something the model said, a tool change, or a
// streak that is still being added to.
"use strict";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { groupOwns, rowsSeen, foldStreaks, splitTrailingThinking, MOVE_THINKING_MIN_TOKENS, streakFacts, holdsSeq, foldedInView, groupedInView, FOLD_SEEN_MS, STREAK_MIN, STREAK_MIN_ALL } from "../src/sidebar/transcript/step-streak.tsx";
import { JUST_ARRIVED_MS } from "../src/sidebar/transcript/just-arrived.ts";

/** One turn with a single tool call, which is the shape a streak is made of. */
const turn = (step, tool, over = {}) => ({ step, localStep: step, tools: [{ step, seq: step, tool, ...over }] });
/** A step whose collapsed row SHOWS something — the thing that keeps it out of a fold. */
const says = (step, tool, text = "3 fare cards") => turn(step, tool, { result: text });
const kinds = (out) => out.map((x) => ("kind" in x ? `${x.tool}×${x.turns.length}` : x.tools[0]?.tool ?? "·"));

// --- what folds, and what a fold must never swallow ---

test("three or more adjacent turns of one tool fold; two do not", () => {
    assert.deepEqual(kinds(foldStreaks([turn(1, "exec"), turn(2, "exec"), turn(3, "exec")])), ["exec×3"]);
    assert.deepEqual(kinds(foldStreaks([turn(1, "exec"), turn(2, "exec")])), ["exec", "exec"]);
    assert.equal(STREAK_MIN, 3, "two is a pair, not a pattern");
});

test("a different tool breaks the run, because that is a change of activity", () => {
    const out = foldStreaks([turn(1, "exec"), turn(2, "exec"), turn(3, "exec"), turn(4, "look"), turn(5, "exec"), turn(6, "exec"), turn(7, "exec")]);
    assert.deepEqual(kinds(out), ["exec×3", "look", "exec×3"]);
});

test("PROSE stays visible, and what the turn CALLED folds with its neighbours", () => {
    const out = foldStreaks([turn(1, "exec"), { ...turn(2, "exec"), thought: "the cards are in a list" }, turn(3, "exec"), turn(4, "exec")]);
    assert.deepEqual(kinds(out), ["exec", "·", "exec×3"], "the remark is its own item, and its call joins the two after it");
    assert.equal(out[1].thought, "the cards are in a list");
    assert.deepEqual(out[1].tools, [], "the prose half carries no calls");
    assert.equal(out[2].turns[0].half, "tools", "the call that came with the remark leads the group");
});

test("a turn whose calls did NOT fold is put back together: one turn, prose and calls", () => {
    const t = { ...turn(2, "exec"), thought: "the cards are in a list", reasoning: "hm" };
    const out = foldStreaks([turn(1, "look"), t, turn(3, "look")]);
    assert.equal(out.length, 3);
    assert.equal(out[1].half, undefined, "no half-marker left on a turn nothing grouped");
    assert.deepEqual(out[1], t);
});

test("THINKING does not break it — that is the other half of what is being folded away", () => {
    const out = foldStreaks([turn(1, "exec"), { ...turn(2, "exec"), reasoning: "let me try the other selector" }, turn(3, "exec")]);
    assert.deepEqual(kinds(out), ["exec×3"]);
});

test("A GATE IS NEVER HIDDEN, under any circumstance", () => {
    const out = foldStreaks([turn(1, "exec"), turn(2, "exec", { pending: true, awaitingApproval: true }), turn(3, "exec"), turn(4, "exec")]);
    assert.deepEqual(kinds(out), ["exec", "exec", "exec", "exec"]);
});

test("a turn that batched two tools is not a member: the fold is about rows that say one thing", () => {
    const two = { step: 2, localStep: 2, tools: [{ step: 2, seq: 2, tool: "exec" }, { step: 2, seq: 3, tool: "exec" }] };
    const out = foldStreaks([turn(1, "exec"), two, turn(3, "exec"), turn(4, "exec")]);
    assert.equal(out.filter((x) => "kind" in x).length, 0, "nothing folded: the batched turn cannot join, and it splits the rest below three");
    assert.equal(out.length, 4);
});

// --- when it folds: after the streak has ended, never while it is growing ---

test("a LIVE run does not fold its tail — you are watching that", () => {
    const steps = [turn(1, "exec"), turn(2, "exec"), turn(3, "exec")];
    assert.deepEqual(kinds(foldStreaks(steps, { live: true })), ["exec", "exec", "exec"]);
    assert.deepEqual(kinds(foldStreaks(steps, { live: false })), ["exec×3"]);
});

test("…but a live run folds a streak that something follows, because that one has ended", () => {
    const out = foldStreaks([turn(1, "exec"), turn(2, "exec"), turn(3, "exec"), turn(4, "look")], { live: true });
    assert.deepEqual(kinds(out), ["exec×3", "look"]);
});

test("the turns are kept whole, so expanding draws exactly what would have been there", () => {
    const [s] = foldStreaks([turn(1, "exec"), turn(2, "exec"), turn(3, "exec")]);
    assert.deepEqual(s.turns.map((t) => t.step), [1, 2, 3]);
    assert.equal(s.step, 1, "it sits where its first turn did, so the run's order is unchanged");
});

// --- what the folded row says, which is what the rows it replaced could not ---

test("the facts are the failures and the time — `exec × 8` alone is the same nothing, compressed", () => {
    const [s] = foldStreaks([
        turn(1, "exec", { result: "3", toolMs: 1000 }),
        turn(2, "exec", { result: "Error: no active agent run", toolMs: 500 }),
        turn(3, "exec", { result: "Denied", toolMs: 500 }),
    ]);
    assert.deepEqual(streakFacts(s), { failed: 2, ms: 2000, calls: 3, pending: false });
});

test("a time is claimed only when something reported one", () => {
    const [s] = foldStreaks([turn(1, "exec"), turn(2, "exec"), turn(3, "exec")]);
    assert.deepEqual(streakFacts(s), { failed: 0, ms: null, calls: 3, pending: false });
});

// --- a jump must be able to reach a step inside a folded one ---

test("a streak knows whether it holds the step a jump is reaching for", () => {
    // What the component does with this is make itself STICKILY open — `revealSeq` clears itself about a second
    // later, so reading it directly would fold the streak again right after it opened. That wiring is the same
    // shape a step and the HUD's per-task block already use; the RULE is here, because a citation landing inside a
    // folded streak and doing nothing would be a new way to break what `scrollToStepSeq` exists to prevent.
    const [s] = foldStreaks([turn(1, "exec"), turn(2, "exec"), turn(3, "exec")]);
    assert.equal(holdsSeq(s, 2), true);
    assert.equal(holdsSeq(s, 9), false);
    assert.equal(holdsSeq(s, null), false, "nothing is being revealed");
    assert.equal(holdsSeq(s, undefined), false);
    assert.equal(holdsSeq(s, 0), false, "a falsy seq is still a seq, and this one is not in it");
});

// --- the clause the rule really turns on: a row that says something is not noise ---

test("a result does NOT keep a row out — the reading view hides the preview, so every row says only its name", () => {
    // `html[data-focus] .astep-preview { display: none }`. Gating on the preview's text would test something the
    // reader cannot see, and would have spared exactly the rows the complaint was about.
    assert.deepEqual(kinds(foldStreaks([says(1, "exec"), says(2, "exec"), says(3, "exec")])), ["exec×3"]);
});

test("a step that REVISES another never folds: the diff header is the only place that is said", () => {
    // Three `python_exec` calls each revising the last — which is a real run in this repo's own tests. Folding
    // them would hide what changed, and would make the step somebody was reading vanish on entering calm.
    const revise = (step) => turn(step, "python_exec", { renderIn: { type: "python-in", mode: "script", code: "x", revision: { ref: "@tool:a1b2c3d", tool: "python_exec", seq: step - 1 } } });
    const out = foldStreaks([turn(1, "python_exec"), revise(2), revise(3)]);
    assert.equal(out.filter((x) => "kind" in x).length, 0);
});

// --- a fold the reader WATCHED happen, told apart from history drawn for the first time ---
// The two make the same component and want opposite things: one has to collapse (or a block of the transcript
// vanishes between frames and you go looking for it), and the other must not (or opening an old session plays a
// page of animations about rows the reader never saw).

/** A streak whose last call landed `ago` ms before `now`, its first `spread` ms before that. */
const streakAt = (ago, now = 1_000_000, spread = 3000) => ({
    kind: "streak", tool: "exec", step: 1,
    turns: [{ step: 1, localStep: 1, tools: [{ step: 1, seq: 1, tool: "exec", ts: now - ago - spread }] }, turn(2, "exec"),
        { step: 3, localStep: 3, tools: [{ step: 3, seq: 3, tool: "exec", ts: now - ago }] }],
});

test("a streak whose calls landed a moment ago collapses; an old one is simply folded already", () => {
    const now = 1_000_000;
    assert.equal(foldedInView(streakAt(200, now), now), true, "a fold the reader just watched");
    assert.equal(foldedInView(streakAt(JUST_ARRIVED_MS + 1, now), now), false, "past the window: history");
    assert.equal(foldedInView(streakAt(5 * 60_000, now), now), false, "and a run from this morning, certainly");
});

test("rows that were up for a moment fold without the collapse: two calls in one turn are a flicker, not a motion", () => {
    const now = 1_000_000;
    // Both calls of one turn landed 40 ms apart and the group formed 80 ms later: the first row was never really seen.
    assert.equal(foldedInView(streakAt(80, now, 40), now), false);
    // …while a first call the reader watched run for a second and a half still collapses.
    assert.equal(foldedInView(streakAt(80, now, 1500), now), true);
    // The boundary is the earliest row's time on screen, not the gap between calls.
    assert.equal(foldedInView(streakAt(300, now, FOLD_SEEN_MS - 300), now), true);
    assert.equal(foldedInView(streakAt(300, now, FOLD_SEEN_MS - 301), now), false);
});

test("the run having ENDED is not a reason to snap — that is the fold most certain to be watched", () => {
    // The tail folds precisely BECAUSE the run finished, so gating this on "is the run still live" would have
    // excluded the one case a reader is guaranteed to be looking at. Only the clock decides.
    const now = 1_000_000;
    assert.equal(foldedInView(streakAt(50, now), now), true);
});

test("a stamp from a clock running fast is read as history, not as the future", () => {
    // A remote runtime's `ts` can be minutes ahead of this device. A negative age is not "a moment ago", and the
    // safe way to be wrong is one missing animation rather than a whole transcript moving at once.
    const now = 1_000_000;
    assert.equal(foldedInView(streakAt(-60_000, now), now), false);
});

test("an unstamped streak is treated as history, so nothing animates on a guess", () => {
    // ts is optional on a step; without one there is no evidence the reader saw this happen.
    assert.equal(foldedInView({ kind: "streak", tool: "exec", step: 1, turns: [turn(1, "exec")] }, 1_000_000), false);
});

// --- the OTHER grouping motion: a group that never had rows to collapse ---
// `foldedInView` is the collapse. The pair below is the case the eye actually reports as "they were suddenly one
// thing": the component mounts ALREADY folded (a "group all" pair, or two calls inside FOLD_SEEN_MS). Those still
// have to say they were grouped, which is what the head's own entrance is for.

test("a group that formed too fast to have rows to collapse is the form-in case, not the collapse case", () => {
    const now = 1_000_000;
    // Both calls landed moments apart: watched, but never two separate rows to shrink.
    assert.equal(foldedInView(streakAt(80, now, 40), now), false);
    assert.equal(groupedInView(streakAt(80, now, 40), now), true);
    // A fold the reader watched collapse is NOT the form-in case — the collapse already describes it.
    assert.equal(foldedInView(streakAt(200, now, 1500), now), true);
    assert.equal(groupedInView(streakAt(200, now, 1500), now), false);
});

test("history is neither motion: a transcript opened later is already a group and must simply be one", () => {
    const now = 1_000_000;
    assert.equal(groupedInView(streakAt(5 * 60_000, now), now), false);
    assert.equal(groupedInView(streakAt(-60_000, now), now), false, "a clock running fast is history, same as the fold rule");
    assert.equal(groupedInView({ kind: "streak", tool: "exec", step: 1, turns: [turn(1, "exec")] }, now), false, "unstamped");
});

// --- "group all tool calls": the reader has answered every argument the ordinary rule makes ---
// The rule above is conservative because it is GUESSING at what a reader can tell apart. This one is not guessing:
// it was asked for. So the clauses that protect a legible row go, and only the two that are not about legibility
// stay — a gate is a decision waiting on a human, and prose is what the model said.

/** A turn holding SEVERAL tool calls: one model call that decided on more than one. */
const multi = (step, tools) => ({ step, localStep: step, tools: tools.map((tool, i) => ({ step, seq: step * 10 + i, tool })) });
const all = (groups) => foldStreaks(groups, { all: true });

test("group-all folds a mixed run the ordinary rule would leave alone, and names every tool in it", () => {
    const out = all([turn(1, "exec"), turn(2, "look"), turn(3, "python_exec"), turn(4, "exec")]);
    assert.equal(out.length, 1);
    assert.deepEqual(out[0].tools, ["exec", "look", "python_exec"], "distinct, in the order they first appear");
    assert.equal(streakFacts(out[0]).calls, 4);
    // …and the ordinary rule still refuses it, which is the whole reason the toggle exists.
    assert.equal(foldStreaks([turn(1, "exec"), turn(2, "look"), turn(3, "python_exec"), turn(4, "exec")]).filter(x => "kind" in x).length, 0);
});

test("one lone step is not a group; ONE turn with several calls is", () => {
    // Shane's two cases, and they are the same question asked of CALLS rather than of turns.
    assert.deepEqual(kinds(all([turn(1, "exec"), { step: 2, localStep: 2, tools: [], thought: "Now the hard part." }])), ["exec", "·"]);
    const packed = all([multi(1, ["exec", "exec", "look"])]);
    assert.equal(packed.length, 1, "one turn, three calls — that is a group");
    assert.equal(streakFacts(packed[0]).calls, 3, "counted in calls, not in turns");
    assert.equal(STREAK_MIN_ALL, 2);
});

test("a PENDING APPROVAL is the one call group-all still refuses to hide", () => {
    const gated = turn(3, "fetch_url", { pending: true, awaitingApproval: true });
    const out = all([turn(1, "exec"), turn(2, "exec"), gated, turn(4, "exec"), turn(5, "look")]);
    assert.deepEqual(kinds(out), ["exec×2", "fetch_url", "exec×2"], "the gate stands between two groups");
});

test("a nested ask still WAITING is a decision too: a step already past its own gate is not folded over it", () => {
    // The sequence that was seen: the exec's own gate is answered, the step runs, and the `ml.sh` call it makes raises
    // an ask of its own. That step is no longer `awaitingApproval`, so only its `asks` say a person is needed, and a
    // group that folded it closed the card the person had to answer.
    const asking = (step, state) => turn(step, "exec", { pending: state === "pending", asks: [{ id: `a${step}`, kind: "sh", state, raisedAt: 0, facts: {} }] });
    const around = (mid) => [turn(1, "exec"), turn(2, "exec"), mid, turn(4, "exec"), turn(5, "exec")];
    assert.deepEqual(kinds(all(around(asking(3, "pending")))), ["exec×2", "exec", "exec×2"], "group-all leaves the waiting step standing between two groups");
    assert.deepEqual(kinds(foldStreaks(around(asking(3, "pending")))), ["exec", "exec", "exec", "exec", "exec"], "the ordinary rule does not fold across it either");
    assert.deepEqual(kinds(foldStreaks([turn(1, "exec"), turn(2, "exec"), turn(3, "exec"), asking(4, "pending"), turn(5, "exec")])), ["exec×3", "exec", "exec"], "nor does a streak take it as a member");
    // …and once it is answered it is ordinary work again.
    assert.deepEqual(kinds(all(around(asking(3, "allowed")))), ["exec×5"]);
    assert.deepEqual(kinds(all(around(asking(3, "denied")))), ["exec×5"]);
});

test("a gate ALREADY ANSWERED is ordinary work again and folds with the rest", () => {
    // The refusal is about a decision WAITING on a human, not about the tool or about it having needed approval.
    const done = turn(3, "fetch_url", { approval: "user", result: "ok" });
    assert.deepEqual(kinds(all([turn(1, "exec"), turn(2, "exec"), done])), ["exec×3"]);
});

test("group-all still never swallows what the model SAID — it folds the calls around it", () => {
    // Prose is the thing the reading view exists to show; a transcript of nothing but folded rows is not a win.
    const out = all([turn(1, "exec"), turn(2, "exec"), turn(3, "exec", { }), { step: 4, localStep: 4, tools: [], thought: "Rebuilding it from the cards." }, turn(5, "look"), turn(6, "look")]);
    assert.deepEqual(kinds(out), ["exec×3", "·", "look×2"]);
});

test("group-all: a turn that spoke AND called folds its calls into the group below, leaving the remark above", () => {
    // The screenshot that prompted this: "I'll take a look at this page" + pageInfo + look, then seven more calls.
    const opener = { step: 1, localStep: 1, thought: "I'll take a look at what's on this page.", tools: [{ step: 1, seq: 1, tool: "pageInfo" }, { step: 1, seq: 2, tool: "look" }] };
    const out = all([opener, turn(2, "exec"), turn(3, "exec"), turn(4, "dereference")]);
    assert.deepEqual(kinds(out), ["·", "pageInfo×4"]);
    assert.equal(out[0].thought, opener.thought);
    assert.equal(streakFacts(out[1]).calls, 5, "the two calls of the opening turn are counted with the rest");
});

test("a gate on the call of a turn that spoke is still never hidden", () => {
    const gated = { step: 2, localStep: 2, thought: "Checking.", tools: [{ step: 2, seq: 2, tool: "fetch_url", pending: true, awaitingApproval: true }] };
    const out = all([turn(1, "exec"), turn(3, "exec"), gated]);
    assert.ok(out.every(x => !("kind" in x) || x.turns.every(t => !t.tools.some(st => st.awaitingApproval))));
});

test("group-all folds a live tail, because otherwise the toggle does nothing while a run is going", () => {
    // The ordinary rule holds a growing streak open — rows collapsing out from under a reader is motion at the
    // worst moment. Here the group exists from the second call and every later one joins a row already closed,
    // so there is nothing left to collapse under anyone.
    const out = foldStreaks([turn(1, "exec"), turn(2, "look"), turn(3, "exec")], { all: true, live: true });
    assert.deepEqual(kinds(out), ["exec×3"]);
    assert.deepEqual(kinds(foldStreaks([turn(1, "exec"), turn(2, "exec"), turn(3, "exec")], { live: true })), ["exec", "exec", "exec"]);
});

test("a revision folds under group-all, where the ordinary rule keeps its header", () => {
    const revise = (step) => turn(step, "python_exec", { renderIn: { type: "python-in", code: "x", revision: { ref: "@tool:a1b2c3d", tool: "python_exec", seq: step - 1 } } });
    assert.deepEqual(kinds(all([turn(1, "python_exec"), revise(2), revise(3)])), ["python_exec×3"]);
});

test("a jump reaches a step inside a group, including one in a multi-call turn", () => {
    // A citation that silently does nothing is the failure `reveal` exists to prevent, and a group is a new way to
    // build one. `holdsSeq` is what makes the group open itself, so it has to see every call, not the first of each.
    const [g] = all([multi(1, ["exec", "look"]), turn(2, "exec")]);
    assert.equal(holdsSeq(g, 11), true, "the SECOND call of a turn that made two");
    assert.equal(holdsSeq(g, 2), true);
    assert.equal(holdsSeq(g, 99), false);
});

// --- a fold may not span a boundary: what is interleaved by POSITION must stay where it happened ---
// Answers (a run's cap seam among them) and the reader's own messages are placed into the transcript by step
// position AFTER the fold is computed. A streak that merged across one left that item rendering below the whole
// block — a "stopped at its step cap" seam under the seven steps it sat in the middle of, which says the opposite
// of what happened. A demo caught it; a finished transcript shows a plausible-looking order.

test("a run of the same tool does not fold across an answer sitting inside it", () => {
    const seven = [1, 2, 3, 4, 5, 6, 7].map((n) => turn(n, "fetch_url"));
    assert.deepEqual(kinds(foldStreaks(seven)), ["fetch_url×7"], "with nothing between them, one streak");
    // An answer after turn 4 (`atStep: 4` → it renders at 4.5) splits it in two.
    assert.deepEqual(kinds(foldStreaks(seven, { breaks: [4] })), ["fetch_url×4", "fetch_url×3"]);
});

test("group-all breaks at a boundary too, for the same reason", () => {
    const mixed = [turn(1, "exec"), turn(2, "look"), turn(3, "exec"), turn(4, "python_exec")];
    assert.equal(foldStreaks(mixed, { all: true }).length, 1);
    assert.deepEqual(kinds(foldStreaks(mixed, { all: true, breaks: [2] })), ["exec×2", "exec×2"],
        "two groups, and the answer between them has somewhere to go");
});

test("a mid-run message from the reader is a boundary as much as an answer is", () => {
    // A steer is the one thing in a transcript that is NOT the run talking; burying it under a folded block of
    // what came before it is the same failure in another costume.
    const out = foldStreaks([turn(1, "exec"), turn(2, "exec"), turn(3, "exec"), turn(4, "exec")], { breaks: [1] });
    assert.deepEqual(kinds(out), ["exec", "exec×3"]);
});

test("a boundary past the end, or before the start, changes nothing", () => {
    const three = [turn(1, "exec"), turn(2, "exec"), turn(3, "exec")];
    assert.deepEqual(kinds(foldStreaks(three, { breaks: [9] })), ["exec×3"]);
    assert.deepEqual(kinds(foldStreaks(three, { breaks: [0] })), ["exec×3"]);
});

// --- which members' motion the group speaks for ---

test("a group speaks for the members it was opened with; a call that joins an open group arrives on its own", () => {
    // Snapshotted while the group is shut (and at mount, which covers a refold: it mounts OPEN with every row in it).
    const known = new Set([1, 2, 3]);
    assert.equal(groupOwns(known, 2), true, "a row the refold collapses, or the click opens, does not slide in again");
    assert.equal(groupOwns(known, 4), false, "a call landing while the group is open slides in like any call");
});

test("a refold collapses the rows that were on screen, not the call that caused it", () => {
    const now = 100_000;
    const at = (step, ts) => ({ step, localStep: step, tools: [{ step, seq: step, tool: "exec", ts }] });
    const seen = at(1, now - FOLD_SEEN_MS - 500), justNow = at(2, now - 40), unstamped = at(3, undefined);
    assert.deepEqual(rowsSeen([seen, justNow], now).map((t) => t.step), [1],
        "the new call was never a row to the reader: drawn into the collapse, the group's first frame was a row taller than the one before");
    assert.deepEqual(rowsSeen([seen, at(4, now - FOLD_SEEN_MS)], now).map((t) => t.step), [1, 4], "on screen exactly long enough counts");
    assert.deepEqual(rowsSeen([unstamped], now), [], "no stamp is no evidence it was seen");
});

// --- a step replacing a live call continues it ---

test("a step landing just after a live call is drawn takes its height over; one with none on screen does not", async () => {
    const { noteLiveCall, liveHandoff, HANDOFF_MS } = await import("../src/sidebar/transcript/just-arrived.ts");
    noteLiveCall(180, 1000);
    assert.equal(liveHandoff(1000 + HANDOFF_MS - 1), 180);
    assert.equal(liveHandoff(1000 + HANDOFF_MS), null);
});

// --- the head stays on one line; the tool list is what is cut ---

test("a long tool list is what truncates: every other part of the head is kept whole on one line", () => {
    const css = readFileSync(new URL("../src/chat/chat.css", import.meta.url), "utf8");
    assert.match(css, /\.astreak-head > :not\(\.astreak-tools\)\s*\{[^}]*flex:\s*none;[^}]*white-space:\s*nowrap/, "count, failures and time never shrink or wrap");
    assert.match(css, /\.astreak-tools\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;[^}]*min-width:\s*0/s, "the list gives way, with an ellipsis");
    const src = readFileSync(new URL("../src/sidebar/transcript/step-streak.tsx", import.meta.url), "utf8");
    assert.match(src, /astreak-tools" \{\.\.\.cursorTipPlain\(s\.tools\.join\(", "\), \{ delayMs: \d+, onlyIf: \(el\) => el\.scrollWidth > el\.clientWidth/, "the whole list on hover, only when it was cut");
});

// --- the failure count is the dev view's alone ---

test("the calm view hides the folded streak's failure count and the dev view keeps it", () => {
    const css = readFileSync(new URL("../src/chat/chat.css", import.meta.url), "utf8");
    assert.match(css, /\.chat\.calm \.astreak-bad\s*\{\s*display:\s*none;\s*\}/, "calm: no red counter on the folded row");
    assert.doesNotMatch(css, /(^|\n)\.astreak-bad\s*\{[^}]*display:\s*none/, "the base rule (the dev view) still draws it");
    const src = readFileSync(new URL("../src/sidebar/transcript/step-streak.tsx", import.meta.url), "utf8");
    assert.match(src, /\{failed \? <span class="astreak-bad">\{failed\} failed<\/span> : null\}/, "the element is still rendered, so the dev view has it");
});

// --- the thinking after a group's last call comes out, in front of the answer ---

const think = (step, tokens, text = "x".repeat(tokens * 4)) => ({ step, localStep: step, tools: [], reasoning: text, reasoningTokens: tokens });
const names = (ts) => ts.map(t => t.step);

test("trailing thinking moves out when a final answer follows; the default threshold is 20 tokens", () => {
    assert.equal(MOVE_THINKING_MIN_TOKENS, 20);
    const turns = [think(1, 100), turn(2, "exec"), think(3, 50), turn(4, "exec"), think(5, 66)];
    const { kept, moved } = splitTrailingThinking(turns, true);
    assert.deepEqual(names(kept), [1, 2, 3, 4]);
    assert.deepEqual(names(moved), [5]);
});

test("no final answer (stopped, failed, running): everything stays inside", () => {
    const turns = [turn(1, "exec"), turn(2, "exec"), think(3, 66)];
    const { kept, moved } = splitTrailingThinking(turns, false);
    assert.equal(kept.length, 3);
    assert.equal(moved.length, 0);
});

test("an empty or very short block does not move; thinking between calls stays", () => {
    for (const t of [think(3, 19), think(3, 0, ""), { ...think(3, 40), reasoning: "  " }]) {
        const turns = [turn(1, "exec"), turn(2, "exec"), t];
        assert.equal(splitTrailingThinking(turns, true).moved.length, 0);
    }
    assert.equal(splitTrailingThinking([turn(1, "exec"), think(2, 90), turn(3, "exec")], true).moved.length, 0);
    assert.deepEqual(names(splitTrailingThinking([turn(1, "exec"), turn(2, "exec"), think(3, 20)], true).moved), [3], "20 is enough");
});

test("the tokens are estimated from the text when the turn carries no count", () => {
    const t = { step: 3, localStep: 3, tools: [], reasoning: "y".repeat(200) };
    assert.deepEqual(names(splitTrailingThinking([turn(1, "exec"), turn(2, "exec"), t], true).moved), [3]);
});

test("foldStreaks: the lifted thinking follows the group, only in front of a final answer", () => {
    const run = [turn(1, "exec"), turn(2, "look"), think(3, 66)];
    const out = foldStreaks(run, { all: true, finals: [3] });
    assert.equal(out.length, 2);
    assert.equal(out[0].turns.length, 2);
    assert.equal(out[1].step, 3);
    assert.equal(out[1].reasoning.length, 264);
    const no = foldStreaks(run, { all: true, finals: [] });
    assert.equal(no.length, 1);
    assert.equal(no[0].turns.length, 3);
    // a streak the answer does not directly follow (a turn sits between) keeps its thinking, and so does one a reader's message follows
    const between = [...run, { step: 4, localStep: 4, thought: "so", tools: [] }];
    assert.equal(foldStreaks(between, { all: true, finals: [9], breaks: [9] })[0].turns.length, 3);
    assert.equal(foldStreaks(run, { all: true, finals: [9], breaks: [3, 9] })[0].turns.length, 3);
    // the ordinary mode never puts a no-call turn in a group, so nothing changes there
    assert.deepEqual(kinds(foldStreaks([turn(1, "exec"), turn(2, "exec"), turn(3, "exec"), think(4, 66)], { finals: [4] })), ["exec×3", "·"]);
});
