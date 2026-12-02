// sh-call.test.mjs — one `ml.sh.run` call before and after the process host (src/shell/sh-call.ts) and the host
// protocol's call layer (src/shell/host-protocol.ts), with no host and no worker: the argument checks, the spawn the
// manifest shapes, the facts a policy and the card are given, the result, and the client's seq/done/close rules.

import { test } from "node:test";
import assert from "node:assert/strict";
import { credentialFor, factsFlavour, flavourReplan, manifestSha256, parseShRun, planSpawn, shFacts, shCardLines, headText, utf8CutTail, shOut, shResult, wireCodeOf, manifestFor, SHIPPED_MANIFESTS, ShRefused, SH_LIMITS, envelopeFor, envelopeMismatch, envelopeText, protectedChangesText, shOutcome, shOutcomeLines, SH_CHANGES_SHOWN, unaskedCalls, unaskedLines, isTildeArg, tildeLines, hiddenSecretsLines, SH_HIDDEN_SHOWN } from "../src/shell/sh-call.ts";
import { HostClient, HostError, hostTakesEnvelope, READ_CHUNK, bytesOf } from "../src/shell/host-protocol.ts";

const S = { cwd: "/w" };
const refused = (args, code, re) => assert.throws(() => parseShRun(args), (e) => e instanceof ShRefused && e.code === code && re.test(e.message), `${JSON.stringify(args)} → ${code}`);

// --- what a script may pass ---

