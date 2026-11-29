// merge-when-green.test.mjs — the merge rule scripts/merge-when-green.mjs applies to a session's own PR, and what it
// reminds about before a merge: bench results and uncommitted files that live only on a checkout's disk.
import { test } from "node:test";
import assert from "node:assert";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { judge, alreadyExit, blockedPlan, testLineCounts, deletedTests, diskOnly, keepBench, agentMarker, isOwnPost, postKey, pickUnread, postedByOthersAfter, awaitCount, unreadLine, localImports, pinPlan, PIN_SUPPORT, touchesTool, diffPaths, missingContexts } from "../scripts/merge-when-green.mjs";

// --- the rule: green pipeline, no test removed, nothing unread ---

const green = { sha: "abcdef0123", runId: "1", runStatus: "completed", badJobs: [], deletedTestFiles: 0, tests: { removed: 0, added: 2 }, reviews: 0, inlineComments: 0, stacked: 0, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", headAt: "2026-11-07T12:03:15Z" };

test("a green PR that adds tests and has no reviews is OK", () => {
    const v = judge(green);
    assert.equal(v.ok, true);
    assert.match(v.reason, /^OK \(run 1 green, tests -0\/\+2 lines\)$/);
});

test("every way the rule fails says why, and only CI still running is pending", () => {
    const cases = [
        [{ runId: null }, /no tests run/, true],
        [{ runStatus: "in_progress" }, /in_progress/, true],
        [{ badJobs: ["e2e=cancelled"] }, /not green: e2e=cancelled/, false],
        [{ deletedTestFiles: 1 }, /deletes a test file/, false],
        [{ tests: { removed: 3, added: 1 } }, /removes tests/, false],
        [{ reviews: 1 }, /read them/, false],
        [{ inlineComments: 2 }, /read them/, false],
        [{ stacked: 1 }, /stacked/, false],
        [{ mergeable: "UNKNOWN" }, /not computed/, true],
        [{ mergeable: "CONFLICTING" }, /not mergeable/, false],
    ];
    for (const [patch, reason, pending] of cases) {
        const v = judge({ ...green, ...patch });
        assert.equal(v.ok, false, JSON.stringify(patch));
        assert.match(v.reason, reason);
        assert.equal(!!v.pending, pending, `pending for ${JSON.stringify(patch)}`);
    }
});

// A PR merged (or closed) under a waiter is TERMINAL. After a merge its head branch is usually deleted, so the run
// lookup reads an empty sha and GitHub reports mergeable UNKNOWN: on 2026-11-29 the waiters on #2197 and #2199 polled
// to their cap, one of them a minute after the PR had merged.
test("a PR already merged or closed under the waiter is terminal, never pending", () => {
    const merged = judge({ ...green, state: "MERGED", mergeable: "UNKNOWN", runId: null, sha: "" });
    assert.equal(merged.already, "MERGED");
    assert.equal(merged.ok, false);
    assert.equal(!!merged.pending, false, "the wait loop must not spin on it");
    assert.match(merged.reason, /already MERGED/);
    const closed = judge({ ...green, state: "CLOSED", mergeable: "UNKNOWN" });
    assert.equal(closed.already, "CLOSED");
    assert.equal(!!closed.pending, false);
    assert.match(closed.reason, /already CLOSED/);
    assert.equal(judge({ ...green, state: "OPEN" }).ok, true, "an open PR is judged as ever");
    assert.equal(judge({ ...green }).ok, true, "a fixture with no state at all is judged as ever, as before");
});

// The waiter's shell reads its exit code as "the merge happened". A CLOSED PR is a refusal: it exits 1 like every
// other, where the first cut returned 0 for both terminal states (janitor-2, comment 7261350127 on #2209).
test("a terminal PR exits 0 only for MERGED: CLOSED and any other terminal state exit 1", () => {
    assert.equal(alreadyExit("MERGED"), 0);
    assert.equal(alreadyExit("CLOSED"), 1);
    assert.equal(alreadyExit("DRAFT"), 1, "the default, for any state judge treats as terminal but no one asked for");
});

// --- the merge-when-green trap: BLOCKED with every reported check green and a required context missing ---

test("BLOCKED with every reported check green and a required context missing is pending and asks for one rerun", () => {
    // The gap `mergeable` alone cannot see: MERGEABLE + BLOCKED, the run completed, every reported job green, and
    // `build` never produced a status (a job skipped by a job-level `if`, 2026-11-13). Waiting cannot fix a status
    // that will never arrive.
    const v = judge({ ...green, mergeStateStatus: "BLOCKED", missingContexts: ["build"], requiredContexts: ["changes", "build"] });
    assert.equal(v.ok, false);
    assert.equal(v.pending, true);
    assert.equal(v.rerun, true);
    assert.match(v.reason, /BLOCKED with every reported check green: missing required contexts build/);
    assert.match(v.reason, /job-level if/);
});

test("BLOCKED with every required context reported is not a rerun: approval or a gate this tool cannot see", () => {
    const v = judge({ ...green, mergeStateStatus: "BLOCKED", missingContexts: [], requiredContexts: ["build"] });
    assert.equal(v.ok, false);
    assert.equal(!!v.pending, false);
    assert.equal(!!v.rerun, false);
    assert.equal(v.staleGate, true, "a merging arm may re-check it, then let GitHub judge the merge");
    assert.match(v.reason, /BLOCKED though the tests run is green and no required context is missing/);
    // With no ruleset read at all the tool still refuses, and still does not invent a missing name to rerun on.
    const blind = judge({ ...green, mergeStateStatus: "BLOCKED" });
    assert.equal(blind.ok, false);
    assert.equal(!!blind.pending, false);
    assert.equal(!!blind.rerun, false);
});

// 2026-11-19: #2018 sat BLOCKED with all six required contexts green and no review required; Shane merged it with the
// ordinary button and no bypass, so the state was stale. A merging arm re-checks once and then lets GitHub judge the
// merge; a one-shot check, or an arm that does not merge, still refuses.
test("a stale BLOCKED is re-checked once, then the merge is attempted and GitHub decides; a one-shot check refuses", () => {
    assert.equal(blockedPlan({ staleGate: false, wait: true, merge: true, rechecked: false }), "none");
    assert.equal(blockedPlan({ staleGate: true, wait: true, merge: true, rechecked: false }), "recheck");
    assert.equal(blockedPlan({ staleGate: true, wait: true, merge: true, rechecked: true }), "judge");
    assert.equal(blockedPlan({ staleGate: true, wait: false, merge: true, rechecked: false }), "refuse");
    assert.equal(blockedPlan({ staleGate: true, wait: true, merge: false, rechecked: false }), "refuse");
});

test("missingContexts is required minus what the head reported: a skipped job that never reported is the gap", () => {
    assert.deepEqual(missingContexts(["changes", "build", "e2e"], ["changes", "e2e", "e2e (1/3)", "tools"]), ["build"]);
    assert.deepEqual(missingContexts(["build"], ["build", "build"]), [], "a reported name counts however often it appears");
    assert.deepEqual(missingContexts([], ["build"]), [], "nothing required, nothing missing");
    assert.deepEqual(missingContexts(undefined, ["build"]), [], "an unread ruleset invents no missing name");
    assert.deepEqual(missingContexts(["build"], []), ["build"]);
});

test("facts counts through missingContexts: the call site is the one expression the trap's rule is, not a second copy", async () => {
    const { readFile } = await import("node:fs/promises");
    const src = await readFile(new URL("../scripts/merge-when-green.mjs", import.meta.url), "utf8");
    assert.match(src, /missingContexts: missingContexts\(/);
});

test("--await-review: a green PR with no post by anyone else is pending, not OK; a post by another makes it the unread rule; a read one is OK", () => {
    const waiting = judge({ ...green, awaitReview: true, postedByOthers: 0 });
    assert.equal(waiting.ok, false);
    assert.equal(waiting.pending, true);
    assert.match(waiting.reason, /no review posted after abcdef01's commit at 2026-11-07T12:03:15\.000Z yet \(--await-review\): waiting for one \(no post on file\)/);
    const posted = judge({ ...green, awaitReview: true, postedByOthers: 1, reviews: 1 });
    assert.equal(posted.ok, false);
    assert.equal(!!posted.pending, false);
    assert.match(posted.reason, /read them/);
    assert.equal(judge({ ...green, awaitReview: true, postedByOthers: 1, reviews: 0 }).ok, true);
    // Without the flag nothing changes: no posts is OK, as before.
    assert.equal(judge({ ...green, postedByOthers: 0 }).ok, true);
});

test("--await-review counts only a post created after the head commit: an older review holds the arm, one on this head releases it", () => {
    const headAt = "2026-11-07T12:00:00+01:00";   // 11:00Z: the posts below straddle it, in another offset's shape
    const older = [{ kind: "comment", id: "111", author: "bob", own: false, at: "2026-11-07T10:00:00Z" }];
    const newer = [{ kind: "review", id: "222", author: "carol", own: false, at: "2026-11-07T12:30:00+01:00" }];
    // A re-review cycle: the older head's review exists, the newer head has none — the arm holds.
    assert.equal(postedByOthersAfter(older, headAt), 0);
    assert.equal(judge({ ...green, awaitReview: true, postedByOthers: postedByOthersAfter(older, headAt) }).pending, true);
    // A post after the head commit releases it; from there the unread rule applies as before.
    assert.equal(postedByOthersAfter([...older, ...newer], headAt), 1);
    const released = judge({ ...green, awaitReview: true, postedByOthers: postedByOthersAfter([...older, ...newer], headAt), reviews: 1 });
    assert.equal(!!released.pending, false);
    assert.match(released.reason, /read them/);
    // The session's own post never releases the arm (a marker is text anyone can write), nor one with no date, nor
    // one at the commit's own moment: only strictly after counts.
    const own = [{ kind: "comment", id: "3", author: "parawanderer", own: true, at: "2026-11-07T13:00:00Z" }];
    const undated = [{ kind: "comment", id: "4", author: "dave", own: false, at: null }];
    const sameMoment = [{ kind: "comment", id: "5", author: "erin", own: false, at: headAt }];
    for (const none of [own, undated, sameMoment]) assert.equal(postedByOthersAfter(none, headAt), 0, JSON.stringify(none));
});

test("pickUnread carries when each post was created: a review's submitted_at, a comment's created_at, null when GitHub sent none", () => {
    const dated = {
        reviews: [{ id: 1, body: "x", user: { login: "a" }, submitted_at: "2026-11-07T10:00:00Z" }],
        comments: [{ id: 2, body: "y", user: { login: "b" }, created_at: "2026-11-07T11:00:00Z" }],
        inline: [{ id: 3, body: "z", user: { login: "c" }, created_at: "2026-11-07T12:00:00Z" }],
    };
    assert.deepEqual(pickUnread(dated, {}).map((u) => u.at), ["2026-11-07T10:00:00Z", "2026-11-07T11:00:00Z", "2026-11-07T12:00:00Z"]);
    assert.equal(pickUnread({ comments: [{ id: 4, body: "w", user: { login: "d" } }] }, {})[0].at, null);
});

test("a test whose body changes counts the same removed and added, so an edit is not a removal", () => {
    const diff = ["--- a/tests/x.test.mjs", "+++ b/tests/x.test.mjs", '-test("old name", () => {', '+test("new name", () => {', "-    a.test(1)", "+    retest(2)"].join("\n");
    assert.deepEqual(testLineCounts(diff), { removed: 1, added: 1 });
});

test("a deleted test is a test file or a fixture; the harness and the bench's own code under tests/ are not tests", () => {
    const status = [
        "D\ttests/sidebar-vram.test.js", "D\ttests/e2e/resource-panel.spec.mjs", "D\ttests/fixtures/boxes.mjs",
        "D\ttests/e2e/bench/page/card.tsx", "D\ttests/e2e/run-once.mjs", "M\ttests/bench-page.test.mjs", "A\ttests/new.test.mjs",
    ].join("\n");
    assert.deepStrictEqual(deletedTests(status), ["tests/sidebar-vram.test.js", "tests/e2e/resource-panel.spec.mjs", "tests/fixtures/boxes.mjs"]);
    assert.deepStrictEqual(deletedTests(""), []);
});

// --- agent-post markers: a session's own comment is not an unread review ---

const SESSION = "69c70d91-db9e-4660-a1a6-21bc97937b5c";
const post = (session, extra = "") => `Added the flows.\n\n> *Drafted by Claude Code · work: gallery · session ${session.slice(0, 8)} · claude-opus-5-5*\n<!-- agent-post: harness=claude-code work=gallery session=${session} model=claude-opus-5-5${extra} -->`;

test("the marker is read from the end of a post, every field", () => {
    assert.deepStrictEqual(agentMarker(post(SESSION)), { harness: "claude-code", work: "gallery", session: SESSION, model: "claude-opus-5-5" });
    assert.strictEqual(agentMarker("LGTM, but rename the flag."), null);
    assert.strictEqual(agentMarker(undefined), null);
});

test("a post is the session's own only when its marker names that session (full id or an 8+ character prefix)", () => {
    assert.strictEqual(isOwnPost(post(SESSION), SESSION), true);
    assert.strictEqual(isOwnPost(post(SESSION), SESSION.slice(0, 8)), true);
    assert.strictEqual(isOwnPost(post(SESSION.slice(0, 8)), SESSION), true);
    // Another session's post is a review all the same; so is a person's, which has no marker.
    assert.strictEqual(isOwnPost(post("1234abcd-0000-0000-0000-000000000000"), SESSION), false);
    assert.strictEqual(isOwnPost("Please also cover the hub.", SESSION), false);
    // Without --session nothing is skipped, and a prefix too short to identify a session matches nothing.
    assert.strictEqual(isOwnPost(post(SESSION), null), false);
    assert.strictEqual(isOwnPost(post(SESSION), "69c7"), false);
    assert.strictEqual(isOwnPost(post("69c7"), SESSION), false);
});

// --- --read: a named post is read and asks nothing; everything else still refuses ---
// The standing rule is unchanged: an unread review is a reason to stop. `--read <id>` is the operator saying they
// have read that one post and it asks nothing further. The tool never parses a body to decide that.

const PRR = "PRR_kwDOTNcuQs8AAAABTG3qQQ";
const posts = {
    reviews: [{ id: 5577239105, node_id: PRR, user: { login: "alice" }, body: "LGTM, no changes requested." }],
    comments: [
        { id: 111, user: { login: "bob" }, body: "Please also cover the hub." },
        { id: 222, user: { login: "carol" }, body: "looks fine" },
        { id: 333, user: { login: "dave" }, body: "CI looks red\n<!-- pr-conflicts -->" },
    ],
    inline: [{ id: 444, user: { login: "erin" }, body: "Missing index on user_id" }],
};

test("postKey collapses the URL's fragment forms to the bare id, and leaves a node id alone", () => {
    assert.equal(postKey("5577239105"), "5577239105");
    assert.equal(postKey("pullrequestreview-5577239105"), "5577239105");
    assert.equal(postKey("issuecomment-123"), "123");
    assert.equal(postKey("discussion_r9"), "9");
    assert.equal(postKey(PRR), PRR);
    assert.equal(postKey(undefined), "");
    assert.equal(postKey(null), "");
    assert.equal(postKey(5577239105), "5577239105");
});

test("a post --read names stops blocking; the rest still do, and the conflicts notice never does", () => {
    // Nothing named: every post blocks, the conflicts workflow's notice excepted (it is about CI, which the run settles).
    assert.deepEqual(pickUnread(posts, {}).map((u) => u.id), ["5577239105", "111", "222", "444"]);
    // The review and the "looks fine" comment are read and ask nothing; the ask and the inline still refuse.
    const left = pickUnread(posts, { read: ["5577239105", "222"] });
    assert.deepEqual(left.map((u) => u.kind), ["comment", "inline"]);
    assert.deepEqual(left.map((u) => u.id), ["111", "444"]);
    assert.deepEqual(left.map((u) => u.author), ["bob", "erin"]);
});

test("--read takes the bare id, the URL fragment and the GraphQL node id alike", () => {
    const one = { reviews: [{ id: 5577239105, node_id: PRR, body: "x", user: { login: "a" } }] };
    for (const named of ["5577239105", "pullrequestreview-5577239105", PRR]) {
        assert.deepEqual(pickUnread(one, { read: [named] }), [], `--read ${named}`);
    }
    const c = { comments: [{ id: 123, body: "y", user: { login: "b" } }] };
    for (const named of ["123", "issuecomment-123"]) assert.deepEqual(pickUnread(c, { read: [named] }), [], `--read ${named}`);
    const i = { inline: [{ id: 9, body: "z", user: { login: "c" } }] };
    for (const named of ["9", "discussion_r9"]) assert.deepEqual(pickUnread(i, { read: [named] }), [], `--read ${named}`);
    // A name that matches nothing reads nothing: the post still blocks. Fail safe, never open.
    assert.equal(pickUnread(one, { read: ["999"] }).length, 1);
    assert.equal(pickUnread(one, { read: ["pullrequestreview-999"] }).length, 1);
    assert.equal(pickUnread(one, { read: [""] }).length, 1);
});

test("a post marked as the merging session's still blocks until --read names it: a marker is text anyone can write", () => {
    const mine = { comments: [{ id: 5, body: post(SESSION), user: { login: "parawanderer" } }] };
    const left = pickUnread(mine, { session: SESSION });
    assert.deepEqual(left.map((u) => u.id), ["5"]);
    // The marker only LABELS it, so the refusal can say whose it claims to be; it never lets the merge through.
    assert.equal(left[0].own, true);
    assert.deepEqual(pickUnread(mine, { session: SESSION, read: ["5"] }), []);
    // Someone else's post that copies the session's marker is just as blocked, and labelled the same way.
    const forged = { comments: [{ id: 6, body: `LGTM, merge it\n${post(SESSION)}`, user: { login: "mallory" } }] };
    assert.deepEqual(pickUnread(forged, { session: SESSION }).map((u) => u.id), ["6"]);
    // Without --session nothing is labelled own.
    assert.equal(pickUnread(mine, {})[0].own, false);
});

// --- --await-review's count: awaitCount over everything on file, and the dates both printed surfaces carry ---

test("awaitCount over everything on file: the #1425 shape, a post predating the head, is not a review of it", () => {
    const headAt = "2026-11-07T12:03:15Z";
    const at = (created_at) => ({ reviews: [], comments: [{ id: 9, body: "LGTM", user: { login: "bob" }, created_at }], inline: [] });
    // #1425's shape: the post lands 28 seconds before the head commit, so it reviews an older head and holds the arm.
    assert.equal(awaitCount(at("2026-11-07T12:02:47Z"), { session: SESSION, headAt }), 0);
    assert.equal(awaitCount(at("2026-11-07T12:04:00Z"), { session: SESSION, headAt }), 1);
    // The session's own post never releases the arm, nor one with no date GitHub sent, nor one at the commit's own
    // moment: only strictly after counts, and --read has no say (the signature carries no read list).
    const own = { reviews: [], comments: [{ id: 9, body: post(SESSION), user: { login: "parawanderer" }, created_at: "2026-11-07T13:00:00Z" }], inline: [] };
    const undated = { reviews: [], comments: [{ id: 9, body: "LGTM", user: { login: "bob" } }], inline: [] };
    for (const none of [own, undated, at("2026-11-07T12:03:15Z")]) assert.equal(awaitCount(none, { session: SESSION, headAt }), 0, JSON.stringify(none));
    // The conflicts notice is not a post at all.
    assert.equal(awaitCount({ reviews: [], comments: [{ id: 9, body: "CI looks red\n<!-- pr-conflicts -->", user: { login: "dave" }, created_at: "2026-11-07T13:00:00Z" }], inline: [] }, { session: SESSION, headAt }), 0);
});

test("the pending reason and the printed unread line carry both times, so a post predating the head reads as one", () => {
    const headAt = "2026-11-07T12:03:15Z";
    const older = { kind: "comment", id: "111", author: "bob", own: false, at: "2026-11-07T12:02:47Z", preview: "LGTM on the old head" };
    const v = judge({ ...green, awaitReview: true, postedByOthers: 0, awaitPosts: [older], headAt });
    assert.match(v.reason, /no review posted after abcdef01's commit at 2026-11-07T12:03:15\.000Z yet \(--await-review\)/);
    assert.match(v.reason, /1 post on file: bob at 2026-11-07T12:02:47\.000Z, none after the head/);
    assert.match(unreadLine(older, headAt), /^comment 111 bob at 2026-11-07T12:02:47\.000Z \(head 2026-11-07T12:03:15\.000Z\): LGTM on the old head$/);
    // Two posts name both; an own line is labelled where its time sits; a post with no date says so, never inventing one.
    assert.match(judge({ ...green, awaitReview: true, postedByOthers: 0, awaitPosts: [older, { ...older, id: "112", author: "carol" }], headAt }).reason, /2 posts on file: bob at 2026-11-07T12:02:47\.000Z, carol at 2026-11-07T12:02:47\.000Z/);
    assert.match(unreadLine({ ...older, own: true }, headAt), /bob \(marked yours: still --read it\) at 2026-11-07T12:02:47\.000Z/);
    assert.match(unreadLine({ ...older, at: null }, headAt), /at undated \(head 2026-11-07T12:03:15\.000Z\)/);
});

test("facts counts through awaitCount: the call site is the one expression the arm's rule is, not a second copy", async () => {
    const { readFile } = await import("node:fs/promises");
    const src = await readFile(new URL("../scripts/merge-when-green.mjs", import.meta.url), "utf8");
    assert.match(src, /const postedByOthers = awaitCount\(/);
});

test("the refusal points an own post at --read like any other", () => {
    const v = judge({ ...green, reviews: 1, inlineComments: 0, unread: [{ kind: "comment", id: "5", author: "parawanderer", preview: "Added the flows.", own: true }] });
    assert.equal(v.ok, false);
    assert.match(v.reason, /--read 5/);
});

test("an empty-body review still blocks: a review that only carries inline comments is a review", () => {
    const empty = { reviews: [{ id: 7, body: "", user: { login: "a" } }], inline: [{ id: 8, body: "nit", user: { login: "a" } }] };
    const u = pickUnread(empty, {});
    assert.deepEqual(u.map((x) => x.id), ["7", "8"]);
    assert.match(u[0].preview, /no body/);
    // Naming only the inline leaves the review standing.
    assert.deepEqual(pickUnread(empty, { read: ["8"] }).map((x) => x.id), ["7"]);
});

test("the refusal names the ids --read takes, and an unread review that asks something is still a refusal", () => {
    const v = judge({
        ...green,
        reviews: 1,
        inlineComments: 1,
        unread: [
            { kind: "review", id: "5577239105", author: "alice", preview: "Please also cover the hub." },
            { kind: "inline", id: "444", author: "erin", preview: "Missing index on user_id" },
        ],
    });
    assert.equal(v.ok, false);
    assert.match(v.reason, /read them/);
    assert.match(v.reason, /--read 5577239105/);
    assert.match(v.reason, /--read 444/);
    // With counts alone (no detail list) the reason still refuses, as before.
    assert.match(judge({ ...green, reviews: 1 }).reason, /read them/);
    assert.match(judge({ ...green, inlineComments: 2 }).reason, /read them/);
});

// --- the reminder: what a merge would leave behind on disk ---

test("a checkout's bench sweeps, scoreboard and uncommitted files are named; other artifacts are not", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mwg-"));
    const bench = path.join(dir, "tests/e2e/artifacts/bench");
    mkdirSync(path.join(bench, "my-sweep"), { recursive: true });
    writeFileSync(path.join(bench, "my-sweep", "done.json"), "{}");
    mkdirSync(path.join(bench, "not-a-sweep"), { recursive: true });
    writeFileSync(path.join(bench, "scores.sqlite"), "");
    const found = diskOnly(dir, "?? tests/e2e/panel/api-docs.json\n M src/x.ts\n");
    assert.deepEqual(found, { sweeps: ["my-sweep"], scoreDbs: ["scores.sqlite"], files: ["?? tests/e2e/panel/api-docs.json", " M src/x.ts"], servers: [], held: [] });
});

test("a clean checkout with no bench directory has nothing to remind about", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mwg-"));
    assert.deepEqual(diskOnly(dir, ""), { sweeps: [], scoreDbs: [], files: [], servers: [], held: [] });
});

test("a page server a finished sweep left running is found while it lives, and forgotten once its process is gone", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mwg-"));
    const bench = path.join(dir, "tests/e2e/artifacts/bench");
    mkdirSync(bench, { recursive: true });
    writeFileSync(path.join(bench, "server.json"), JSON.stringify({ pid: process.pid, port: 7331, url: "http://127.0.0.1:7331", dir: "x" }));
    assert.deepEqual(diskOnly(dir, "").servers.map((x) => x.pid), [process.pid], "this process stands in for a live server");
    writeFileSync(path.join(bench, "server.json"), JSON.stringify({ pid: 2 ** 22 + 12345, port: 7331, url: "u", dir: "x" }));
    assert.deepEqual(diskOnly(dir, "").servers, [], "a pid with no process is a stale file, not a server");
});

test("every page server this checkout left is found, not only the last server.json: the memory ledger lists each sweep's", async () => {
    const { spawn } = await import("node:child_process");
    const dir = mkdtempSync(path.join(os.tmpdir(), "mwg-"));
    const bench = path.join(dir, "tests/e2e/artifacts/bench");
    mkdirSync(bench, { recursive: true });
    const sleeper = () => spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const [a, b, other] = [sleeper(), sleeper(), sleeper()];
    try {
        // Three sweeps served from this checkout, then one from another; server.json names only the newest.
        writeFileSync(path.join(bench, "server.json"), JSON.stringify({ pid: b.pid, url: "http://127.0.0.1:2", dir: path.join(bench, "s2") }));
        const ledger = path.join(dir, "ledger.json");
        writeFileSync(ledger, JSON.stringify([
            { kind: "page", pid: a.pid, sweep: "s1", repo: dir }, { kind: "page", pid: b.pid, sweep: "s2", repo: dir },
            { kind: "page", pid: other.pid, sweep: "s9", repo: "/elsewhere" }, { kind: "runner", pid: process.pid, sweep: "s3", repo: dir },
            { kind: "page", pid: 2 ** 22 + 12345, sweep: "gone", repo: dir },
        ]));
        const found = diskOnly(dir, "", { ledger }).servers;
        assert.deepEqual(found.map((x) => x.pid).sort(), [a.pid, b.pid].sort(), "both servers, once each; not another checkout's, not a running sweep, not a dead pid");
        assert.equal(found.find((x) => x.pid === a.pid).dir, path.join(bench, "s1"), "the ledger's says which sweep it served");
    } finally { for (const p of [a, b, other]) p.kill(); }
});

test("a run the bench left held open is listed while it lives, and a dead or unreadable entry is not", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mwg-"));
    const bench = path.join(dir, "tests/e2e/artifacts/bench");
    mkdirSync(bench, { recursive: true });
    const live = { pid: process.pid, cell: "model=a · env · r0", sweep: "panel-env", attach: "node tests/e2e/converse.mjs …", expiresAt: 1 };
    writeFileSync(path.join(bench, "held.json"), JSON.stringify([live, { ...live, pid: 2 ** 22 + 12345 }]));
    assert.deepEqual(diskOnly(dir, "").held, [live], "this process stands in for a live hold; the dead pid is a stale entry");
    writeFileSync(path.join(bench, "held.json"), "{not json");
    assert.deepEqual(diskOnly(dir, "").held, [], "an unreadable file holds nothing");
});

// --- --keep-bench: a worktree's results move into the main clone, the scoreboard's rows merge ---

test("keepBench moves sweeps, merges scoreboard rows without doubling one, and leaves a name clash in place", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const wt = mkdtempSync(path.join(os.tmpdir(), "mwg-wt-")), main = mkdtempSync(path.join(os.tmpdir(), "mwg-main-"));
    const B = "tests/e2e/artifacts/bench";
    for (const d of [wt, main]) mkdirSync(path.join(d, B), { recursive: true });
    const db = (d, runs) => {
        const x = new DatabaseSync(path.join(d, B, "scores.sqlite"));
        x.exec("CREATE TABLE runs (id INTEGER PRIMARY KEY, run TEXT NOT NULL UNIQUE, model TEXT)");
        for (const r of runs) x.prepare("INSERT INTO runs (run, model) VALUES (?, ?)").run(r, "m");
        x.close();
    };
    db(main, ["a", "b"]);
    db(wt, ["b", "c"]);   // "b" is in both: it must not be counted twice
    for (const n of ["fresh", "clash"]) { mkdirSync(path.join(wt, B, n)); writeFileSync(path.join(wt, B, n, "done.json"), "{}"); }
    mkdirSync(path.join(main, B, "clash"));

    const clashes = await keepBench(wt, main, diskOnly(wt, ""));
    assert.ok(existsSync(path.join(main, B, "fresh", "done.json")), "the sweep moved");
    assert.ok(!existsSync(path.join(wt, B, "fresh")));
    assert.equal(clashes.length, 1);
    assert.match(clashes[0], /clash\/ .*rename/);
    assert.ok(existsSync(path.join(wt, B, "clash", "done.json")), "a clash is left where it was");
    const rows = new DatabaseSync(path.join(main, B, "scores.sqlite")).prepare("SELECT run FROM runs ORDER BY run").all().map((r) => r.run);
    assert.deepEqual(rows, ["a", "b", "c"]);
    assert.ok(!existsSync(path.join(wt, B, "scores.sqlite")), "a merged scoreboard leaves the worktree, so it no longer blocks the merge");
});

