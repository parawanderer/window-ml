// files-rule-proposal.test.mjs — propose_files_rule's pure half (src/sw/files-rule-proposal.ts): the check before any card,
// the card's words, and a `/files` show's preview, which must list exactly what the reader's own matcher releases.

import { test } from "node:test";
import assert from "node:assert/strict";

const F = await import("../src/sw/files-rule-proposal.ts");
const { resolveHidden, HIDE_ENTRIES_MAX } = await import("../src/files-hide.ts");

const CTX = { roots: ["/w/proj"], session: [], global: [] };
const args = (effect, pattern, reason = "the task needs it") => ({ effect, pattern, reason });

// --- the check, before any card ---

test("a session holding 256 hiding rules refuses a proposal before any card; the global layer full does not", () => {
    const full = Array.from({ length: HIDE_ENTRIES_MAX }, (_, i) => ({ effect: "hide", source: `/w/proj/h${i}` }));
    assert.deepEqual(F.checkFilesProposal(args("hide", "/w/proj/new"), { ...CTX, session: full }),
        { error: `Refused: this session already holds ${HIDE_ENTRIES_MAX} hiding rules.` });
    const ok = F.checkFilesProposal(args("hide", "/w/proj/new"), { ...CTX, global: full });
    assert.equal(ok.error, undefined, "a full global layer still gets a card: one without Always");
});

test("ENUMERATED: a show is refused with the template text exactly when its last segment can match a dotenv template", () => {
    const TEMPLATE = "Refused: a show cannot release a dotenv template (.env.example, .env.sample, .env.template): one a held name links to would release that name's content too.";
    const cases = [
        [".env.example", true], [".env.sample", true], [".env.template", true], [".env.*", true], [".env.e[x]ample", true],
        [".env.exampl?", true], ["*", true], [".env.local", false], [".env.loc[a]l", false], [".env", false], ["config.json", false],
    ];
    for (const [name, refused] of cases) {
        const got = F.checkFilesProposal(args("show", `/files/agent/${name}`), CTX);
        assert.equal(got.error === TEMPLATE, refused, `show ${name}: ${JSON.stringify(got)}`);
        // A hide of the same pattern is never refused for it: hiding a template releases nothing.
        assert.notEqual(F.checkFilesProposal(args("hide", `/files/agent/${name}`), CTX).error, TEMPLATE, `hide ${name}`);
    }
});

test("the card offers Always only when no global hide is overridden and the global layer is not full", () => {
    const p = { effect: "show", pattern: "/w/proj/.env.local", reason: "r" };
    const preview = { paths: [".env.local"], more: 0, stopped: false };
    assert.equal(F.filesRuleCard(p, { reason: "r", globalFull: false, preview }).always, true);
    assert.equal(F.filesRuleCard(p, { reason: "r", globalFull: true, preview }).always, false);
    assert.equal(F.filesRuleCard(p, { reason: "r", overrides: "hide /w/proj/.env.*", globalFull: false, preview }).always, false);
    const empty = F.filesRuleCard(p, { reason: "r", globalFull: false, preview: { paths: [], more: 0, stopped: false } });
    assert.ok(empty.after.includes("No file matches now."), "an empty match says so");
    assert.equal(empty.paths, undefined);
});

// --- a /files show's preview is the reader's decision ---

// The browser copy's files: each entry's stored path, the name the listing shows (masked), and its kind.
const TREE = [
    ["agent", "agent", "dir"],
    ["agent/.env", "agent/.env", "file"],
    ["agent/.env.local", "agent/.env.local", "file"],
    ["agent/.env.example", "agent/.env.example", "file"],
    ["agent/a.txt", "agent/a.txt", "file"],
    ["agent/b.txt", "agent/b.txt", "file"],
    ["agent/sub", "agent/sub", "dir"],
    ["agent/sub/.env", "agent/sub/.env", "file"],
    ["agent/sub/notes.md", "agent/sub/notes.md", "file"],
    ["attached", "attached", "dir"],
    ["attached/h1", "attached/h1", "dir"],
    ["attached/h1/.env", "attached/h1/.env", "file"],
    ["attached/h1/key-sk-live-0123456789abcdef", "attached/h1/key-[REDACTED:LIVE_KEY]", "file"],
    ["attached/h2", "attached/h2", "dir"],
    ["attached/h2/.netrc", "attached/h2/.netrc", "file"],
];

/** The listing of one directory, as `files.list` gives it: shown names, and the stored name where it differs. */
const listDir = async (shownDir) => TREE.filter(([, shown]) => shown.split("/").slice(0, -1).join("/") === shownDir)
    .map(([real, shown, kind]) => {
        const name = shown.slice(shown.lastIndexOf("/") + 1), realName = real.slice(real.lastIndexOf("/") + 1);
        return { name, ...(realName !== name ? { realName } : {}), kind };
    });

const PATTERNS = [
    "/files/agent/.env", "/files/agent/.env.local", "/files/agent/.env*", "/files/agent/*", "/files/agent/?.txt",
    "/files/agent/[ab].txt", "/files/agent/[!a].txt", "/files/*/.env", "/files/agent/*/.env", "/files/attached/*/*",
    "/files/attached/h1/key-*", "/files/attached/h2/.netrc", "/files/agent/sub", "/files/nothing/*",
];

test("ENUMERATED: a /files show's preview lists exactly the paths the reader's resolveHidden releases for that rule", async () => {
    for (const pattern of PATTERNS) {
        const rule = [{ id: "proposal", effect: "show", source: pattern, layer: "session" }];
        // The reader's decision over the flat list of stored paths, with no walk: what the card must agree with.
        const expected = TREE.filter(([real]) => resolveHidden(`/files/${real}`, rule).by === "proposal").map(([, shown]) => shown).sort();
        const got = await F.previewSessionFiles(pattern, listDir);
        assert.ok(!("unanswered" in got), pattern);
        assert.deepEqual([...got.paths].sort(), expected, pattern);
        assert.equal(got.more, 0, pattern);
    }
});

test("a preview names a file as the listing masks it, never by a registered value in its stored name", async () => {
    const got = await F.previewSessionFiles("/files/attached/h1/key-*", listDir);
    assert.deepEqual(got.paths, ["attached/h1/key-[REDACTED:LIVE_KEY]"]);
    assert.ok(!JSON.stringify(got).includes("sk-live"), "the stored name reached the card");
});

test("a preview counts past the 50 it lists, and a listing that fails is unanswered, not empty", async () => {
    const many = Array.from({ length: 70 }, (_, i) => ({ name: `f${i}.txt`, kind: "file" }));
    const got = await F.previewSessionFiles("/files/agent/*.txt", async (d) => (d === "" ? [{ name: "agent", kind: "dir" }] : many));
    assert.equal(got.paths.length, F.PROPOSAL_PATHS_SHOWN);
    assert.equal(got.more, 70 - F.PROPOSAL_PATHS_SHOWN);
    assert.deepEqual(await F.previewSessionFiles("/files/agent/*", async () => null), { unanswered: true });
});

test("a literal pattern's metacharacters are escaped for the host's glob; a glob's are kept", () => {
    assert.deepEqual(F.hostGlobArgs("/w/proj/a[1].txt", "/w/proj"), { cwd: "/w/proj", pattern: "a[1].txt" }, "a [..] is a glob");
    assert.deepEqual(F.hostGlobArgs("/w/proj/sub/.env.local", "/w/proj"), { cwd: "/w/proj", pattern: "sub/.env.local" });
    assert.deepEqual(F.hostGlobArgs("/w/proj/*.env", "/w/proj"), { cwd: "/w/proj", pattern: "*.env" });
});