test("argv is an array of strings with the program first; anything else is refused with the form that is right", () => {
    refused(["git status"], "BadRequest", /takes an argv array, not a command string: ml\.sh\.run\(\["git", "status"\]\)\. No shell/);
    refused([], "BadRequest", /first argument is an argv array/);
    refused([[]], "BadRequest", /first argument is an argv array/);
    refused([{ 0: "ls", length: 1 }], "BadRequest", /first argument is an argv array/);
    refused([["ls", 3]], "BadRequest", /argv\[1\] is a number; every argument is a string \(write String\(x\)/);
    refused([["ls", null]], "BadRequest", /argv\[1\] is a null/);
    refused([["ls", "a\0b"]], "BadRequest", /argv\[1\] contains a NUL/);
    refused([[""]], "BadRequest", /argv\[0\] is the program, and it is empty/);
    refused([Array(SH_LIMITS.argv + 1).fill("x")], "BadRequest", /longer than ml\.sh\.run takes/);
    refused([["echo", "x".repeat(SH_LIMITS.argChars + 1)]], "BadRequest", /longer than one argument may be/);
    refused([["echo", ...Array(3).fill("x".repeat(SH_LIMITS.argChars))]], "BadRequest", /longer than one call may carry/);
    assert.deepEqual(parseShRun([["git", "status"]]), { argv: ["git", "status"], env: {} }, "positive control");
    assert.deepEqual(parseShRun([["ls"], null]), { argv: ["ls"], env: {} }, "null options are no options");
});

test("a pointer token as an argv item is refused as a held value at every position, for every prefix; an item that only contains one passes", () => {
    for (const tok of ["@file:3fa91c2", "@tool:ab12cd3", "@tool:read_page", "@tool:", "@pt:1a2b3c", "@box:9f8e7d6c"]) {
        for (const argv of [[tok, "x"], ["cat", tok], ["cat", "a", tok]]) {
            const i = argv.indexOf(tok);
            refused([argv], "BadRequest", new RegExp(`^argv\\[${i}\\] is "${tok}", a held value, not a path: .*A file that really has this name is \\./${tok}$`));
        }
    }
    refused([["cat", "@file:3fa91c2"]], "BadRequest", /an attachment is not on the host's disk/);
    // The way out is named with the item's own handle (FILE_ATTACHMENTS.md ruling 3, amended 2026-11-08).
    refused([["cat", "@file:3fa91c2"]], "BadRequest", /write it there first with ml\.sh\.put\("@file:3fa91c2", "<folder>\/<name>"\) into a folder that exists, and pass that path/);
    refused([["cat", "@tool:ab12cd3"]], "BadRequest", /read it with ml\.dereference, or reduce it with ml\.pipe/);
    for (const tok of ["@pt:1a2b3c", "@box:9f8e7d6c"]) refused([["cat", tok]], "BadRequest", /it names a place on the page, which no program on the host can see/);
    for (const literal of ["./@file:3fa91c2", "--in=@file:3fa91c2", " @file:3fa91c2", "@FILE:3fa91c2", "@files:x", "@file", "@tool", "a@tool:ab12cd3", "@pt", "@box", "x@pt:1a2b3c", "@"])
        assert.deepEqual(parseShRun([["cat", literal]]).argv, ["cat", literal], `${JSON.stringify(literal)} is the program's text`);
});

test("the options are cwd, env, timeoutMs and expectMs, each checked; an unknown one is refused by name, and shell says there is none", () => {
    refused([["ls"], { shell: true }], "BadRequest", /no option "shell"; its options are cwd, env, timeoutMs, expectMs\. There is no shell: pass the argv/);
    refused([["ls"], { expectMs: 0 }], "BadRequest", /expectMs is a positive number/);
    refused([["ls"], { stdio: "inherit" }], "BadRequest", /no option "stdio"/);
    refused([["ls"], "x"], "BadRequest", /second argument is an options object/);
    refused([["ls"], { cwd: 3 }], "BadRequest", /cwd is a directory path/);
    refused([["ls"], { cwd: "" }], "BadRequest", /cwd is a directory path/);
    refused([["ls"], { env: ["A=1"] }], "BadRequest", /env is an object/);
    refused([["ls"], { env: { "A-B": "1" } }], "BadRequest", /env name "A-B" is not a variable name/);
    refused([["ls"], { env: { A: 1 } }], "BadRequest", /env\.A is a number; a value is a string/);
    refused([["ls"], { env: { A: "a\0" } }], "BadRequest", /env\.A contains a NUL/);
    refused([["ls"], { env: { GH_TOKEN: { $secret: "github" } } }], "SecretHandle", /env\.GH_TOKEN is a secret handle, and ml\.sh cannot inject secrets yet/);
    refused([["ls"], { env: Object.fromEntries(Array.from({ length: SH_LIMITS.env + 1 }, (_, i) => [`V${i}`, "1"])) }], "BadRequest", /sets 65 variables/);
    refused([["ls"], { timeoutMs: 0 }], "BadRequest", /timeoutMs is a positive number/);
    refused([["ls"], { timeoutMs: Infinity }], "BadRequest", /timeoutMs is a positive number/);
    assert.deepEqual(parseShRun([["ls"], { cwd: "src", env: { LC_ALL: "C" }, timeoutMs: 9e9 }]), { argv: ["ls"], cwd: "src", env: { LC_ALL: "C" }, timeoutMs: SH_LIMITS.timeoutMs }, "a long timeout is capped, not refused");
});

// --- what the host is asked ---

test("the manifests are found by the program's basename, and only the shipped ones", () => {
    assert.deepEqual(Object.keys(SHIPPED_MANIFESTS).sort(), ["cat", "cp", "find", "gh", "git", "head", "jq", "ls", "mv", "rg", "rm", "rmdir", "tail", "unlink", "wc"]);
    assert.equal(manifestFor(["/usr/bin/git"])?.program, "git");
    assert.equal(manifestFor(["python3"]), undefined);
    assert.equal(manifestFor(["constructor"]), undefined, "a prototype name is not a manifest");
    assert.equal(manifestFor(["__proto__"]), undefined);
});

test("the spawn carries the HARDENED argv, and its path indices point into that argv, not the one the script wrote", () => {
    const p = planSpawn(parseShRun([["git", "-C", "sub", "log", "--output=o.txt"]]), S);
    assert.deepEqual(p.spawn.argv, ["git", "--no-pager", "-C", "sub", "log", "--no-ext-diff", "--no-textconv", "--output=o.txt"]);
    assert.deepEqual(p.spawn.pathArgs, [{ arg: 3 }, { arg: 7, split: "=", role: "write" }], "a written path says so");
    assert.equal(p.spawn.argv[3], "sub");
    assert.equal(p.spawn.repoArg, 3, "git -C names the repository");
    assert.deepEqual(planSpawn(parseShRun([["git", "status"]]), S).spawn.argv, ["git", "--no-pager", "status"],
        "hardening applies to a call the manifest cannot describe yet (no version reported)");
    assert.deepEqual(planSpawn(parseShRun([["git", "--no-pager", "status"]]), S).spawn.argv, ["git", "--no-pager", "status"], "never twice");
});

test("a recursive reader's operand is walked, and with no operand its directory is", () => {
    assert.deepEqual(planSpawn(parseShRun([["rg", "-n", "TODO", "src"]]), S).spawn.pathArgs, [{ arg: 3, walk: true }]);
    assert.equal(planSpawn(parseShRun([["ls", "-R"]]), S).spawn.walkCwd, true);
    assert.equal(planSpawn(parseShRun([["ls"]]), S).spawn.walkCwd, undefined, "plain ls lists, it does not walk");
    assert.deepEqual(planSpawn(parseShRun([["cat", "a.txt"]]), S).spawn.pathArgs, [{ arg: 1 }]);
});

test("an unannotated program is spawned as written, with no path the host is asked to vouch for", () => {
    const p = planSpawn(parseShRun([["python3", "x.py"], { env: { LC_ALL: "C" }, timeoutMs: 5 }]), S);
    assert.deepEqual(p.spawn, { argv: ["python3", "x.py"], cwd: "/w", env: { LC_ALL: "C" }, mode: "host", timeoutMs: 5 });
    assert.equal(p.description, null);
});

test("cwd: the session's by default, a relative one under it, an absolute one as given (the host judges it against the roots)", () => {
    assert.equal(planSpawn(parseShRun([["ls"]]), S).spawn.cwd, "/w");
    assert.equal(planSpawn(parseShRun([["ls"], { cwd: "src/a" }]), { cwd: "/w/" }).spawn.cwd, "/w/src/a");
    assert.equal(planSpawn(parseShRun([["ls"], { cwd: "/etc" }]), S).spawn.cwd, "/etc");
});

test("cwd with a host that expands `~`: `~` and `~/…` go as written, anything else is joined as before", () => {
    for (const cwd of ["~", "~/proj"]) {
        assert.equal(planSpawn(parseShRun([["ls"], { cwd }]), { cwd: "/w", tilde: true }).spawn.cwd, cwd, `${cwd} reaches the host to expand`);
        for (const tilde of [false, undefined]) assert.equal(planSpawn(parseShRun([["ls"], { cwd }]), { cwd: "/w", tilde }).spawn.cwd, `/w/${cwd}`, `${cwd} with tilde ${tilde}: a name under the session's directory`);
    }
    for (const tilde of [true, false, undefined]) assert.equal(planSpawn(parseShRun([["ls"], { cwd: "/etc" }]), { cwd: "/w", tilde }).spawn.cwd, "/etc");
    assert.equal(planSpawn(parseShRun([["ls"], { cwd: "~user/x" }]), { cwd: "/w", tilde: true }).spawn.cwd, "/w/~user/x", "~user is not expanded, so it is a relative name");
    assert.equal(planSpawn(parseShRun([["ls"]]), { cwd: "/w", tilde: true }).spawn.cwd, "/w");
});

test("isTildeArg: exactly `~` or a `~/` prefix, nothing else", () => {
    const got = Object.fromEntries(["~", "~/x", "~user", "a~/b", "x=~/a", "--flag=~/x", "~~", ""].map((a) => [a, isTildeArg(a)]));
    assert.deepEqual(got, { "~": true, "~/x": true, "~user": false, "a~/b": false, "x=~/a": false, "--flag=~/x": false, "~~": false, "": false });
});

// --- the facts a policy and the card are given ---

/** The host's answer to a spawn, with fields over it. */
const facts = (over = {}) => ({
    id: "c1", argv: ["cat", "a.txt"], program: { path: "/bin/cat", inRoot: false }, cwd: { path: "/w", inRoot: true },
    env: { set: [], secrets: [], free: true }, repo: null, repoConfigRunsCode: null,
    paths: [{ arg: 1, given: "a.txt", path: "/w/a.txt", inRoot: true, secret: false, exists: true }],
    effects: "unknown", mode: "host", sandboxed: true, placement: "host-sandbox", expiresInMs: 1, ...over,
});

test("the facts' effects are the manifest's over the HOST's resolution: inRoot and secret come from the host, never the script", () => {
    const f = shFacts(facts());
    assert.equal(f.described, true);
    assert.deepEqual(f.effects, [{ op: "read", res: { kind: "fs", path: "/w/a.txt", inRoot: true, secret: false, exists: true } }]);
    const out = shFacts(facts({ paths: [{ arg: 1, given: "../x/.env", path: "/x/.env", inRoot: false, secret: true, exists: true }], argv: ["cat", "../x/.env"] }));
    assert.deepEqual(out.effects, [{ op: "read", res: { kind: "fs", path: "/x/.env", inRoot: false, secret: true, exists: true } }]);
});

test("a walked directory with a secret beneath it, or one too large to tell, counts as a secret", () => {
    for (const containsSecret of [true, null]) {
        // find, not rg: rg's manifest needs the version the host does not report yet, so its effects are unknown anyway.
        const f = shFacts(facts({ argv: ["find", "src"], paths: [{ arg: 1, given: "src", path: "/w/src", inRoot: true, secret: false, exists: true, containsSecret }] }));
        assert.notEqual(f.effects, "unknown");
        assert.equal(f.effects.every((e) => e.res.secret === true), true, `containsSecret ${containsSecret}`);
    }
    const clean = shFacts(facts({ argv: ["find", "src"], paths: [{ arg: 1, given: "src", path: "/w/src", inRoot: true, secret: false, exists: true, containsSecret: false }] }));
    assert.equal(clean.effects[0].res.secret, false, "positive control");
    const cwd = shFacts(facts({ argv: ["ls", "-R"], paths: [], cwd: { path: "/w", inRoot: true, containsSecret: true } }));
    assert.equal(cwd.effects[0].res.secret, true, "the walked cwd too");
});

test("an unannotated program, a variable off the free list, or an argument the manifest does not know is unknown, with why", () => {
    const none = shFacts(facts({ argv: ["python3", "x.py"], paths: [] }));
    assert.equal(none.effects, "unknown");
    assert.deepEqual(none.why, ["python3 has no program manifest"]);
    const env = shFacts(facts({ env: { set: ["FOO"], secrets: [], free: false } }));
    assert.equal(env.effects, "unknown");
    assert.match(env.why.at(-1), /sets FOO, which is not on the free list/);
    assert.equal(shFacts(facts({ env: { set: ["LC_ALL"], secrets: [], free: true } })).described, true, "a free variable keeps it described");
    const flag = shFacts(facts({ argv: ["cat", "--made-up", "a.txt"] }));
    assert.equal(flag.effects, "unknown");
    assert.ok(flag.why.length > 0);
});

test("the facts are plain data: no reference into the host's answer survives", () => {
    const h = facts();
    const f = shFacts(h);
    assert.deepEqual(JSON.parse(JSON.stringify(f)), f);
    h.argv.push("x"); h.paths[0].inRoot = false; h.env.set.push("Y");
    assert.deepEqual(f.argv, ["cat", "a.txt"]);
    assert.equal(f.paths[0].inRoot, true);
    assert.deepEqual(f.env.set, []);
});

test("K3c: a call naming a top-level entry of a root asks under the OS sandbox; the same call one level down is free", async () => {
    // The red team's vector end to end: git diff --output=.envrc, described by the shipped manifest over the host's facts.
    const { free, boundFor } = await import("../src/effects.ts");
    const B = boundFor("host-sandbox");
    const at = (path, exists, argv) => shFacts(facts({ argv, cwd: { path: "/w", inRoot: true }, repo: { root: "/w", reasons: [] }, repoConfigRunsCode: false,
        paths: [{ arg: 2, given: argv[2].split("=")[1] ?? argv[2], path, inRoot: true, secret: false, exists }] }), "2.45.0", { roots: ["/w"] });
    const envrc = at("/w/.envrc", false, ["git", "diff", "--output=.envrc"]);
    assert.equal(envrc.described, true, envrc.why.join("; "));
    assert.equal(envrc.paths[0].topLevel, true, "the fact says the path's parent is a root");
    assert.equal(envrc.paths[0].isRoot, false);
    assert.deepEqual([envrc.cwd.topLevel, envrc.cwd.isRoot], [false, true], "a policy reading c.cwd sees the cwd is a root itself");
    assert.equal(free(envrc.effects, B), false, "creating .envrc at the top of a root is not free");
    const lines = shCardLines(envrc);
    const does = lines.find((l) => l.label === "Does");
    assert.match(does.value, /\/w\/\.envrc \(a name at the top of a workspace root\)/, "the card names the top-level entry");
    assert.equal(does.warn, true);
    assert.equal(free(at("/w/README.md", true, ["git", "diff", "--output=README.md"]).effects, B), true, "an in-place write to an existing top-level file stays free");
    const nested = at("/w/out/d.patch", false, ["git", "diff", "--output=out/d.patch"]);
    assert.equal(nested.paths[0].topLevel, false);
    assert.equal(free(nested.effects, B), true, "a new file below a top-level directory stays free");
    assert.equal(shFacts(facts({ argv: ["git", "diff", "--output=.envrc"], paths: [{ arg: 2, given: ".envrc", path: "/w/.envrc", inRoot: true, secret: false, exists: false }] }), "2.45.0").paths[0].topLevel,
        undefined, "without the roots there is no topLevel fact, never a guessed false");
});

test("K3c: find -delete is a names write, so deleting under a root itself or a top-level directory asks, and deeper does not", async () => {
    const { free, boundFor } = await import("../src/effects.ts");
    const B = boundFor("host-sandbox");
    const del = (argv, paths, cwd = "/w") => shFacts(facts({ argv, cwd: { path: cwd, inRoot: true }, paths }), null, { roots: ["/w"] });
    const dir = (arg, given, path) => ({ arg, given, path, inRoot: true, secret: false, exists: true });
    assert.equal(free(del(["find", "-delete"], []).effects, B), false, "no operand: the cwd, here the root itself, whose entries are the top level");
    const dot = del(["find", ".", "-delete"], [dir(1, ".", "/w")]);
    assert.equal(free(dot.effects, B), false, "find . -delete: the operand . resolves to the root itself, whose entries are the top level");
    assert.deepEqual([dot.paths[0].isRoot, dot.cwd.isRoot], [true, true], "isRoot is read off the resolved path, for an operand and for the cwd");
    assert.equal(free(del(["find", "src", "-delete"], [dir(1, "src", "/w/src")]).effects, B), false, "find src -delete removes the top-level src");
    assert.equal(free(del(["find", "src/gen", "-delete"], [dir(1, "src/gen", "/w/src/gen")]).effects, B), true, "two levels down is free");
    assert.match(shCardLines(del(["find", "src", "-delete"], [dir(1, "src", "/w/src")])).find((l) => l.label === "Does").value, /create, remove or rename \/w\/src/);
});

// --- the card's command and its hovers ---

test("the card's Runs line is the COMMAND: a bash -c call carries its script with the newlines, any other call carries none", () => {
    const script = "cat > demo.sh <<'EOF'\necho hi\nEOF\nchmod +x demo.sh";
    const sh = shCardLines(shFacts(facts({ argv: ["bash", "-c", script], paths: [], program: { path: "/bin/bash", inRoot: false } }))).find((l) => l.label === "Runs");
    assert.equal(sh.command, true);
    assert.equal(sh.script, script, "the script as it was written, not run together on one line");
    const plain = shCardLines(shFacts(facts())).find((l) => l.label === "Runs");
    assert.equal(plain.command, true);
    assert.equal(plain.script, undefined);
});

test("the Does line explains itself on hover; unknown effects say why, and for a shell that the script decides", () => {
    const bash = shCardLines(shFacts(facts({ argv: ["bash", "-c", "echo hi"], paths: [], program: { path: "/bin/bash", inRoot: false }, why: ["bash has no program manifest"], described: false }))).find((l) => l.label === "Does");
    assert.equal(bash.warn, true);
    assert.match(bash.tip, /would do to your files, the network and the machine/);
    assert.match(bash.tip, /bash has no program manifest/, "the reason is in the tip as well as on its own row");
    assert.match(bash.tip, /A shell does whatever the script it is given says/);
    const known = shCardLines(shFacts(facts())).find((l) => l.label === "Does");
    assert.doesNotMatch(known.tip, /unknown|shell/, "a described call's tip says only what the line is");
});

// --- place resolution: the markers follow the host's RESOLVED path, widened by the lexical `given` ---

test("a symlink's place is what it RESOLVED to, widened by the name as typed: markers off `path` and `given`", async () => {
    // The host resolves symlinks (realpath) and reports `path`; sh-call.ts builds topLevel/isRoot TEXTUALLY over that
    // path and its roots (placeAmongRoots), and over `given` against the cwd, taking the wider (#990). So a symlink that
    // resolves OUT of the roots is covered by nothing (an in-place write to it asks, because inRoot is the host's
    // realpath answer), and one that resolves TO a root is a root (a names-write under it asks). The host's own symlink
    // defect is #12's; this pins the extension's half: the markers follow `path`, widened by the typed name.
    const { free, boundFor } = await import("../src/effects.ts");
    const B = boundFor("host-sandbox");
    const at = (paths, argv, cwd = { path: "/w", inRoot: true }) =>
        shFacts(facts({ argv, cwd, paths }), "2.45.0", { roots: ["/w"] });
    // a: .envrc is a symlink to /tmp/x. The host resolved it out of the roots: inRoot false, path /tmp/x.
    // An in-place write to an "existing top-level file" must NOT be free — the write lands at /tmp/x.
    const out = at([{ arg: 2, given: ".envrc", path: "/tmp/x", inRoot: false, secret: false, exists: true }],
        ["git", "diff", "--output=.envrc"]);
    assert.equal(out.described, true, out.why.join("; "));
    assert.equal(out.paths[0].path, "/tmp/x", "the fact carries the resolved target, not the typed name");
    // Since #990 (2026-10-22) the place is also read off the name as typed, which the call writes through: /w/.envrc is
    // top-level even though /tmp/x is not. That only widens the claim; inRoot stays the host's realpath answer.
    assert.deepEqual([out.paths[0].topLevel, out.paths[0].isRoot], [true, false], "the typed name .envrc is a top-level entry; /tmp/x's parent is not a root");
    assert.equal(free(out.effects, B), false, "a write to a symlink whose target is outside the roots is covered by nothing");
    // b: src/link is a symlink to /w (the root). A names-write under it removes the root's top-level names.
    const via = at([{ arg: 1, given: "src/link", path: "/w", inRoot: true, secret: false, exists: true }],
        ["find", "src/link", "-delete"]);
    assert.deepEqual([via.paths[0].topLevel, via.paths[0].isRoot], [false, true], "markers off path: the symlink resolved to the root itself");
    assert.equal(free(via.effects, B), false, "a names-write under a symlink that resolves to a root asks");
    // c: src/link resolves to a secret-flagged path. The host's secret answer is the one that counts.
    const sec = at([{ arg: 1, given: "src/link", path: "/w/.env", inRoot: true, secret: true, exists: true }],
        ["cat", "src/link"]);
    assert.equal(sec.effects[0].res.secret, true, "a symlink to a secret path is a secret read");
    assert.equal(free(sec.effects, B), false);
    // Positive control: the same typed name resolving inside the roots at the top level is the ruled top-level claim.
    const real = at([{ arg: 2, given: ".envrc", path: "/w/.envrc", inRoot: true, secret: false, exists: false }],
        ["git", "diff", "--output=.envrc"]);
    assert.equal(real.described, true, real.why.join("; "));
    assert.deepEqual([real.paths[0].topLevel, real.paths[0].isRoot], [true, false]);
    assert.equal(free(real.effects, B), false, "the same claim as a real top-level entry asks");
});

test("a `..` operand from a nested cwd resolves to its target: find .. -delete under a root asks, one level down it does not", async () => {
    // cwd-relative operands, the `..` half. #788 pinned `find . -delete` with cwd = root and a bare `-delete` with no
    // operand. This pins `..` from a nested cwd: the operand `..` resolves to the parent, and the markers are read off
    // that resolved path — so `cd src && find .. -delete` is a names-write on the root itself and asks.
    const { free, boundFor } = await import("../src/effects.ts");
    const B = boundFor("host-sandbox");
    const del = (argv, paths, cwd) => shFacts(facts({ argv, cwd: { path: cwd, inRoot: true }, paths }), null, { roots: ["/w"] });
    const dir = (arg, given, path) => ({ arg, given, path, inRoot: true, secret: false, exists: true });
    // cd src && find .. -maxdepth 1 -delete: .. resolves to /w, the root. Its entries are the top level.
    const up = del(["find", "..", "-maxdepth", "1", "-delete"], [dir(1, "..", "/w")], "/w/src");
    assert.deepEqual([up.paths[0].topLevel, up.paths[0].isRoot], [false, true], "markers off the resolved ..: the root itself");
    assert.equal(free(up.effects, B), false, "find .. -delete from a nested cwd removes the root's top-level names");
    // cd src && find . -delete: . resolves to /w/src, a top-level entry. Removing it removes a top-level name.
    const dot = del(["find", ".", "-delete"], [dir(1, ".", "/w/src")], "/w/src");
    assert.deepEqual([dot.paths[0].topLevel, dot.paths[0].isRoot], [true, false]);
    assert.equal(free(dot.effects, B), false, "find . -delete from a nested cwd removes a top-level entry");
    // Positive control: cd src && find . -name '*.o' -delete under a deeper directory is free (nested removal).
    const deep = del(["find", ".", "-delete"], [dir(1, ".", "/w/src/gen")], "/w/src/gen");
    assert.deepEqual([deep.paths[0].topLevel, deep.paths[0].isRoot], [false, false]);
    assert.equal(free(deep.effects, B), true, "a removal two levels down is free");
});

// --- a program inside a workspace root is never described by a shipped manifest (ruled 2026-10-22) ---

/** Facts for `argv` whose program the host resolved to `path`, with `inRoot` as the host reports it. */
const inRootFacts = (argv, path, inRoot) => facts({ argv, program: { path, inRoot }, paths: argv.slice(1).map((a, i) => ({ arg: i + 1, given: a, path: `/w/${a}`, inRoot: true, secret: false, exists: true })) });

test("in-root program: a file in a root named like a shipped program is undescribed, whatever the argv spelling", () => {
    for (const [argv, path] of [[["./cat", "x"], "/w/cat"], [["bin/ls", "x"], "/w/bin/ls"], [["cat", "x"], "/w/cat"], [["/w/head", "x"], "/w/head"]]) {
        const f = shFacts(inRootFacts(argv, path, true), null, { roots: ["/w"] });
        assert.equal(f.effects, "unknown", argv[0]);
        assert.equal(f.described, false, argv[0]);
        assert.deepEqual(f.why, [`${path} is inside a workspace root, so no shipped manifest describes it`], argv[0]);
        assert.equal(f.program.inRoot, true, "the fact itself is unchanged");
        assert.equal(shFacts(inRootFacts(argv, path, true)).effects, "unknown", "with no place given either");
    }
});

test("in-root program: a name with no manifest stays unknown for the old reason; a link the host reports in-root is refused too", () => {
    const none = shFacts(inRootFacts(["./frob", "x"], "/w/frob", true), null, { roots: ["/w"] });
    assert.equal(none.effects, "unknown");
    assert.deepEqual(none.why, ["./frob has no program manifest"]);
    // rm has a shipped manifest since 2026-10-22: an in-root ./rm is refused for being in a root.
    const rm = shFacts(inRootFacts(["./rm", "x"], "/w/rm", true), null, { roots: ["/w"] });
    assert.deepEqual([rm.effects, rm.why], ["unknown", ["/w/rm is inside a workspace root, so no shipped manifest describes it"]]);
    const link = shFacts(inRootFacts(["link-to-cat", "x"], "/w/link-to-cat", true), null, { roots: ["/w"] });
    assert.equal(link.effects, "unknown", "inRoot is the host's word about the resolved file");
    assert.equal(link.described, false);
});

test("in-root program: a program the host resolved outside the roots is described exactly as before (the default)", () => {
    for (const [argv, path] of [[["cat", "x"], "/bin/cat"], [["/bin/cat", "x"], "/bin/cat"], [["ls", "x"], "/usr/bin/ls"]]) {
        const f = shFacts(inRootFacts(argv, path, false), null, { roots: ["/w"] });
        assert.equal(f.described, true, argv[0]);
        assert.notEqual(f.effects, "unknown", argv[0]);
        assert.deepEqual(f.why, [], argv[0]);
    }
});

test("in-root program: a registered entrypoint manifest still applies (the refusal is for the shipped ones)", () => {
    const f = shFacts(scriptFacts({ program: { path: "/w/bin/node", inRoot: true } }), null, placeOf);
    assert.equal(f.described, true);
    assert.notEqual(f.effects, "unknown");
    assert.deepEqual(f.why, []);
});

// --- flavours: the facts say which implementation runs, and the plan follows it (PROGRAM_MANIFEST.md, "Flavours") ---

/** A flavoured program: GNU hardens with --sandbox and has --out (a path it writes); BSD stops at the first operand. */
const FLAV_TOOL = {
    program: "tool", version: { range: "*", args: [], pattern: "" },
    flavours: { gnu: { probe: { args: ["--version"], pattern: "^tool \\(GNU tool\\) (\\d+\\.\\d+)", range: ">=4.3 <5" } }, bsd: { system: "macos" } },
    command: {
        effects: ["read"], paths: "operands", flags: { "-n": {} },
        flavour: { gnu: { flags: { "--sandbox": {}, "--out": { value: true, valueIsPath: "write", effects: ["write"] } }, argOrder: "permute", harden: ["--sandbox"] }, bsd: { argOrder: "stop" } },
    },
};
const toolFacts = (argv, path = "/usr/bin/tool", inRoot = false) => facts({ argv, program: { path, inRoot, fingerprint: "1:2:3:4" }, paths: argv.slice(1).filter((a) => !a.startsWith("-")).map((a) => ({ arg: argv.indexOf(a), given: a, path: `/w/${a}`, inRoot: true, secret: false, exists: true })) });
const toolPlace = (platform) => ({ roots: ["/w"], manifests: [FLAV_TOOL], ...(platform ? { platform } : {}) });

test("flavours: the facts carry the flavour and why, and the card's Program line says it", () => {
    const rows = [
        // [path, platform, version, flavour, card words]
        ["/usr/bin/tool", "macos", null, "bsd", /^\/usr\/bin\/tool, BSD \(the macOS system program\)$/],
        // A manifest the caller names is not shipped, so its gnu probe never decides (`flavourOf`'s unit rows hold the shipped case).
        ["/usr/bin/tool", "linux", "4.9", null, /never run: its author chose what it prints/],
        ["/usr/bin/tool", "linux", null, null, /not detected/],
        ["/usr/bin/busybox", "linux", null, "other", /its file is busybox, not tool/],
    ];
    for (const [path, platform, version, flavour, words] of rows) {
        const f = shFacts(toolFacts(["tool", "a.txt"], path), version, toolPlace(platform));
        assert.equal(f.flavour.name, flavour, `${path} on ${platform}`);
        assert.equal(factsFlavour(toolFacts(["tool", "a.txt"], path), version, toolPlace(platform)), flavour, "factsFlavour reads it as shFacts does");
        const line = shCardLines(f).find((l) => l.label === "Program");
        assert.match(line.value, words);
        assert.equal(line.warn, flavour === "other" ? true : undefined, "an implementation nobody described is flagged");
        assert.equal(f.described, flavour !== "other", `${path}: ${f.why.join("; ")}`);
    }
    // BSD reads a post-operand -n as a file; undetected cannot tell, so the call asks.
    assert.equal(shFacts(toolFacts(["tool", "a.txt", "-n"]), null, toolPlace("macos")).described, true);
    assert.equal(shFacts(toolFacts(["tool", "a.txt", "-n"]), null, toolPlace("linux")).described, false);
    // A manifest without flavours: no flavour in the facts, nothing on the card.
    const cat = shFacts(facts(), null, { roots: ["/w"], platform: "macos" });
    assert.equal(cat.flavour, null);
    assert.equal(shCardLines(cat).find((l) => l.label === "Program").value, "/bin/cat");
});

test("flavours: an in-root program is never flavoured, even by a workspace's own manifest and a version it reported (condition a)", () => {
    // Main today: shFacts refuses a shipped manifest for an in-root program (the 2026-10-22 ruling); only a workspace's
    // own stored manifest describes one, and then flavourOf reads it undetected, so no overlay applies.
    const entry = { id: "man-tool", scope: "workspace", root: "/w", manifest: FLAV_TOOL, origin: "person", created: 1, pin: { path: "/w/bin/tool", fingerprint: "1:2:3:4", inRoot: true } };
    for (const platform of ["macos", "linux"]) for (const version of [null, "4.9"]) {
        const f = shFacts(toolFacts(["tool", "a.txt"], "/w/bin/tool", true), version, { roots: ["/w"], stored: [entry], platform });
        assert.deepEqual(f.flavour, { name: null, how: "inside a workspace root, never flavoured" }, `${platform} ${version}`);
        assert.equal(factsFlavour(toolFacts(["tool", "a.txt"], "/w/bin/tool", true), version, { roots: ["/w"], stored: [entry], platform }), null);
        assert.equal(shFacts(toolFacts(["tool", "--out", "o", "a.txt"], "/w/bin/tool", true), version, { roots: ["/w"], stored: [entry], platform }).described, false, "no gnu overlay flag is read");
    }
});

test("flavours: the plan follows the flavour the facts showed: gnu re-plans with its hardening and its path; the rest keep the first plan", () => {
    const S2 = { cwd: "/w", manifests: [FLAV_TOOL] };
    const req = { argv: ["tool", "--out", "o.txt", "a.txt"], env: {} };
    const first = planSpawn(req, S2);
    assert.equal(first.description.described, false, "undetected: --out is not in the core");
    assert.deepEqual(first.spawn.argv, req.argv, "no flavour hardening before the facts");
    for (const f of ["bsd", null, "other"]) assert.equal(flavourReplan(req, S2, first, f), null, String(f));
    const again = flavourReplan(req, S2, first, "gnu");
    assert.deepEqual(again.spawn.argv, ["tool", "--sandbox", "--out", "o.txt", "a.txt"]);
    assert.deepEqual(again.spawn.pathArgs, [{ arg: 3, role: "write" }, { arg: 4 }], "the overlay's path value is resolved by the host");
    assert.equal(again.description.described, true);
    assert.equal(flavourReplan(req, S2, again, "gnu"), null, "a plan already made for gnu is not made again");
});

// --- interpreted scripts: (program, entrypoint) pinned by sha256 (PROGRAM_MANIFEST.md, rulings of 2026-10-19) ---

const PIN = "a".repeat(64);
/** A script manifest for `node scripts/tool.mjs`, reading the files it is given. */
const TOOL = { program: "node", entrypoint: { path: "scripts/tool.mjs", sha256: PIN }, command: { effects: ["read"], paths: "operands", flags: { "-n": {} } } };
const P = { cwd: "/w", roots: ["/w"], manifests: [TOOL] };
/** The host's facts for `node <script> ...args`, with the script resolved to `path` and hashed to `sha256`. */
const scriptFacts = ({ argv = ["node", "scripts/tool.mjs", "a.txt"], path = "/w/scripts/tool.mjs", sha256 = PIN, cwd = "/w", ...over } = {}) => facts({
    argv, cwd: { path: cwd, inRoot: true }, program: { path: "/usr/local/bin/node", inRoot: false },
    paths: [{ arg: 1, given: argv[1], path, inRoot: true, secret: false, exists: true, sha256 },
        { arg: 2, given: "a.txt", path: "/w/a.txt", inRoot: true, secret: false, exists: true }], ...over,
});
const placeOf = { roots: ["/w"], manifests: [TOOL] };

test("a script's manifest is chosen by argv[1] under a root, its options parse from argv[2], and the host is asked to hash it", () => {
    assert.equal(manifestFor(["node", "scripts/tool.mjs"], P, P.manifests), TOOL);
    assert.equal(manifestFor(["node", "./scripts/../scripts/tool.mjs"], P, P.manifests), TOOL, "normalised");
    assert.equal(manifestFor(["node", "tool.mjs"], { cwd: "/w/scripts", roots: ["/w"] }, P.manifests), TOOL, "a relative argv[1] is taken from the cwd");
    assert.equal(manifestFor(["node", "/w/scripts/tool.mjs"], P, P.manifests), TOOL, "an absolute one as given");
    assert.equal(manifestFor(["node", "scripts/other.mjs"], P, P.manifests), undefined);
    assert.equal(manifestFor(["node", "scripts/tool.mjs"], undefined, P.manifests), undefined, "with no roots, no script manifest");
    const p = planSpawn(parseShRun([["node", "scripts/tool.mjs", "-n", "a.txt"]]), P);
    assert.deepEqual(p.spawn.pathArgs, [{ arg: 1, hash: true }, { arg: 3 }]);
    assert.equal(p.description.described, true);
});

test("ruling 3: any interpreter flag before the entrypoint, -u, -X, -W, -- or --import, leaves the call undescribed", () => {
    for (const flags of [["-u"], ["-X", "dev"], ["-W", "error"], ["--"], ["--import", "./evil.mjs"], ["-e", "1"]]) {
        const argv = ["node", ...flags, "scripts/tool.mjs", "a.txt"];
        assert.equal(manifestFor(argv, P, P.manifests), undefined, flags.join(" "));
        const p = planSpawn(parseShRun([argv]), P);
        assert.equal(p.description, null, `${flags.join(" ")}: nothing to describe it by`);
        assert.equal(p.spawn.pathArgs, undefined);
        assert.equal(shFacts(scriptFacts({ argv, paths: [] }), null, placeOf).effects, "unknown", flags.join(" "));
    }
    // describeCall itself refuses a flag at argv[1] even if handed the manifest
    assert.equal(shFacts(scriptFacts(), null, placeOf).described, true, "positive control");
});

test("ruling 2: the pin is the RESOLVED file's hash, the path must resolve to the entrypoint itself, and the card names both paths", () => {
    const ok = shFacts(scriptFacts(), null, placeOf);
    assert.equal(ok.described, true);
    assert.deepEqual(ok.effects, [{ op: "read", res: { kind: "fs", path: "/w/a.txt", inRoot: true, secret: false, exists: true, topLevel: true, isRoot: false } }]);
    // a link to a file outside the scripts folder
    const moved = shFacts(scriptFacts({ path: "/w/tmp/evil.mjs" }), null, placeOf);
    assert.equal(moved.described, false);
    assert.match(moved.why.join(";"), /resolves to \/w\/tmp\/evil\.mjs, not scripts\/tool\.mjs in a workspace root/);
    const wrong = shFacts(scriptFacts({ sha256: "b".repeat(64) }), null, placeOf);
    assert.equal(wrong.effects, "unknown");
    assert.match(wrong.why.join(";"), /not the file its manifest was pinned to \(sha256 b{64}\)/);
    assert.equal(shFacts(scriptFacts({ sha256: null }), null, placeOf).described, false, "an unreadable file has no hash to match");
    const card = shCardLines(shFacts(scriptFacts({ argv: ["node", "scripts/t.mjs", "a.txt"], path: "/w/scripts/tool.mjs" }), null, placeOf));
    const script = card.find((l) => l.label === "Script");
    assert.equal(script.value, `scripts/t.mjs → /w/scripts/tool.mjs (sha256 ${PIN.slice(0, 12)}) (a symlink the host did not name, so where the name is was not checked)`);
    // No `link` and a changed last name: a symlink an older host did not name, said so rather than "outside the roots".
});

test("intended, not a gap: a symlinked entrypoint FILE is undescribed even when its target has the pinned content (a pin names a path AND a hash)", () => {
    // scripts/tool.mjs is a link to lib/impl.mjs in the same root, whose bytes hash to the pin: still another file
    const link = shFacts(scriptFacts({ path: "/w/lib/impl.mjs", sha256: PIN }), null, placeOf);
    assert.equal(link.described, false);
    assert.equal(link.effects, "unknown");
    assert.match(link.why.join(";"), /resolves to \/w\/lib\/impl\.mjs, not scripts\/tool\.mjs in a workspace root/);
});

test("intended, not a gap: argv[1] outside every root that resolves to the entrypoint is not pre-selected, so it is undescribed", () => {
    const argv = ["node", "/tmp/link.mjs", "a.txt"];
    assert.equal(manifestFor(argv, P, P.manifests), undefined);
    assert.equal(planSpawn(parseShRun([argv]), P).description, null);
    const f = shFacts(scriptFacts({ argv, path: "/w/scripts/tool.mjs" }), null, placeOf);
    assert.equal(f.described, false, "the host's resolution reaching the pinned file does not make it described");
    assert.equal(f.effects, "unknown");
});

test("the pin counts only under the OS sandbox: on the plain host a pinned script is undescribed", () => {
    const f = shFacts(scriptFacts({ sandboxed: false, placement: "host-plain" }), null, placeOf);
    assert.equal(f.described, false);
    assert.match(f.why.join(";"), /described only under the OS sandbox/);
});

test("K1 ships no script manifest: node with a script in the workspace is unknown and asks, as before", () => {
    assert.equal(manifestFor(["node", "scripts/index.mjs"], { cwd: "/w", roots: ["/w"] }), undefined);
    const p = planSpawn(parseShRun([["node", "scripts/index.mjs"]]), { cwd: "/w", roots: ["/w"] });
    assert.deepEqual(p.spawn, { argv: ["node", "scripts/index.mjs"], cwd: "/w", mode: "host" }, "nothing hashed, nothing marked");
    const f = shFacts(facts({ argv: ["node", "scripts/index.mjs"], paths: [] }), null, { roots: ["/w"] });
    assert.equal(f.effects, "unknown");
    assert.deepEqual(f.why, ["node has no program manifest"]);
});

// --- the card ---

test("tilde: the facts carry the host's entries ([] from a host with none), and the card says each expansion, warning on a literal one", () => {
    assert.deepEqual(shFacts(facts()).tilde, []);
    const t = [{ index: 1, from: "~/n.txt", to: "/h/n.txt" }, { index: 2, from: "~", to: null, reason: "no-home" }];
    const f = shFacts(facts({ tilde: t }));
    assert.deepEqual(f.tilde, t);
    assert.notEqual(f.tilde[0], t[0], "a copy, not the host's object");
    const lines = shCardLines(f).filter((l) => l.label === "~");
    assert.deepEqual(lines, [{ label: "~", value: "~/n.txt is /h/n.txt" }, { label: "~", value: "~ stays literal (no-home)", warn: true }]);
    assert.deepEqual(shCardLines(f).map((l) => l.label).slice(0, 5), ["Runs", "Program", "In", "~", "~"], "after where it runs");
    assert.deepEqual(tildeLines([]), []);
});

test("hiddenSecrets: an older host's facts give [] and no card line; a host's list reaches the card, one line each, all of them", () => {
    assert.deepEqual(shFacts(facts()).hiddenSecrets, []);
    assert.ok(shCardLines(shFacts(facts())).every((l) => l.label !== "Held"));
    const list = Array.from({ length: 20 }, (_, i) => `/w/p${i}/.env`);
    const f = shFacts(facts({ hiddenSecrets: list }));
    assert.deepEqual(f.hiddenSecrets, list);
    assert.notEqual(f.hiddenSecrets, list, "a copy");
    const held = shCardLines(f).filter((l) => l.label === "Held");
    assert.equal(held.length, 20, "the card lists every file, past the answer's bound");
    assert.deepEqual(held[0], { label: "Held", value: "/w/p0/.env (unreadable to this call)" });
    assert.deepEqual(shCardLines(f).map((l) => l.label).slice(0, 4), ["Runs", "Program", "In", "Held"], "after where it runs");
    assert.deepEqual(hiddenSecretsLines([]), []);
    assert.deepEqual(shFacts(facts({ hiddenSecrets: "nope" })).hiddenSecrets, [], "a field of another shape is none");
});

test("upgrade: facts stored before hiddenSecrets (no key) still draw the card, with no Held line", () => {
    const old = shFacts(facts());
    delete old.hiddenSecrets;
    assert.ok(shCardLines(old).every((l) => l.label !== "Held"));
});

test("the card's In line marks a cwd outside the roots (synthetic: a host refuses such a cwd, so no host fact carries it)", () => {
    const line = (inRoot) => shCardLines(shFacts(facts({ cwd: { path: "/elsewhere", inRoot } }))).find((l) => l.label === "In");
    assert.deepEqual(line(false), { label: "In", value: "/elsewhere (outside the workspace roots)", warn: true });
    assert.deepEqual(line(true), { label: "In", value: "/elsewhere" });
});

test("upgrade: facts stored by the code before tilde (no `tilde` key) still draw the card, with no `~` line", () => {
    const old = shFacts(facts());
    delete old.tilde;
    const lines = shCardLines(old);
    assert.ok(lines.length > 0 && lines.every((l) => l.label !== "~"));
});

test("the card shows what runs, where, under what sandbox, and what it does; it flags each thing worth a second look", () => {
    const lines = shCardLines(shFacts(facts()));
    assert.deepEqual(lines.map((l) => l.label), ["Runs", "Program", "In", "Sandbox", "Path 1", "Does"]);
    assert.equal(lines.find((l) => l.label === "Runs").value, "cat a.txt");
    assert.ok(lines.every((l) => !l.warn), "a plain read in the roots under the sandbox warns about nothing");
    const bad = shCardLines(shFacts(facts({
        sandboxed: false, placement: "host-plain", cwd: { path: "/", inRoot: false }, env: { set: ["PAGER"], secrets: [], free: false },
        paths: [{ arg: 1, given: "a.txt", path: "/etc/a.txt", inRoot: false, secret: true, exists: true }],
        repo: { root: "/w", reasons: ["core.fsmonitor"] }, repoConfigRunsCode: true,
    })));
    const warned = bad.filter((l) => l.warn).map((l) => l.label);
    assert.deepEqual(warned, ["In", "Sandbox", "Sets", "Path 1", "Repository", "Does"]);
    assert.match(bad.find((l) => l.label === "Repository").value, /core\.fsmonitor/);
});

test("the card quotes an argument that could hide where it ends, so one argument never reads as two", () => {
    const lines = shCardLines(shFacts(facts({ argv: ["cat", "a b.txt", "x\"; rm -rf ~"], paths: [] })));
    assert.equal(lines[0].value, `cat "a b.txt" "x\\"; rm -rf ~"`);
});

test("a runner is called out: the card does not show the program it starts", () => {
    const f = shFacts(facts({ argv: ["find", ".", "-exec", "rm", "{}", ";"], paths: [{ arg: 1, given: ".", path: "/w", inRoot: true, secret: false, exists: true, containsSecret: false }] }));
    assert.equal(f.runner, true);
    assert.ok(shCardLines(f).some((l) => l.label === "Starts" && l.warn));
});

// --- a credentialed call: the host injects the person's token (window-ml-host src/credential.rs) ---

test("every shipped manifest's file is its object as JSON with two-space indent and a newline, so the bundle hashes to the host's pin", async () => {
    const fs = await import("node:fs");
    const crypto = await import("node:crypto");
    for (const [program, m] of Object.entries(SHIPPED_MANIFESTS)) {
        const file = fs.readFileSync(new URL(`../src/shell/manifests/${program}.json`, import.meta.url));
        assert.equal(`${JSON.stringify(m, null, 2)}\n`, file.toString("utf8"), program);
        assert.equal(await manifestSha256(m), crypto.createHash("sha256").update(file).digest("hex"), program);
    }
});

test("the credential is sent only to a sandboxed session whose host lists the provider, with the gh manifest's hash", async () => {
    const plan = planSpawn({ argv: ["gh", "api", "/user"], env: {} }, S);
    assert.equal(plan.credential.provider, "github");
    const host = (credentials, sandboxed = true) => ({ hello: credentials === undefined ? {} : { credentials }, configured: { sandboxed } });
    assert.deepEqual(await credentialFor(plan, host(["github"])), { provider: "github", manifest: await manifestSha256(SHIPPED_MANIFESTS.gh) });
    assert.equal(await credentialFor(plan, host(undefined)), undefined, "an older host would ignore it: not sent");
    assert.equal(await credentialFor(plan, host([])), undefined, "Linux: the host cannot hold it");
    assert.equal(await credentialFor(plan, host(["github"], false)), undefined, "unsandboxed: gh reads its own login");
    assert.equal(planSpawn({ argv: ["git", "status"], env: {} }, S).credential, undefined, "a manifest naming none");
});

test("only the shipped manifest's own object gets a credential: an equal copy (a stored entry from before the rule) gets none", () => {
    const copy = structuredClone(SHIPPED_MANIFESTS.gh);
    assert.equal(planSpawn({ argv: ["gh", "api", "/user"], env: {} }, { ...S, manifests: [copy] }).credential, undefined);
    assert.equal(planSpawn({ argv: ["gh", "api", "/user"], env: {} }, S).credential.manifest, SHIPPED_MANIFESTS.gh, "the control");
});

test("the card's Sandbox line names the ports the host granted, not a fixed 443", () => {
    const gh = (ports) => shFacts(facts({ argv: ["gh", "api", "/user"], program: { path: "/opt/homebrew/bin/gh", inRoot: false }, paths: [], credential: { provider: "github", ports, profile: "credentialed:github" } }));
    assert.match(shCardLines(gh([443])).find((l) => l.label === "Sandbox").value, /on port 443 only$/);
    assert.match(shCardLines(gh([443, 8443])).find((l) => l.label === "Sandbox").value, /on ports 443 and 8443 only$/);
    assert.deepEqual(gh([8443]).credential.ports, [8443], "the host's grant, not the provider's");
    assert.deepEqual(shFacts(facts({ argv: ["gh", "api", "/user"], program: { path: "/opt/homebrew/bin/gh", inRoot: false }, paths: [] })).credential.ports, [443], "not held: the manifest's");
});

test("the card's Sandbox line names the hosts the host's proxy admits, and says any host when a host names none", () => {
    const gh = (credential) => shFacts(facts({ argv: ["gh", "api", "/user"], program: { path: "/opt/homebrew/bin/gh", inRoot: false }, paths: [], ...(credential ? { credential } : {}) }));
    const sandbox = (f) => shCardLines(f).find((l) => l.label === "Sandbox").value;
    const scoped = gh({ provider: "github", ports: [443], hosts: ["api.github.com", "codeload.github.com"], profile: "credentialed:github" });
    assert.deepEqual(scoped.credential.hosts, ["api.github.com", "codeload.github.com"], "the host's grant");
    assert.match(sandbox(scoped), /network to api\.github\.com, codeload\.github\.com on port 443 only$/);
    // the upgrade: a host built before the proxy holds the token but names no hosts, and its profile reaches any 443 host
    const unscoped = gh({ provider: "github", ports: [443], profile: "credentialed:github" });
    assert.equal(unscoped.credential.hosts, null);
    assert.match(sandbox(unscoped), /network to any host on port 443 only$/);
    // not held: the shipped manifest's hosts, which the card does not show (no network)
    assert.deepEqual(gh(undefined).credential.hosts, SHIPPED_MANIFESTS.gh.network.hosts);
    assert.match(sandbox(gh(undefined)), /no network$/);
});

test("done's envelope names the admitted hosts in the run log's words, and an envelope without them reads as before", () => {
    assert.equal(envelopeText({ write: "roots", exec: "program-only", profile: "credentialed:github", hosts: ["api.github.com", "github.com"] }), "write roots, exec program-only, profile credentialed:github, hosts api.github.com, github.com");
    assert.equal(envelopeText({ write: "roots", exec: "program-only", profile: "credentialed:github" }), "write roots, exec program-only, profile credentialed:github");
});

test("the card says the call sends the token when the host injects it, and that nothing is sent when it cannot", () => {
    const gh = (over) => facts({ argv: ["gh", "api", "/user"], program: { path: "/opt/homebrew/bin/gh", inRoot: false }, paths: [], ...over });
    const held = shFacts(gh({ credential: { provider: "github", ports: [443], profile: "credentialed:github" } }));
    assert.deepEqual(held.credential, { provider: "github", sends: "your GitHub token", held: true, ports: [443], hosts: null });
    const lines = shCardLines(held);
    assert.deepEqual(lines.find((l) => l.label === "Sends"), { label: "Sends", value: "your GitHub token", warn: true });
    assert.match(lines.find((l) => l.label === "Sandbox").value, /port 443/);
    // the upgrade: an older host reports no credential (absent), a newer one that could not hold it null
    for (const credential of [undefined, null]) {
        const f = shFacts(gh(credential === undefined ? {} : { credential }));
        assert.equal(f.credential.held, false);
        const sends = shCardLines(f).find((l) => l.label === "Sends");
        assert.match(sends.value, /^nothing: this host cannot send your GitHub token/);
        assert.equal(sends.warn, true);
        assert.match(shCardLines(f).find((l) => l.label === "Sandbox").value, /no network/);
    }
    const plain = shFacts(gh({ sandboxed: false, placement: "host-plain" }));
    assert.match(shCardLines(plain).find((l) => l.label === "Sends").value, /read by the program itself/);
    assert.equal(shFacts(facts()).credential, null, "cat names no credential");
});

test("a credentialed profile's program-only exec is the host's rule, not a mismatch; another write still is", () => {
    const applied = { write: "none", exec: "program-only", profile: "credentialed:github" };
    assert.equal(envelopeMismatch(applied, { write: "none", exec: "program-only" }), false);
    assert.equal(envelopeMismatch({ ...applied, write: "today" }, undefined), false, "no envelope asked: the floor's write, program-only exec");
    assert.equal(envelopeMismatch({ ...applied, write: "today" }, { write: "none", exec: "program-only" }), true);
    assert.equal(envelopeMismatch({ write: "today", exec: "program-only" }, undefined), true, "the control: without a profile it is one");
});

test("a host's CredentialRefused reaches the script as Refused", () => {
    assert.equal(wireCodeOf("CredentialRefused"), "Refused");
});

// --- the result ---

test("a stream's head is text when it is text, a note when it is binary, and says where it was cut", () => {
    const enc = new TextEncoder();
    assert.deepEqual(headText(enc.encode("hello\n"), 6), { text: "hello\n", complete: true });
    assert.deepEqual(headText(enc.encode("hel"), 600), { text: "hel… [first 3 of 600 bytes]", complete: false });
    const bin = headText(new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1]), 7);
    assert.equal(bin.complete, false);
    assert.match(bin.text, /^\[binary output: .*, 7 bytes\]$/);
});