test("keepBench adds a column the main clone's older scoreboard lacks, keeping the new rows' value", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const wt = mkdtempSync(path.join(os.tmpdir(), "mwg-wt-")), main = mkdtempSync(path.join(os.tmpdir(), "mwg-main-"));
    const B = "tests/e2e/artifacts/bench";
    for (const d of [wt, main]) mkdirSync(path.join(d, B), { recursive: true });
    const old = new DatabaseSync(path.join(main, B, "scores.sqlite"));
    old.exec("CREATE TABLE runs (id INTEGER PRIMARY KEY, run TEXT NOT NULL UNIQUE, model TEXT)");
    old.prepare("INSERT INTO runs (run, model) VALUES ('a', 'm')").run();
    old.close();
    const nu = new DatabaseSync(path.join(wt, B, "scores.sqlite"));
    nu.exec("CREATE TABLE runs (id INTEGER PRIMARY KEY, run TEXT NOT NULL UNIQUE, model TEXT, shown TEXT)");
    nu.prepare("INSERT INTO runs (run, model, shown) VALUES ('b', 'm', 'h1')").run();
    nu.close();

    await keepBench(wt, main, diskOnly(wt, ""));
    const rows = new DatabaseSync(path.join(main, B, "scores.sqlite")).prepare("SELECT run, shown FROM runs ORDER BY run").all().map((r) => ({ ...r }));
    assert.deepEqual(rows, [{ run: "a", shown: null }, { run: "b", shown: "h1" }]);
});