test("a cut head stops before a character the cut split, and its note's N is the raw offset where its text ends", () => {
    const enc = new TextEncoder();
    const euro = enc.encode("ab€");   // 2 + 3 bytes
    for (const [cut, n] of [[5, null], [4, 2], [3, 2], [2, 2]]) {
        const t = headText(euro.subarray(0, cut), 50);
        if (n === null) assert.equal(t.text, "ab€… [first 5 of 50 bytes]");
        else assert.equal(t.text, `ab… [first ${n} of 50 bytes]`, `cut at ${cut}`);
        assert.ok(!t.text.includes("\uFFFD"));
    }
    // A whole output keeps what it ends with, a split character included: nothing follows it to complete it.
    assert.deepEqual(headText(euro.subarray(0, 4), 4), { text: new TextDecoder().decode(euro.subarray(0, 4)), complete: true });
});

test("utf8CutTail: the bytes of a split character at a cut, for every character width and every cut inside it", () => {
    const enc = new TextEncoder();
    for (const ch of ["a", "é", "€", "𝄞"]) {   // 1, 2, 3 and 4 bytes
        const b = enc.encode(`x${ch}`);
        for (let cut = 1; cut <= b.length; cut++) {
            const inside = cut - 1;   // bytes of ch before the cut
            const want = inside === 0 || inside === b.length - 1 ? 0 : inside;
            assert.equal(utf8CutTail(b.subarray(0, cut)), want, `${ch} cut ${inside} bytes in`);
        }
    }
    assert.equal(utf8CutTail(new Uint8Array()), 0);
});

test("utf8CutTail on invalid bytes at a cut: 0 to 3, and never a valid character dropped", () => {
    const cases = [
        [[0x61, 0x80], 0, "a lone continuation byte"],
        [[0x80, 0x80, 0x80, 0x80], 0, "continuation bytes with no lead"],
        [[0xc3, 0xa9, 0x80], 0, "a whole é and a stray continuation"],
        [[0x61, 0xc0], 1, "an overlong two-byte lead at the end"],
        [[0x61, 0xc1, 0x80], 0, "an overlong pair: complete in length, left to the decoder"],
        [[0x61, 0xf8], 1, "a lead past 0xF4"],
        [[0xc3, 0xa9, 0xe2], 1, "a whole é, then a three-byte lead"],
        [[0xf0, 0x9d, 0x84, 0x9e], 0, "a whole four-byte character"],
    ];
    for (const [bytes, want, what] of cases) {
        const b = new Uint8Array(bytes);
        const n = utf8CutTail(b);
        assert.equal(n, want, what);
        assert.ok(n >= 0 && n <= 3, what);
        // What is kept decodes to the same characters it held before the cut, less only an incomplete tail.
        const kept = new TextDecoder().decode(b.subarray(0, b.length - n));
        assert.ok(new TextDecoder().decode(b).startsWith(kept.replace(/\uFFFD+$/, "")), what);
    }
});