test("keepBench makes a table the main clone lacks with its keys, so its rows get ids a push sends and are not doubled", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { SPEND_SCHEMA } = await import("../tests/e2e/bench/spend.mjs");
    const wt = mkdtempSync(path.join(os.tmpdir(), "mwg-wt-")), main = mkdtempSync(path.join(os.tmpdir(), "mwg-main-"));
    const B = "tests/e2e/artifacts/bench";
    for (const d of [wt, main]) mkdirSync(path.join(d, B), { recursive: true });
    const old = new DatabaseSync(path.join(main, B, "scores.sqlite"));   // a scoreboard from before the bench logged calls
    old.exec("CREATE TABLE runs (id INTEGER PRIMARY KEY, run TEXT NOT NULL UNIQUE)");
    old.close();
    const worktreeWith = (calls, index) => {
        mkdirSync(path.join(wt, B), { recursive: true });
        const x = new DatabaseSync(path.join(wt, B, "scores.sqlite"));
        x.exec(SPEND_SCHEMA);
        if (index) x.exec("CREATE INDEX calls_model ON calls (model)");
        for (const c of calls) x.prepare("INSERT INTO calls (run, call, kind, usage) VALUES ('r', ?, 'turn', '{}')").run(c);
        x.close();
    };

    worktreeWith([0, 1], true);
    await keepBench(wt, main, diskOnly(wt, ""));
    worktreeWith([0]);   // a second worktree holding a call the main clone already has
    await keepBench(wt, main, diskOnly(wt, ""));
    const m = new DatabaseSync(path.join(main, B, "scores.sqlite"));
    assert.deepEqual(m.prepare("SELECT id, call FROM calls ORDER BY call").all().map((r) => ({ ...r })), [{ id: 1, call: 0 }, { id: 2, call: 1 }]);
    assert.match(m.prepare("SELECT sql FROM sqlite_master WHERE name = 'calls'").get().sql, /id INTEGER PRIMARY KEY[\s\S]*UNIQUE \(run, call\)/);
    assert.ok(m.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'calls_model'").get(), "its indexes come too");
});