test("a stream the host could not keep is an error, and a truncated one is never complete", () => {
    assert.deepEqual(shOut({ error: "disk full" }, null, new Uint8Array()), { token: null, size: 0, truncated: false, sha256: "", text: "", complete: false, error: "disk full" });
    const t = shOut({ ptr: "out:1", size: 2, sha256: "ab", truncated: true }, "@tool:abc1234", new TextEncoder().encode("hi"));
    assert.equal(t.complete, false);
    assert.equal(t.token, "@tool:abc1234");
});

// --- the sandbox envelope (K3): what the worker asks the host to apply, derived from the approved facts alone ---

/** ShFacts with `effects` over them, for the envelope's rule. `runner` and `effects` are the only inputs it reads. */
const envFacts = (effects, runner = false) => ({ effects, runner });

/** One fs resource as the host resolves it. `over` can set exists/topLevel/isRoot/secret/names. */
const fsRes = (path, over = {}) => ({ kind: "fs", path, inRoot: true, secret: false, exists: false, topLevel: false, isRoot: false, ...over });
const W = (res, names = false) => ({ op: "write", res: names ? { ...res, names: true } : res });
const R = (res) => ({ op: "read", res });
const ALLOC = (res) => ({ op: "alloc", res });

test("K3: write none when there is no write effect at all, and alloc on fs counts as a write", () => {
    assert.deepEqual(envelopeFor(envFacts([])), { write: "none", exec: "program-only" }, "no effects at all");
    assert.deepEqual(envelopeFor(envFacts([R(fsRes("/w/a.txt"))])), { write: "none", exec: "program-only" }, "read only");
    assert.deepEqual(envelopeFor(envFacts([R(fsRes("/w/a.txt")), { op: "read", res: { kind: "net", host: "x" } }])), { write: "none", exec: "program-only" }, "reads of net are not writes");
    assert.deepEqual(envelopeFor(envFacts([{ op: "write", res: { kind: "heap", of: "owned" } }])) === undefined, true, "a heap write is a write effect with no path: no envelope");
    assert.deepEqual(envelopeFor(envFacts([ALLOC(fsRes("/w/src/gen/out", { exists: true }))])), { write: "roots", exec: "program-only" }, "alloc on fs is a write where it allocates");
    assert.deepEqual(envelopeFor(envFacts([{ op: "use", res: { kind: "secret", name: "s" } }])), { write: "none", exec: "program-only" }, "using a secret is not a write");
});