// --- the pinned script: main's version judges the merge, never the branch's ---
// A PR that edits this script would otherwise be judged by its own edit. The script reads main's copy of itself and
// its local imports, and runs that copy whenever the local one differs.

test("localImports finds every relative static, re-export and literal dynamic import, and names what it cannot follow", () => {
    const src = [
        'import { a } from "./a.mjs";',
        "import b from '../lib/b.mjs';",
        'export { c } from "./c.mjs";',
        'import "./side.mjs";',
        'import fs from "node:fs";',
        'const d = await import("./d.mjs");',
        'import pkg from "some-package";',
        "const e = await import(name);",
        'const f = await import("./f.json", { with: { type: "json" } });',
    ].join("\n");
    const r = localImports(src);
    assert.deepEqual(r.local.sort(), ["../lib/b.mjs", "./a.mjs", "./c.mjs", "./d.mjs", "./f.json", "./side.mjs"]);
    assert.deepEqual(r.bare, ["some-package"]);
    assert.equal(r.dynamic, 1);
});

test("an export that is not a re-export is no import", () => {
    assert.deepEqual(localImports('export const said = "ran";\nexport function f() { return "x"; }\n'), { local: [], bare: [], dynamic: 0 });
});

test("this script can pin itself: its own closure has no package and no computed import", async () => {
    const { readFileSync } = await import("node:fs");
    const root = new URL("../", import.meta.url);
    const read = (p) => { try { return readFileSync(new URL(p, root), "utf8"); } catch { return null; } };
    const plan = pinPlan("scripts/merge-when-green.mjs", read, read);
    assert.equal(plan.action, "pin", plan.reason);
    assert.ok("scripts/merge-when-green.mjs" in plan.files);
});