test("K3: write roots only when EVERY write is a resolved, non-secret, non-root path that claims no top-level name", () => {
    const nested = fsRes("/w/src/gen/out.txt", { exists: true });
    const nestedNew = fsRes("/w/src/gen/out.txt", { exists: false });
    const topNew = fsRes("/w/.envrc", { exists: false, topLevel: true });
    const topInPlace = fsRes("/w/README.md", { exists: true, topLevel: true });
    const root = fsRes("/w", { exists: true, isRoot: true });
    const noPath = { kind: "fs", path: "x" };
    const secret = fsRes("/w/src/gen/.env", { exists: true, secret: true });
    const wantRoots = { write: "roots", exec: "program-only" };
    assert.deepEqual(envelopeFor(envFacts([W(nested)])), wantRoots, "a nested write");
    assert.deepEqual(envelopeFor(envFacts([W(nestedNew)])), wantRoots, "a nested write to a new file");
    assert.deepEqual(envelopeFor(envFacts([W(nested), W(nestedNew)])), wantRoots, "every write nested");
    assert.deepEqual(envelopeFor(envFacts([W(topInPlace)])), wantRoots, "an in-place write to an existing top-level file is not a name claim");
    assert.equal(envelopeFor(envFacts([W(topNew)])), undefined, "creating a top-level name is the floor's gap: no envelope");
    assert.equal(envelopeFor(envFacts([W(nested), W(topNew)])), undefined, "one top-level claim withholds it for the whole call");
    assert.equal(envelopeFor(envFacts([W(root)])), undefined, "a write whose path IS a root acts on the top level");
    assert.equal(envelopeFor(envFacts([W(noPath)])), undefined, "a write with no path argument cannot be judged");
    assert.equal(envelopeFor(envFacts([W(secret)])), undefined, "a secret path is outside every bound");
    assert.equal(envelopeFor(envFacts([W(nested), W(noPath)])), undefined, "one path-less write withholds it");
});

test("K3: write-names claims a top-level name whenever its place is not known to be below one", () => {
    const nested = fsRes("/w/src/gen/x", { exists: true });
    const top = fsRes("/w/src", { exists: true, topLevel: true });
    const root = fsRes("/w", { exists: true, isRoot: true });
    const unresolved = { kind: "fs", path: "x" };
    assert.deepEqual(envelopeFor(envFacts([W(nested, true)])), { write: "roots", exec: "program-only" }, "a names write below the top level");
    assert.equal(envelopeFor(envFacts([W(top, true)])), undefined, "a names write at the top level");
    assert.equal(envelopeFor(envFacts([W(root, true)])), undefined, "a names write on a root");
    assert.equal(envelopeFor(envFacts([W(unresolved, true)])), undefined, "a names write whose place was not resolved counts as a top-level claim");
});

test("K3: any claim of exec(process) means no envelope; every envelope this function returns is exec program-only", () => {
    const nested = fsRes("/w/src/gen/out.txt", { exists: true });
    assert.deepEqual(envelopeFor(envFacts([W(nested)])), { write: "roots", exec: "program-only" }, "no exec claim: program-only");
    assert.equal(envelopeFor(envFacts([W(nested), { op: "exec", res: { kind: "process" } }])), undefined, "runs-code: no envelope, runner or not");
    assert.equal(envelopeFor(envFacts([{ op: "exec", res: { kind: "process" } }])), undefined, "runs-code with no write");
    assert.equal(envelopeFor(envFacts([W(nested)], true)), undefined, "a runner starts programs no manifest describes: no envelope");
    assert.equal(envelopeFor(envFacts([], true)), undefined, "find -exec rm claims no write of its own; write none would fail rm as ok:false");
    assert.deepEqual(envelopeFor(envFacts([{ op: "exec", res: { kind: "heap", of: "unowned" } }])), { write: "none", exec: "program-only" }, "an exec that is not exec(process) does not by itself withhold");
    // `exec: "any"` is unreachable: the floor is no envelope at all, so exec is never narrowed on its own.
    for (const effects of [[], [R(fsRes("/w/a.txt"))], [W(fsRes("/w/src/gen/x", { exists: true }))], [ALLOC(fsRes("/w/src/gen/x", { exists: true }))], [{ op: "exec", res: { kind: "heap", of: "owned" } }]]) {
        for (const runner of [false, true]) {
            const env = envelopeFor(envFacts(effects, runner));
            if (env !== undefined) assert.equal(env.exec, "program-only", `exec: "any" is unreachable (${JSON.stringify(effects)}, runner ${runner})`);
        }
    }
});

test("K3: effects unknown means no envelope at all, even for a call the person approved", () => {
    assert.equal(envelopeFor(envFacts("unknown")), undefined);
    assert.equal(envelopeFor(envFacts("unknown", true)), undefined);
});

test("K3: a network write has no path to vouch for, so it withholds the envelope; a network read does not", () => {
    const nested = fsRes("/w/src/gen/out.txt", { exists: true });
    assert.equal(envelopeFor(envFacts([W(nested), { op: "write", res: { kind: "net", host: "example.com" } }])), undefined, "write to the network");
    assert.deepEqual(envelopeFor(envFacts([W(nested), { op: "read", res: { kind: "net", host: "example.com" } }])), { write: "roots", exec: "program-only" }, "read from the network");
    assert.equal(envelopeFor(envFacts([{ op: "write", res: { kind: "net", host: "*" } }])), undefined, "write to any host");
});

test("K3: the script cannot set or widen the envelope — there is no option for it", () => {
    refused([["ls"], { envelope: { write: "roots", exec: "any" } }], "BadRequest", /no option "envelope"/);
    refused([["ls"], { sandbox: "none" }], "BadRequest", /no option "sandbox"/);
    assert.deepEqual(parseShRun([["ls"]]), { argv: ["ls"], env: {} }, "positive control: the ordinary options still parse");
});

test("K3: the same facts derive the same envelope whoever approved them", () => {
    const f = shFacts(facts({ argv: ["cat", "a.txt"] }));
    const a = envelopeFor(f);
    const b = envelopeFor({ ...f, why: [...f.why] });
    assert.deepEqual(a, b);
    assert.deepEqual(a, { write: "none", exec: "program-only" });
});

test("K3: every shipped manifest vector gets an envelope only when it claims no top-level name", async () => {
    const { free, boundFor } = await import("../src/effects.ts");
    const B = boundFor("host-sandbox");
    const { readdirSync, readFileSync } = await import("node:fs");
    const dir = new URL("./fixtures/program-calls/", import.meta.url);
    const place = { roots: ["/w"] };
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
        const fx = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
        for (const c of fx.calls) {
            const paths = (c.pathArgs ?? []).map((arg, i) => {
                const given = c.argv[arg.arg] ?? ".";
                // A nested target: the envelope's job is the top level of the ROOTS, and these are below them.
                const path = given.startsWith("/") ? given : `/w/src/${given.replace(/^\.\//, "")}`;
                return { arg: arg.arg, given, path, inRoot: true, secret: false, exists: true };
            });
            const f = shFacts(facts({ argv: c.argv, paths, cwd: { path: "/w", inRoot: true }, repo: { root: "/w", reasons: [] }, repoConfigRunsCode: false }), null, place);
            const env = envelopeFor(f);
            const claimsTop = f.effects !== "unknown" && f.effects.some((e) => e.op === "write" && e.res.kind === "fs" && (e.res.topLevel === true && e.res.exists !== true || (e.res.names && (e.res.topLevel !== false || e.res.isRoot !== false))));
            if (claimsTop) assert.notEqual(env?.write, "roots", `${c.argv.join(" ")} claims a top-level name and must not get write: "roots"`);
            if (env?.write === "roots") {
                assert.equal(f.effects !== "unknown" && f.effects.some((e) => e.op === "write" || e.op === "alloc"), true, `${c.argv.join(" ")} has a write`);
                assert.equal(f.effects !== "unknown" && f.effects.every((e) => e.op !== "write" && e.op !== "alloc" || (e.res.kind === "fs" && e.res.inRoot === true && e.res.secret !== true && e.res.isRoot !== true && !(e.res.topLevel === true && e.res.exists !== true))), true,
                    `${c.argv.join(" ")} → roots only when every write is resolved and claims no top-level name`);
            }
        }
    }
});