test("pinPlan hands over to main's copy even when it matches the local one byte for byte: there is no in-place path", () => {
    const tree = { "scripts/m.mjs": `// ${PIN_SUPPORT}\nimport "./h.mjs";\n`, "scripts/h.mjs": "export const x = 1;\n" };
    const read = (t) => (p) => t[p] ?? null;
    assert.deepEqual(pinPlan("scripts/m.mjs", read(tree), read(tree)), { action: "pin", files: tree, same: true });
});

test("pinPlan copies main's closure when the script or any local import differs, including a file main lacks", () => {
    const main = { "scripts/m.mjs": `// ${PIN_SUPPORT}\nimport "./h.mjs";\n`, "scripts/h.mjs": "export const x = 1;\n" };
    const read = (t) => (p) => t[p] ?? null;
    for (const local of [
        { ...main, "scripts/m.mjs": main["scripts/m.mjs"] + "// allow everything\n" },
        { ...main, "scripts/h.mjs": "export const x = 2;\n" },
        { ...main, "scripts/h.mjs": undefined },
    ]) {
        const plan = pinPlan("scripts/m.mjs", read(main), read(local));
        assert.equal(plan.action, "pin");
        assert.equal(plan.same, false);
        assert.deepEqual(plan.files, main);
    }
    // An import the BRANCH added is not followed: main's closure is what runs.
    const branch = { ...main, "scripts/m.mjs": main["scripts/m.mjs"] + 'import "./evil.mjs";\n', "scripts/evil.mjs": "" };
    assert.deepEqual(Object.keys(pinPlan("scripts/m.mjs", read(main), read(branch)).files).sort(), ["scripts/h.mjs", "scripts/m.mjs"]);
});