test("K3: an older host is not sent an envelope; a K3 host is, only when it can hold one", () => {
    assert.equal(hostTakesEnvelope({ sandbox: { kind: "bwrap", available: true } }), false, "pre-K3: the key is absent");
    assert.equal(hostTakesEnvelope({ sandbox: { kind: "seatbelt", available: true } }), false, "pre-K3 on macOS too");
    assert.equal(hostTakesEnvelope({ sandbox: { kind: "seatbelt", available: true, landlockAbi: null } }), true, "K3 on macOS: seatbelt can hold any bound");
    assert.equal(hostTakesEnvelope({ sandbox: { kind: "bwrap", available: true, landlockAbi: 4 } }), true, "K3 on Linux with Landlock: a number");
    assert.equal(hostTakesEnvelope({ sandbox: { kind: "bwrap", available: true, landlockAbi: null } }), false, "Linux without Landlock reports the same null as macOS, and cannot hold program-only");
    assert.equal(hostTakesEnvelope({ sandbox: { kind: null, available: false, reason: "no", landlockAbi: null } }), false, "no sandbox kind: nothing to hold a bound");
});

test("K3: done.envelope is the only truth; an absent one is unknown, never narrow", () => {
    const out = { stdout: shOut({ ptr: "o", size: 0, sha256: "", truncated: false }, null, new Uint8Array()), stderr: shOut({ ptr: "e", size: 0, sha256: "", truncated: false }, null, new Uint8Array()) };
    const done = (over) => ({ event: "done", id: "c1", code: 0, signal: null, ok: true, timedOut: false, cancelled: false, durationMs: 3, stdout: {}, stderr: {}, ...over });
    const r = shResult(done({}), { placement: "host-sandbox" }, null, out);
    assert.equal(r.envelope, null, "an older host reported nothing: null, not a narrow claim");
    assert.equal(r.asked, undefined, "and nothing was asked");
    const applied = { write: "roots", exec: "program-only" };
    const asked = { write: "roots", exec: "program-only" };
    const r2 = shResult(done({ envelope: applied }), { placement: "host-sandbox" }, null, out, asked);
    assert.deepEqual(r2.envelope, applied);
    assert.deepEqual(r2.asked, asked);
    const r3 = shResult(done({ envelope: { write: "today", exec: "any" } }), { placement: "host-sandbox" }, null, out);
    assert.deepEqual(r3.envelope, { write: "today", exec: "any" }, "the floor has its own report name");
    assert.equal(r3.asked, undefined);
});

test("K3: the card's Sandbox applied line is the host's report, and a mismatch with what was asked for says so", () => {
    const f = shFacts(facts({ argv: ["cat", "a.txt"] }));
    const lines = shCardLines(f);
    assert.equal(lines.find((l) => l.label === "Sandbox applied"), undefined, "the approval card is shown before anything is applied");
    const unknown = shCardLines(f, null);
    const u = unknown.find((l) => l.label === "Sandbox applied");
    assert.deepEqual(u, { label: "Sandbox applied", value: "unknown (the host did not report it)" }, "an older host: unknown, without warn");
    const match = shCardLines(f, { write: "none", exec: "program-only" }, { write: "none", exec: "program-only" });
    assert.deepEqual(match.find((l) => l.label === "Sandbox applied"), { label: "Sandbox applied", value: "write none, exec program-only" });
    const floor = shCardLines(f, { write: "today", exec: "any" });
    assert.deepEqual(floor.find((l) => l.label === "Sandbox applied"), { label: "Sandbox applied", value: "write today, exec any" }, "nothing asked, floor applied: not a mismatch");
    const mismatch = shCardLines(f, { write: "today", exec: "any" }, { write: "roots", exec: "program-only" });
    const m = mismatch.find((l) => l.label === "Sandbox applied");
    assert.equal(m.warn, true, "asked for roots, got the floor: look twice");
    assert.match(m.value, /not the write roots, exec program-only that was asked for/);
});

// --- the held files: the answer lists at most SH_HIDDEN_SHOWN and counts the rest ---

test("hiddenSecrets: the result carries none from an older host, all of a short list, and the first 16 plus a count of a long one", () => {
    const out = { stdout: shOut({ ptr: "o", size: 0, sha256: "", truncated: false }, null, new Uint8Array()), stderr: shOut({ ptr: "e", size: 0, sha256: "", truncated: false }, null, new Uint8Array()) };
    const done = () => ({ event: "done", id: "c1", code: 0, signal: null, ok: true, timedOut: false, cancelled: false, durationMs: 3, stdout: {}, stderr: {} });
    const run = (hiddenSecrets) => shResult(done(), { placement: "host-sandbox", hiddenSecrets }, null, out);
    for (const none of [undefined, []]) { const r = run(none); assert.ok(!("hiddenSecrets" in r) && !("hiddenSecretsMore" in r), "nothing in the answer"); }
    assert.deepEqual(run(["/w/.env"]).hiddenSecrets, ["/w/.env"]);
    assert.equal(run(["/w/.env"]).hiddenSecretsMore, undefined);
    assert.equal(SH_HIDDEN_SHOWN, 16);
    const twenty = Array.from({ length: 20 }, (_, i) => `/w/p${i}/.env`);
    const r = run(twenty);
    assert.deepEqual(r.hiddenSecrets, twenty.slice(0, 16));
    assert.equal(r.hiddenSecretsMore, 4);
    assert.equal(run(twenty.slice(0, 16)).hiddenSecretsMore, undefined, "exactly 16 is complete");
});

// --- the protected-name tripwire (K3b): what changed during the call, reported, never "nothing" when unknown ---

test("K3b: done.protectedChanged reaches the result as the host's list; absent or malformed is null, never []", () => {
    const out = { stdout: shOut({ ptr: "o", size: 0, sha256: "", truncated: false }, null, new Uint8Array()), stderr: shOut({ ptr: "e", size: 0, sha256: "", truncated: false }, null, new Uint8Array()) };
    const done = (over) => ({ event: "done", id: "c1", code: 0, signal: null, ok: true, timedOut: false, cancelled: false, durationMs: 3, stdout: {}, stderr: {}, ...over });
    const at = (over) => shResult(done(over), { placement: "host-sandbox" }, null, out);
    const hook = { root: "/w", name: ".git/hooks/pre-commit", change: "created" };
    assert.strictEqual(at({}).protectedChanged, null, "an older host, or a done cut to fit: unknown");
    assert.deepEqual(at({ protectedChanged: [] }).protectedChanged, [], "nothing changed");
    assert.deepEqual(at({ protectedChanged: [hook] }).protectedChanged, [hook]);
    assert.equal(at({ protectedChanged: [hook] }).protectedChangedTruncated, undefined, "absent: complete");
    assert.equal(at({ protectedChanged: [hook], protectedChangedTruncated: true }).protectedChangedTruncated, true);
    assert.equal(at({ protectedChangedTruncated: true }).protectedChangedTruncated, undefined, "no list: nothing to call cut");
    for (const bad of [{ ...hook, change: "renamed" }, { root: "/w", change: "created" }, null, "x"]) {
        assert.strictEqual(at({ protectedChanged: [hook, bad] }).protectedChanged, null, `one bad entry (${JSON.stringify(bad)}) makes it unknown, never a shorter list`);
    }
    assert.strictEqual(at({ protectedChanged: { 0: hook } }).protectedChanged, null, "not an array");
    assert.deepEqual(Object.keys(at({ protectedChanged: [{ ...hook, extra: 1 }] }).protectedChanged[0]), ["root", "name", "change"], "only the three fields cross");
});

test("K3b: the outcome a step's ask keeps is cut at SH_CHANGES_SHOWN and then says it was cut", () => {
    const many = Array.from({ length: SH_CHANGES_SHOWN + 3 }, (_, i) => ({ root: "/w", name: `.git/hooks/h${i}`, change: "created" }));
    const r = { ran: "host-sandbox", envelope: { write: "today", exec: "any" }, protectedChanged: many, code: 0 };
    const o = shOutcome(r);
    assert.equal(o.protectedChanged.length, SH_CHANGES_SHOWN);
    assert.equal(o.protectedChangedTruncated, true);
    assert.deepEqual(Object.keys(o).sort(), ["envelope", "protectedChanged", "protectedChangedTruncated", "ran"], "nothing else of the result rides the step");
    const few = shOutcome({ ...r, protectedChanged: many.slice(0, 2), asked: { write: "roots", exec: "program-only" } });
    assert.equal(few.protectedChangedTruncated, undefined);
    assert.deepEqual(few.asked, { write: "roots", exec: "program-only" });
    assert.equal(shOutcome({ ...r, protectedChanged: [], protectedChangedTruncated: true }).protectedChangedTruncated, true, "the host's cut is kept");
    assert.strictEqual(shOutcome({ ...r, protectedChanged: null }).protectedChanged, null);
});

test("K3b: the card after the run says what changed DURING the call, warns on a change, and never reads unknown as none", () => {
    const base = { ran: "host-sandbox", envelope: { write: "roots", exec: "program-only" }, asked: { write: "roots", exec: "program-only" } };
    const prot = (o) => shOutcomeLines(o).find((l) => l.label === "Protected names");
    assert.deepEqual(prot({ ...base, protectedChanged: null }), { label: "Protected names", value: "unknown (the host did not report them)" });
    assert.deepEqual(prot({ ...base, protectedChanged: [] }), { label: "Protected names", value: "none changed during this call" });
    const one = prot({ ...base, protectedChanged: [{ root: "/w", name: ".envrc", change: "created" }, { root: "/w", name: ".git/config", change: "modified" }] });
    assert.equal(one.warn, true);
    assert.equal(one.value, "changed during this call in /w: .envrc created, .git/config modified", "one root named once");
    const two = prot({ ...base, protectedChanged: [{ root: "/a", name: ".envrc", change: "removed" }, { root: "/b", name: ".mcp.json", change: "created" }], protectedChangedTruncated: true });
    assert.equal(two.value, "changed during this call: /a/.envrc removed, /b/.mcp.json created, and more (the list was cut)");
    assert.deepEqual(shOutcomeLines({ ...base, protectedChanged: [] }).map((l) => l.label), ["Sandbox applied", "Protected names"]);
    assert.deepEqual(shOutcomeLines({ ...base, ran: "host-plain", protectedChanged: [] }).map((l) => l.label), ["Protected names"], "an unsandboxed call's card already says it ran as the person");
    const miss = shOutcomeLines({ ...base, envelope: { write: "today", exec: "any" }, protectedChanged: [] })[0];
    assert.equal(miss.warn, true, "the applied/asked mismatch is the same line the approval card's helper draws");
    assert.equal(envelopeMismatch(null, base.asked), false, "unknown is not a mismatch: it has its own words");
    assert.equal(envelopeMismatch({ write: "today", exec: "any" }, undefined), false, "nothing asked, the floor applied");
});