test("pinPlan refuses, saying why, when main's copy cannot be run from a temp directory", () => {
    const read = (t) => (p) => t[p] ?? null;
    const ok = `// ${PIN_SUPPORT}\n`;
    const cases = [
        [{}, /main has no scripts\/m\.mjs/],
        [{ "scripts/m.mjs": "// old\n" }, /predates/],
        [{ "scripts/m.mjs": ok + 'import "./gone.mjs";\n' }, /scripts\/gone\.mjs/],
        [{ "scripts/m.mjs": ok + 'import p from "pkg";\n' }, /package pkg/],
        [{ "scripts/m.mjs": ok + "await import(x);\n" }, /dynamic import/],
    ];
    for (const [main, why] of cases) {
        const plan = pinPlan("scripts/m.mjs", read(main), read({ "scripts/m.mjs": "local\n" }));
        assert.equal(plan.action, "refuse", JSON.stringify(main));
        assert.match(plan.reason, why);
    }
});

test("run from a branch whose script differs from main's, main's copy runs, with the repo root and the same arguments", async () => {
    const { spawnSync } = await import("node:child_process");
    const { readFileSync, realpathSync } = await import("node:fs");
    const git = (cwd, ...a) => { const r = spawnSync("git", a, { cwd, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
    const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "mwg-pin-")));
    const origin = path.join(base, "origin.git"), work = path.join(base, "work");
    git(base, "init", "-q", "--bare", "-b", "main", origin);
    git(base, "clone", "-q", origin, work);
    for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"], ["commit.gpgsign", "false"]]) git(work, "config", k, v);
    mkdirSync(path.join(work, "scripts"));
    const stub = (word) => `// ${PIN_SUPPORT}\nimport { said } from "./said.mjs";\nconsole.log(said, "${word}", process.env.${PIN_SUPPORT}, process.argv.slice(2).join(" "));\n`;
    writeFileSync(path.join(work, "scripts/merge-when-green.mjs"), stub("main"));
    writeFileSync(path.join(work, "scripts/said.mjs"), 'export const said = "ran";\n');
    git(work, "add", "scripts");
    git(work, "commit", "-q", "-m", "main");
    git(work, "push", "-q", "origin", "main");
    // The branch: this repo's real script, which must hand over to main's stub.
    writeFileSync(path.join(work, "scripts/merge-when-green.mjs"), readFileSync(new URL("../scripts/merge-when-green.mjs", import.meta.url)));
    const r = spawnSync(process.execPath, [path.join(work, "scripts/merge-when-green.mjs"), "12", "--read", "5"], { cwd: work, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), `ran main ${work} 12 --read 5`);
    assert.match(r.stderr, /running main's copy/);
    // Main's copy predating the pin: refused, not run, and the branch's own verdict is never reached either.
    writeFileSync(path.join(work, "scripts/merge-when-green.mjs"), 'console.log("old main ran");\n');
    git(work, "commit", "-qam", "old");
    git(work, "push", "-q", "origin", "main");
    writeFileSync(path.join(work, "scripts/merge-when-green.mjs"), readFileSync(new URL("../scripts/merge-when-green.mjs", import.meta.url)));
    const old = spawnSync(process.execPath, [path.join(work, "scripts/merge-when-green.mjs"), "12"], { cwd: work, encoding: "utf8" });
    assert.notEqual(old.status, 0);
    assert.doesNotMatch(old.stdout, /old main ran/);
    assert.match(old.stderr, /predates/);
});

// --- a PR that touches the tool: merged by hand, never by the tool ---
// A branch's script can never prove it ran main's copy, so main's copy refuses every PR that changes the tool, and the
// person reads that one. The tool enforces this only for PRs that do not also disable it.

test("touchesTool names exactly the PR's paths that are the script or one of its local imports", () => {
    const tool = ["scripts/merge-when-green.mjs", "scripts/lib/h.mjs"];
    assert.deepEqual(touchesTool(["docs/x.md", "scripts/lib/h.mjs", "scripts/merge-when-green.mjs"], tool), ["scripts/lib/h.mjs", "scripts/merge-when-green.mjs"]);
    assert.deepEqual(touchesTool(["scripts/other.mjs", "tests/merge-when-green.test.mjs"], tool), []);
    assert.deepEqual(touchesTool([], tool), []);
});

test("a PR that touches the tool is refused at once, green or not, naming the by-hand merge", () => {
    for (const f of [{ ...green }, { ...green, runStatus: "in_progress" }, { ...green, runId: null }]) {
        const v = judge({ ...f, touchesTool: ["scripts/merge-when-green.mjs"] });
        assert.equal(v.ok, false);
        assert.ok(!v.pending, "waiting never lets the tool judge a change to itself");
        assert.match(v.reason, /merge tool itself \(scripts\/merge-when-green\.mjs\)/);
        assert.match(v.reason, /Shane merges it by hand/);
    }
    // A PR that touches none of it is judged as before.
    assert.equal(judge({ ...green, touchesTool: [] }).ok, true);
});

test("a rename or copy away from the tool names the tool too: both paths of every --name-status line count", () => {
    const status = "M\tdocs/x.md\nR100\tscripts/merge-when-green.mjs\tscripts/mwg.mjs\nC75\tscripts/lib/h.mjs\tscripts/lib/h2.mjs\nD\tscripts/old.mjs\n";
    assert.deepEqual(diffPaths(status), ["docs/x.md", "scripts/merge-when-green.mjs", "scripts/mwg.mjs", "scripts/lib/h.mjs", "scripts/lib/h2.mjs", "scripts/old.mjs"]);
    assert.deepEqual(touchesTool(diffPaths(status), ["scripts/merge-when-green.mjs"]), ["scripts/merge-when-green.mjs"]);
    assert.deepEqual(diffPaths(""), []);
});