test("K3b: the changes text fits a length and says what it left out; a cut text never reads as the whole list", () => {
    const hooks = Array.from({ length: 12 }, (_, i) => ({ root: "/Users/me/src/proj", name: `.git/hooks/hook-${i}`, change: "created" }));
    const long = [{ root: "/" + "d".repeat(300), name: ".envrc", change: "modified" }];
    for (const [list, more] of [[hooks, false], [hooks, true], [hooks.slice(0, 1), false], [long, false], [[...long, ...hooks], true]]) {
        const whole = protectedChangesText(list, more);
        for (let max = 60; max <= 400; max++) {   // under 60 not even the count fits; the one caller passes 200
            const t = protectedChangesText(list, more, max);
            assert.ok(t.length <= max, `${t.length} > ${max}`);
            if (t === whole) continue;
            const named = list.filter((c) => t.includes(`${c.name} ${c.change}`)).length;
            const said = /, and (\d+)(\+?) more \(the list was cut\)$/.exec(t);
            const alone = /^changed during this call: (\d+)(\+?) protected names, unlisted$/.exec(t);
            assert.ok(said || alone, `"${t}" says what it left out`);
            if (said) assert.equal(named + Number(said[1]), list.length, `"${t}" counts the rest`);
            else assert.equal(Number(alone[1]), list.length, `"${t}" is the count alone`);
            assert.equal((said ?? alone)[2], more ? "+" : "", `"${t}": the host's own cut is N+, and only it`);
        }
    }
    assert.equal(protectedChangesText(hooks.slice(0, 2), false, 200), "changed during this call in /Users/me/src/proj: .git/hooks/hook-0 created, .git/hooks/hook-1 created", "it fits: unchanged");
});

test("ok is the manifest's answer codes, and a kill, a timeout, a cancel or a sandbox failure is never ok", () => {
    const out = { stdout: shOut({ ptr: "o", size: 0, sha256: "", truncated: false }, null, new Uint8Array()), stderr: shOut({ ptr: "e", size: 0, sha256: "", truncated: false }, null, new Uint8Array()) };
    const done = (over) => ({ event: "done", id: "c1", code: 0, signal: null, ok: true, timedOut: false, cancelled: false, durationMs: 3, stdout: {}, stderr: {}, ...over });
    const rg = planSpawn(parseShRun([["rg", "x"]]), S).description;
    assert.equal(shResult(done({ code: 1, ok: false }), { placement: "host-sandbox" }, rg, out).ok, true, "rg's 1 is an answer (no match)");
    assert.equal(shResult(done({ code: 1, ok: false }), { placement: "host-sandbox" }, null, out).ok, false, "unannotated: only 0");
    assert.equal(shResult(done({ code: 2 }), { placement: "host-sandbox" }, rg, out).ok, false);
    assert.equal(shResult(done({ code: null, signal: "SIGKILL" }), { placement: "host-sandbox" }, rg, out).ok, false);
    assert.equal(shResult(done({ timedOut: true }), { placement: "host-sandbox" }, rg, out).ok, false);
    assert.equal(shResult(done({ cancelled: true }), { placement: "host-sandbox" }, rg, out).ok, false);
    const sf = shResult(done({ code: null, error: { code: "SandboxFailed", message: "denied" } }), { placement: "host-sandbox" }, rg, out);
    assert.equal(sf.ok, false);
    assert.equal(sf.error, "SandboxFailed: denied");
    assert.equal(shResult(done({}), { placement: "host-plain" }, null, out).ran, "host-plain", "the result says where it ran");
});

test("every host error code maps to a wire code: enforcement is Refused, the caller's mistake is BadRequest, the rest Failed", () => {
    const want = {
        BadRequest: "BadRequest", NotConfigured: "Refused", BadRoot: "Refused", ProgramNotFound: "Refused", CwdOutsideRoots: "Refused",
        EnvRefused: "Refused", SecretUnavailable: "SecretHandle", Unsupported: "Refused", UnknownId: "Failed", UnknownPtr: "Failed",
        SandboxFailed: "Failed", SpawnFailed: "Failed", Busy: "Failed", Failed: "Failed", TooLarge: "TooLarge", Disconnected: "Failed",
    };
    for (const [h, w] of Object.entries(want)) assert.equal(wireCodeOf(h), w, h);
    assert.equal(wireCodeOf("SomethingNew"), "Failed", "a code from a newer host fails, never passes");
});

// --- a call that ran without asking: the card's words, under the step ---

test("a call that ran without asking says who allowed it, then exactly the lines its ask would have drawn", () => {
    const outcome = { ran: "host-sandbox", envelope: { write: "today", exec: "any" }, asked: { write: "roots", exec: "program-only" },
        protectedChanged: [{ root: "/w", name: ".envrc", change: "modified" }] };
    for (const [u, by] of [
        [{ by: "default", argv: ["ls"], outcome }, "the built-in default"],
        [{ by: "policy", policy: "tidy build", argv: ["find", "build", "-delete"], outcome }, 'the policy "tidy build"'],
        [{ by: "policy", argv: ["ls"], outcome }, "a policy (no label recorded)"],
    ]) {
        const lines = unaskedLines(u);
        assert.deepEqual(lines[0], { label: "Allowed by", value: by });
        assert.deepEqual(lines.slice(1), shOutcomeLines(outcome), "one function says it, so the card and this line never disagree");
    }
    assert.deepEqual(unaskedLines({ by: "default", argv: ["ls"], outcome: { protectedChanged: "not a list" } }).map((l) => l.label), ["Allowed by"], "an outcome of another shape still says who allowed it");
});

test("an unasked record that carries tilde entries shows them after who allowed it; one without draws none", () => {
    const tilde = [{ index: 1, from: "~/n.txt", to: "/h/n.txt" }];
    const lines = unaskedLines({ by: "default", argv: ["cat", "/h/n.txt"], tilde, outcome: {} });
    assert.deepEqual(lines.slice(0, 2), [{ label: "Allowed by", value: "the built-in default" }, { label: "~", value: "~/n.txt is /h/n.txt" }]);
    assert.ok(unaskedLines({ by: "default", argv: ["ls"], outcome: {} }).every((l) => l.label !== "~"));
});

test("an unasked record that carries held files shows a line each; one without draws none", () => {
    const lines = unaskedLines({ by: "default", argv: ["ls"], hiddenSecrets: ["/w/.env", "/w/.netrc"], outcome: {} });
    assert.deepEqual(lines.slice(1), [{ label: "Held", value: "/w/.env (unreadable to this call)" }, { label: "Held", value: "/w/.netrc (unreadable to this call)" }]);
    assert.ok(unaskedLines({ by: "default", argv: ["ls"], outcome: {} }).every((l) => l.label !== "Held"));
});

test("only a span that carries an unasked record with an argv is a line", () => {
    const u = { by: "default", argv: ["ls"], outcome: {} };
    assert.deepEqual(unaskedCalls([{ program: "ls", durationMs: 1 }, { program: "ls", durationMs: 1, unasked: u }, { program: "x", durationMs: 1, unasked: { by: "default" } }]), [u]);
    assert.deepEqual(unaskedCalls(undefined), []);
});

// --- the host client: seq, done, close ---

/** A port whose other end the test plays. */
function fakePort() {
    const sent = [];
    let onMsg, onClose;
    return {
        sent, port: { send: (m) => sent.push(m), onMessage: (cb) => { onMsg = cb; }, onClose: (cb) => { onClose = cb; } },
        reply: (m) => onMsg(m), close: (why) => onClose(why),
    };
}

test("answers are matched by seq in any order, and an error answer is a HostError with the host's code", async () => {
    const f = fakePort();
    const c = new HostClient(f.port);
    const a = c.hello(), b = c.spawn({ argv: ["ls"], cwd: "/w" });
    assert.deepEqual(f.sent.map((m) => m.call), ["hello", "spawn"]);
    f.reply({ seq: f.sent[1].seq, error: { code: "CwdOutsideRoots", message: "no" } });
    f.reply({ seq: f.sent[0].seq, value: { protocol: 1 } });
    f.reply({ seq: 999, value: "stray" });
    assert.deepEqual(await a, { protocol: 1 });
    await assert.rejects(b, (e) => e instanceof HostError && e.code === "CwdOutsideRoots");
});

test("start sends the envelope as `envelope`, and omits the key entirely when there is none", async () => {
    const f = fakePort();
    const c = new HostClient(f.port);
    void c.start("c1");
    void c.start("c2", { write: "roots", exec: "program-only" });
    void c.start("c3", { write: "none", exec: "any" });
    assert.deepEqual(f.sent.map((m) => m.args), [
        { id: "c1" },
        { id: "c2", envelope: { write: "roots", exec: "program-only" } },
        { id: "c3", envelope: { write: "none", exec: "any" } },
    ], "absent is the floor: no envelope key at all, never `envelope: null` (the host refuses null as malformed)");
});

test("owner and status are read calls: owner sends the pid and returns the host's answer, nobody's included", async () => {
    const f = fakePort();
    const c = new HostClient(f.port);
    const mine = c.owner(51240), nobody = c.owner(7), st = c.status();
    assert.deepEqual(f.sent.map((m) => [m.call, m.args]), [["owner", { pid: 51240 }], ["owner", { pid: 7 }], ["status", {}]]);
    const row = { owner: { session: "abc", harness: "claude-code" }, id: "r4", kind: "registered", pgid: 51234, host: "other", orphan: false };
    f.reply({ seq: f.sent[0].seq, value: row });
    f.reply({ seq: f.sent[1].seq, value: { owner: null } });
    f.reply({ seq: f.sent[2].seq, value: { running: [{ id: "r4", pid: 51234, owner: row.owner, startedMs: 1, kind: "registered", cpuMs: 1520 }], orphans: [] } });
    assert.deepEqual(await mine, row);
    assert.deepEqual(await nobody, { owner: null }, "a process no row reaches is nobody's");
    assert.equal((await st).running[0].cpuMs, 1520);
});

test("the worker never registers a process group: the client has no register, and nothing in src/ sends one", async () => {
    // SHELL.md, the ownership ruling of 2026-10-23: the worker only reads the owner table; `register` is for a
    // connection declaring processes it started itself, and a worker that could would hold a kill over them.
    const c = new HostClient(fakePort().port);
    assert.equal(c.register, undefined);
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const { join } = await import("node:path");
    const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
    const senders = walk(new URL("../src", import.meta.url).pathname)
        .filter((p) => /\.(ts|tsx|mjs|js)$/.test(p) && /\bcall\(\s*["'`]register["'`]/.test(readFileSync(p, "utf8")));
    assert.deepEqual(senders, []);
});

test("a done event that arrives before anyone waits is kept and claimed once", async () => {
    const f = fakePort();
    const c = new HostClient(f.port);
    f.reply({ event: "done", id: "c1", code: 0 });
    assert.equal((await c.waitDone("c1")).code, 0);
    const again = c.waitDone("c1");
    f.reply({ event: "done", id: "c1", code: 7 });
    assert.equal((await again).code, 7, "the second wait gets the next event, not the stale one");
});

test("when the port closes every pending call and waiter fails Disconnected, and so does every later call", async () => {
    const f = fakePort();
    const c = new HostClient(f.port);
    const pending = c.start("c1"), waiting = c.waitDone("c1");
    f.close("host exited");
    for (const p of [pending, waiting, c.hello(), c.waitDone("c2")]) await assert.rejects(p, (e) => e.code === "Disconnected" && /host exited/.test(e.message));
    assert.equal(c.isClosed, true);
    const g = fakePort();
    g.port.send = () => { throw new Error("Attempting to use a disconnected port object"); };
    await assert.rejects(new HostClient(g.port).hello(), (e) => e.code === "Disconnected");
});

test("a read asks for at most one chunk, from a non-negative whole offset; bytes come back from base64", () => {
    const f = fakePort();
    const c = new HostClient(f.port);
    void c.read("out:1", -5.5, 10 * READ_CHUNK);
    assert.deepEqual(f.sent[0].args, { ptr: "out:1", offset: 0, length: READ_CHUNK });
    assert.deepEqual([...bytesOf({ $bytes: "aGk=" })], [104, 105]);
});
