// secret-scrub-crossings.test.mjs — a registered secret never crosses from the worker into a script or a model
// (SECRET_HANDLES.md, "The scrub as built"): each crossing the spec names, one section each, against a registry set in
// memory and the fake native host. The pure matching is tests/secret-registry.test.mjs; the page-started seat is at the end.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fakeNativeHost } from "./fake-native-host.mjs";

const require = createRequire(import.meta.url);
const T = { timeout: 20000 };

const VALUE = "REALSECRET-4b1d-77";
const NAME = "PLUG_PASSWORD";
const MARK = `[REDACTED:${NAME}]`;
/** No text a script or model gets may hold the value, or any front of it long enough to mean something. */
const leaks = (s) => typeof s === "string" && (s.includes(VALUE) || s.includes(VALUE.slice(0, 6)));

// The worker's chrome, as much of it as sw-shell.ts, sw-shell-call.ts, sw-scrub.ts and sw-secret-registry.ts use.
const sync = { shellEnabled: true, shellRoots: ["/w/s0"], shellSandbox: true, shellPath: [], chatUrl: "http://host/api/chat/completions", apiKey: "sk-test-config-key" };
let native = null;
globalThis.chrome = {
    runtime: {
        id: "ext-id", lastError: undefined, onMessage: { addListener() {} }, getURL: (p) => p,
        connectNative: (name) => {
            const onMsg = [], onDisc = [];
            let closed = false;
            const end = { send: (m) => { if (!closed) setTimeout(() => { for (const f of onMsg) f(JSON.parse(JSON.stringify(m))); }, 0); }, close: () => { closed = true; } };
            const receive = native ? native(name, end) : null;
            return { name, postMessage: (m) => receive?.(JSON.parse(JSON.stringify(m))), disconnect: () => { closed = true; },
                onMessage: { addListener: (f) => onMsg.push(f) }, onDisconnect: { addListener: (f) => onDisc.push(f) } };
        },
    },
    storage: {
        local: { get: async (d) => ({ ...(d ?? {}) }), set: async () => {}, remove: async () => {} },
        sync: { get: async (d) => ({ ...(d ?? {}), ...sync }), set: async () => {} },
        session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        onChanged: { listeners: [], addListener(f) { this.listeners.push(f); } },
    },
};
const { _setRegistryForTest, _coldRegistryForTest, registryReady } = await import("../src/sw/sw-secret-registry.ts");
const { forModel, forModelHistory, forLive, forPerson, redactedNote } = await import("../src/sw/sw-scrub.ts");
const { shRun, shRead, SH_READ_MAX } = await import("../src/sw/sw-shell-call.ts");
const { SH_HEAD_BYTES } = await import("../src/shell/sh-call.ts");
const { TokenStore } = await import("../src/pointers/token-pipe.ts");
const { runAgentLoop } = await import("../src/agent/agent-loop.ts");

_setRegistryForTest([{ name: NAME, value: VALUE }]);

let rootN = 0;
/**
 * A fresh fake host whose calls print `out`.
 * @param out the program's stdout
 */
function hostPrinting(out) {
    const host = fakeNativeHost({ done: () => ({ out, err: "", code: 0 }) });
    native = host.onNative;
    sync.shellRoots = [`/w/s${++rootN}`];
    return host;
}
const ctxFor = (runId) => ({ runId, seq: 3, local: { step: 1, seq: 3 }, signal: new AbortController().signal, tokens: new TokenStore() });

// --- forModel: a tool result bound for the model ---

test("forModel replaces each registered value with its marker and counts it; the note names and counts, never the value", async () => {
    const r = await forModel(`url=http://u:${VALUE}@10.0.0.1 and again ${encodeURIComponent(VALUE)}`);
    assert.equal(r.text, `url=http://u:${MARK}@10.0.0.1 and again ${MARK}`);
    assert.deepEqual(r.counts, { [NAME]: 2 });
    assert.equal(redactedNote(r.counts), `\n[2 secrets redacted (${NAME})]`);
    assert.equal(redactedNote({}), "");
    // The config's own secret is still taken out beside it.
    assert.ok(!(await forModel("key sk-test-config-key")).text.includes("sk-test-config-key"));
});

// --- the run log's key: the person's view keeps the config's secrets, never a registered value ---

test("forPerson takes out a registered value and leaves the backend's own key as the run log keeps it", () => {
    const t = forPerson(`key sk-test-config-key and ${VALUE}`);
    assert.equal(t, `key sk-test-config-key and ${MARK}`);
});

// --- the ml.sh head, and what the run's token store keeps ---

test("an ml.sh head reaches the script with the marker, and the token store keeps the scrubbed head", T, async () => {
    hostPrinting(`DSN=postgres://app:${VALUE}@db/x\n`);
    const ctx = ctxFor("run-head");
    const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
    assert.ok("ok" in r, JSON.stringify(r).slice(0, 300));
    assert.equal(r.ok.stdout.text, `DSN=postgres://app:${MARK}@db/x\n`);
    const kept = ctx.tokens.get(r.ok.stdout.token);
    assert.ok(kept && !leaks(String(kept.out)), String(kept?.out));
});

test("a cut head whose last bytes begin a registered value holds them back, so no front of it shows", T, async () => {
    const pad = "a".repeat(SH_HEAD_BYTES - 6);
    hostPrinting(`${pad}${VALUE} and more after it\n`);
    const r = await shRun(ctxFor("run-cut"), [["ls"], { expectMs: 5000 }]);
    assert.ok("ok" in r);
    assert.equal(r.ok.stdout.complete, false);
    assert.ok(!r.ok.stdout.text.includes(VALUE.slice(0, 6)), r.ok.stdout.text.slice(-80));
    assert.match(r.ok.stdout.text, /… \[first \d+ of \d+ bytes\]$/);
});

test("a cut head whose last bytes begin an unregistered GitHub token holds them back, so no front of its body shows", T, async () => {
    const body = "Ab3dEf6hIj".repeat(6);
    for (const [prefix, n] of [["ghp_", 36], ["github_pat_", 40]]) {
        // The head ends 30 characters into the token's body: short of the shape's minimum, so the shape alone never matches it.
        const pad = `${"a".repeat(SH_HEAD_BYTES - prefix.length - 31)} `;
        hostPrinting(`${pad}${prefix}${body.slice(0, n)} and more after it\n`);
        const r = await shRun(ctxFor(`run-cut-${prefix}`), [["ls"], { expectMs: 5000 }]);
        assert.ok("ok" in r);
        assert.equal(r.ok.stdout.complete, false);
        assert.ok(!r.ok.stdout.text.includes(prefix) && !r.ok.stdout.text.includes(body.slice(0, 8)), r.ok.stdout.text.slice(-80));
        assert.ok(r.ok.stdout.text.startsWith(pad), "only the token's front is held back");
        assert.match(r.ok.stdout.text, /… \[first \d+ of \d+ bytes\]$/);
    }
});

test("a whole output that ends in a short ghp_ run reads as printed and is complete: nothing follows it, so it is no token's front", T, async () => {
    // The model reads `token ghp_abc` as the program printed it: three characters cannot be a token (the shape needs 36),
    // and with the whole output in the head no later read can join them to more. `complete` is true because it is.
    hostPrinting("token ghp_abc");
    const r = await shRun(ctxFor("run-whole-short"), [["ls"], { expectMs: 5000 }]);
    assert.ok("ok" in r);
    assert.equal(r.ok.stdout.complete, true);
    assert.equal(r.ok.stdout.text, "token ghp_abc");
});

// --- a cut head, then a read from where its note says it ends: nothing skipped, nothing doubled ---

/**
 * Run `out`, then read on from the offset the head's note names to the end, and join the two as the model would.
 * @param runId the run
 * @param out the program's stdout
 * @returns the head's text without its note, N, the joined text, and the head as returned
 */
async function headThenRest(runId, out) {
    hostPrinting(out);
    const ctx = ctxFor(runId);
    const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
    assert.ok("ok" in r, JSON.stringify(r).slice(0, 300));
    assert.equal(r.ok.stdout.complete, false);
    const m = /… \[first (\d+) of (\d+) bytes\]$/.exec(r.ok.stdout.text);
    assert.ok(m, r.ok.stdout.text.slice(-80));
    const n = Number(m[1]), size = Number(m[2]);
    assert.equal(size, Buffer.byteLength(out));
    const head = r.ok.stdout.text.slice(0, m.index);
    let rest = "";
    for (let at = n; at < size;) {
        const x = await shRead(ctx, [r.ok.stdout.token, { offset: at, length: Math.min(SH_READ_MAX, size - at) }]);
        assert.ok("ok" in x, JSON.stringify(x));
        rest += x.ok.text;
        at += x.ok.length;
    }
    return { head, n, joined: head + rest };
}

test("a cut head held back at a short ghp_ run: its note's N is where the held bytes start, and head + read is the output byte for byte", T, async () => {
    const pad = "a".repeat(SH_HEAD_BYTES - 7);
    const out = `${pad} ghp_abcd xyz rest\n`;   // the head ends at "ghp_ab": held, it is no token, and the read gives it back
    const { head, n, joined } = await headThenRest("run-n-short", out);
    assert.equal(head, `${pad} `);
    assert.equal(n, Buffer.byteLength(`${pad} `), "N is the raw offset where the head's text ends");
    assert.equal(joined, out);
});

test("a cut head held back at a registered value's front: head + read is the whole output scrubbed in one pass", T, async () => {
    const pad = "a".repeat(SH_HEAD_BYTES - 6);
    const out = `${pad}${VALUE} and more after it\n`;
    const { joined } = await headThenRest("run-n-value", out);
    assert.equal(joined, (await forModel(out)).text);
    assert.ok(!leaks(joined));
});

test("a cut head held back at a GitHub token that completes after the cut: head + read reads it as the marker, once", T, async () => {
    const pad = "a".repeat(SH_HEAD_BYTES - 15);
    const out = `${pad} ghp_${"Ab3dEf6hIj".repeat(4).slice(0, 36)} after it\n`;
    const { joined } = await headThenRest("run-n-token", out);
    assert.equal(joined, (await forModel(out)).text);
    assert.equal(joined.split("[a GitHub token]").length, 2);
});

test("a registered value replaced inside the head and another held at its end: N counts the raw bytes, not the marker's", T, async () => {
    const pad = "a".repeat(SH_HEAD_BYTES - VALUE.length - 20);
    const out = `x${VALUE}${pad.slice(1)}${"b".repeat(14)}${VALUE} tail\n`;
    const { joined } = await headThenRest("run-n-both", out);
    assert.equal(joined, (await forModel(out)).text);
    assert.ok(!leaks(joined));
});

test("a cut inside a multi-byte character: the head stops before it, N is its first byte, and head + read is the output", T, async () => {
    for (const into of [1, 2]) {   // the cut after the first or second of the € sign's three bytes
        const pad = "a".repeat(SH_HEAD_BYTES - into);
        const out = `${pad}€ rest\n`;
        const { head, n, joined } = await headThenRest(`run-n-euro-${into}`, out);
        assert.equal(head, pad);
        assert.ok(!head.includes("\uFFFD"), "no replacement character for a cut the program did not make");
        assert.equal(n, pad.length);
        assert.equal(joined, out);
    }
});

test("a held tail and a partial character at one cut: both are left to the read, and head + read is the output", T, async () => {
    // A space before the token: the shape needs a word boundary before "gh", so "aaaghp_ab" is no token's front.
    const pad = `${"a".repeat(SH_HEAD_BYTES - 9)} `;
    const out = `${pad}ghp_ab€ rest\n`;   // the cut lands two bytes into the €, right behind "ghp_ab"
    const { head, n, joined } = await headThenRest("run-n-both-cuts", out);
    assert.equal(head, pad);
    assert.equal(n, pad.length);
    assert.equal(joined, out);
});

test("a head is held back by its RAW text: a marker's \"]\" before \"tail-s\" begins no form, so nothing is held, and head + read is the one pass", T, async () => {
    // A second registered value starts with "]". Read on the scrubbed text, "[REDACTED:PLUG_PASSWORD]tail-s" ends in the
    // front of "]tail-secret-9f3c", and #2243 withheld it. The raw text is "…-77tail-s": no form begins there, the one pass
    // shows "tail-secret" too, and the head now holds nothing (the cut is decided on the raw text, heldCut).
    const B = "]tail-secret-9f3c";
    _setRegistryForTest([{ name: NAME, value: VALUE }, { name: "TAIL_PW", value: B }]);
    try {
        const pad = "a".repeat(SH_HEAD_BYTES - VALUE.length - 6);
        const out = `${pad}${VALUE}tail-secret and more\n`;
        const { head, joined } = await headThenRest("run-n-in-marker", out);
        // "tail-" shows; the last "s" is held only because it could begin the config's API key (sk-test-config-key).
        assert.ok(head.endsWith(`${MARK}tail-`) && !leaks(head), head.slice(-40));
        assert.equal(joined, (await forModel(out)).text);
    } finally { _setRegistryForTest([{ name: NAME, value: VALUE }]); }
});

test("a replaced value that itself ends in \"]\" at the cut, before a form that starts with \"]\": N is A's raw start, and head + read is the one pass", T, async () => {
    // reviews-1's probe on #2243. A = "pw-9zQ]" and B = "]tail-secret-9f3c" overlap at the "]": one pass merges them
    // ("[REDACTED:A_PW][REDACTED:TAIL_PW]"). The raw head ends in "]", the front of B, and A crosses that cut, so the
    // head stops before A; the read from N finds A and B whole.
    const A = "pw-9zQ]", B = "]tail-secret-9f3c";
    _setRegistryForTest([{ name: NAME, value: VALUE }, { name: "A_PW", value: A }, { name: "TAIL_PW", value: B }]);
    try {
        const pad = "a".repeat(SH_HEAD_BYTES - A.length - 1);
        const out = `${pad} ${A}tail-secret-9f3c and more\n`;
        const { head, n, joined } = await headThenRest("run-n-marker-end", out);
        assert.equal(n, SH_HEAD_BYTES - A.length, "N is where A starts");
        assert.equal(head, `${pad} `);
        const one = (await forModel(out)).text;
        assert.ok(one.includes("[REDACTED:A_PW][REDACTED:TAIL_PW] and more"), one.slice(-60));
        assert.equal(joined, one);
    } finally { _setRegistryForTest([{ name: NAME, value: VALUE }]); }
});

// --- a cut at a GitHub-token boundary: the head holds what may go on, so head + read is the one pass ---

/** Every token-shaped run and registered value the one-pass scrub hides is hidden in the join too. */
const TOKEN_RUN = /gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}/g;
function hidesAtLeast(joined, onePass) {
    assert.ok(!leaks(joined), joined.slice(-80));
    for (const m of joined.matchAll(TOKEN_RUN)) assert.ok(onePass.includes(m[0]), `the join shows a token run the one pass hides: ${m[0].slice(0, 12)}…`);
}
const BODY36 = "Ab3dEf6hIj".repeat(4).slice(0, 36);

test("a head ending in \"gh\" holds it (any part of a token's prefix), so head + read is the one pass", T, async () => {
    // Before the glued-token repair "gh" was not held, and the join read " gh[a GitHub token]".
    const pad = "a".repeat(SH_HEAD_BYTES - 3);
    const out = `${pad} ghp_${BODY36} after\n`;
    const { head, joined } = await headThenRest("run-limit-gh", out);
    assert.equal(head, `${pad} `);
    assert.equal(joined, (await forModel(out)).text);
});

test("a token run that reaches the head's end is held whole (it may go on), so head + read is the one pass", T, async () => {
    // A 300-character run: one pass matches its first 255 body characters and shows the rest as text. Before the repair
    // the head matched its front and the read matched it again, two markers.
    const run = "Ab3dEf6hIj".repeat(30);
    const pad = "a".repeat(SH_HEAD_BYTES - 45);
    const out = `${pad} ghp_${run} after\n`;
    const { head, joined } = await headThenRest("run-limit-run", out);
    const one = (await forModel(out)).text;
    assert.equal(head, `${pad} `);
    assert.equal(one.split("[a GitHub token]").length, 2);
    assert.equal(joined, one);
});

test("a token glued after a registered value: the one pass marks both, and head + read is the one pass", T, async () => {
    // On main the one pass looked for tokens BEFORE the registry, when "…77ghp_" has no word boundary: the token showed.
    const pad = "a".repeat(SH_HEAD_BYTES - 6);
    const out = `${pad}${VALUE}ghp_${BODY36} after\n`;
    const { joined } = await headThenRest("run-limit-glued", out);
    const one = (await forModel(out)).text;
    assert.ok(one.endsWith(`${MARK}[a GitHub token] after\n`), one.slice(-60));
    assert.equal(joined, one);
});

test("a merged span at the cut (a value whose \"gh\" begins a token cut in its body): the head stops before the value, and head + read is the one pass", T, async () => {
    // Held on the SCRUBBED text, the head read "[REDACTED:GH_PW]p_<body front>": the value's marker took the token's
    // "gh", tokenTail saw no prefix, and 12 characters of the token's body showed. Decided on the raw text, the cut
    // moves back past the value, which crosses it.
    _setRegistryForTest([{ name: NAME, value: VALUE }, { name: "GH_PW", value: "Secret-77gh" }]);
    try {
        const pad = "a".repeat(SH_HEAD_BYTES - "Secret-77ghp_".length - 10 - 1);
        const out = `${pad} Secret-77ghp_${BODY36} after\n`;   // the cut lands 10 characters into the token's body
        const { head, joined } = await headThenRest("run-merged-cut", out);
        assert.equal(head, `${pad} `);
        assert.ok(!head.includes(BODY36.slice(0, 6)) && !head.includes("p_"), head.slice(-30));
        const one = (await forModel(out)).text;
        assert.ok(one.endsWith("[REDACTED:GH_PW][a GitHub token] after\n"), one.slice(-60));
        assert.equal(joined, one);
    } finally { _setRegistryForTest([{ name: NAME, value: VALUE }]); }
});

test("a cut inside the config's API key: the head holds its front, and head + read is the one pass", T, async () => {
    // The read's range scrub matches the registry and the token shape, not the config's fields: only the head's hold keeps
    // "sk-test-con" out of the head, where neither scrub would know it.
    for (const k of [1, 2, 5, 11, 17]) {
        const pad = "a".repeat(SH_HEAD_BYTES - 1 - k);
        const out = `${pad} sk-test-config-key and more\n`;
        const { head, joined } = await headThenRest(`run-cfg-cut-${k}`, out);
        assert.equal(head.length, pad.length + 1, `cut ${k} characters into the key: ${JSON.stringify(head.slice(-20))}`);
        const one = (await forModel(out)).text;
        assert.ok(joined === one, `cut ${k}: ${JSON.stringify(joined.slice(-60))} vs ${JSON.stringify(one.slice(-60))}`);
    }
});

test("a head that is all one merged span is held whole: N is 0, the head empty, the note parses, and reads from 0 make progress to the end", T, async () => {
    // The hold's bound (SECRET_HANDLES.md): the cut moves back past every hit it would split, so an output that is one
    // run of overlapping hits from its first byte holds the whole head. "abababab" occurs at every even offset of "ab"×40000.
    _setRegistryForTest([{ name: NAME, value: VALUE }, { name: "AB_PW", value: "abababab" }]);
    try {
        const out = "ab".repeat(40000);
        hostPrinting(out);
        const ctx = ctxFor("run-all-one-span");
        const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
        assert.ok("ok" in r, JSON.stringify(r).slice(0, 300));
        assert.equal(r.ok.stdout.complete, false);
        const m = /… \[first (\d+) of (\d+) bytes\]$/.exec(r.ok.stdout.text);
        assert.ok(m, r.ok.stdout.text.slice(-80));
        assert.equal(Number(m[1]), 0);
        assert.equal(Number(m[2]), out.length);
        assert.equal(r.ok.stdout.text.slice(0, m.index), "");
        let rest = "", reads = 0;
        for (let at = 0; at < out.length;) {
            const x = await shRead(ctx, [r.ok.stdout.token, { offset: at, length: Math.min(SH_READ_MAX, out.length - at) }]);
            assert.ok("ok" in x, JSON.stringify(x));
            assert.ok(x.ok.length > 0, `a read at ${at} made no progress`);
            assert.ok(++reads <= Math.ceil(out.length / SH_READ_MAX), "more reads than the output's raw bytes need");
            rest += x.ok.text;
            at += x.ok.length;
        }
        // Each read lies inside the one span, so each writes its marker and nothing of the run.
        assert.match(rest, /^(\[REDACTED:AB_PW\])+$/);
        assert.equal((await forModel(out)).text, "[REDACTED:AB_PW]");
    } finally { _setRegistryForTest([{ name: NAME, value: VALUE }]); }
});

test("property: over seeded outputs cut at the head, head + read is the whole output scrubbed in one pass", T, async () => {
    // Every token has a fresh body, so a front of one shown in the head is a front of no other text; values overlap one
    // another and the tokens. reviews-1 (#2243): the earlier version of this row stayed green with tokenTail dropped,
    // since its token fronts were short; a cut inside a fresh 36-character body is now among the seeds.
    const values = [[NAME, VALUE], ["A_PW", "pw-9zQ]"], ["TAIL_PW", "]tail-secret-9f3c"], ["GH_PW", "Secret-77gh"]];
    _setRegistryForTest(values.map(([name, value]) => ({ name, value })));
    try {
        let seed = 0x2243;
        const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
        const AN = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
        const token = () => `gh${"pousr"[rnd(5)]}_${Array.from({ length: 36 + rnd(20) }, () => AN[rnd(62)]).join("")}`;
        // reviews-1 (#2249): a github_pat_ body takes "_", so it may hold another github_pat_ or ghp_ prefix, and where a
        // scan starts then changed what it matched. These bodies hold such prefixes among fresh characters.
        const pat = () => {
            let b = "";
            for (const n = 22 + rnd(50); b.length < n;) b += rnd(5) ? `${AN}_`[rnd(63)] : ["github_pat_", "ghp_", "gh"][rnd(3)];
            return `github_pat_${b}`;
        };
        // And reviews-1's probe, its lengths drawn: a body long enough that a nested github_pat_ reaches past the outer
        // match's end, over a ghp_ prefix a scan from the outer match's start never sees.
        const fresh = (n) => Array.from({ length: n }, () => AN[rnd(62)]).join("");
        const nested = () => `github_pat_${fresh(5 + rnd(36))}github_pat_${fresh(200 + rnd(61))}ghp_${fresh(40 + rnd(81))}`;
        for (let i = 0; i < 80; i++) {
            // The config's API key (its form `sk-test-config-key`, set in `sync` above) is among the parts, and its fronts.
            const parts = [...values.map(([, v]) => v), token(), token(), pat(), pat(), nested(), "sk-test-config-key", "sk-te", "s", "gh", "g", "]", "€", "é", "𝄞", " ", "x", "_", "word", "\n"];
            let tail = "";
            while (tail.length < 700) tail += parts[rnd(parts.length)];
            // The cut lands up to 120 characters into the tail: inside a value, a token's prefix or its body, or a character.
            // In every other case it lands 300 to 420 in, so the read's window (the margin, 266, before the cut) starts
            // inside the tail's tokens, not in the padding: a scan whose matches depend on where it starts differs there.
            const deep = i % 2 ? 300 : 0;
            const out = `${"a".repeat(SH_HEAD_BYTES - 1 - deep - rnd(120))} ${tail}`;
            const { joined } = await headThenRest(`run-prop-${i}`, out);
            const one = (await forModel(out)).text;
            hidesAtLeast(joined, one);
            if (joined !== one) {
                let d = 0;
                while (joined[d] === one[d]) d++;
                assert.fail(`seed case ${i}: raw ${JSON.stringify(out.slice(SH_HEAD_BYTES - 60, SH_HEAD_BYTES + 60))}\n joined ${JSON.stringify(joined.slice(d - 40, d + 60))}\n one    ${JSON.stringify(one.slice(d - 40, d + 60))}`);
            }
        }
    } finally { _setRegistryForTest([{ name: NAME, value: VALUE }]); }
});

test("a github_pat_ body holding another github_pat_, then a ghp_ token, cut in the first: head + read is the one pass, and no body shows", T, async () => {
    // reviews-1's probe (#2249): the head answered N=65517 and the read from N returned "[a GitHub token]" and 77 c's of
    // the ghp_ token, whose prefix the read's window parsed as part of the nested github_pat_.
    const probe = `github_pat_${"a".repeat(20)}github_pat_${"a".repeat(228)}ghp_${"c".repeat(100)} end`;
    const pad = `${"x".repeat(SH_HEAD_BYTES - 20)} `;
    const out = `${pad}${probe}\n`;
    const { head, joined } = await headThenRest("run-nested-pat", out);
    const one = (await forModel(out)).text;
    assert.equal(head, pad);
    assert.equal(one, `${pad}[a GitHub token] end\n`);
    assert.equal(joined, one);
});

// --- ml.sh.read: a range, widened by the margin ---

test("a read range that cuts the config's API key shows no front or back of it", T, async () => {
    // Until the read's range scan took the config's forms, scrubRange matched the registry and the token shape only, and
    // forModel then saw the range's part of the key, never the whole: both cuts below showed it.
    const KEY = "sk-test-config-key";
    const pad = "b".repeat(SH_HEAD_BYTES + 100);
    hostPrinting(`${pad}${KEY}${"c".repeat(200)}`);
    const ctx = ctxFor("run-read-config");
    const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
    assert.ok("ok" in r);
    const at = pad.length;
    for (const [offset, length] of [[at - 10, 14], [at + 4, 30]]) {
        const x = await shRead(ctx, [r.ok.stdout.token, { offset, length }]);
        assert.ok("ok" in x, JSON.stringify(x));
        assert.ok(!x.ok.text.includes("sk-t") && !x.ok.text.includes("config-key"), x.ok.text);
    }
});

test("a token whose body ends in \"sk\", glued before the config's API key: a read shows neither, and the read's margin widens by the config's forms", T, async () => {
    // The token's greedy body takes the key's "sk"; scanned apart, the range's token marker left "-test-config-key" for a
    // forModel that no longer saw the key whole. No range edge is needed: one read over both.
    const body = "Ab3dEf6hIj".repeat(4);
    const pad = "a".repeat(SH_HEAD_BYTES + 200);
    hostPrinting(`${pad} ghu_${body}sk-test-config-key end\n`);
    const ctx = ctxFor("run-read-token-key");
    const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
    const x = await shRead(ctx, [r.ok.stdout.token, { offset: pad.length - 10, length: 200 }]);
    assert.ok("ok" in x, JSON.stringify(x));
    assert.ok(x.ok.text.includes("[a GitHub token][API key] end"), x.ok.text);
    assert.ok(!x.ok.text.includes("config-key") && !x.ok.text.includes(body.slice(0, 8)), x.ok.text);
});

test("a config value whose forms leave the read under its least range is refused, closed, naming no part of it", T, async () => {
    const saved = sync.apiKey;
    try {
        sync.apiKey = `sk-${"\u8a9e".repeat(SH_READ_MAX / 16)}`;   // percent-encoded, 9 characters each: past half the cap
        hostPrinting(`${"a".repeat(SH_HEAD_BYTES + 100)} end\n`);
        const ctx = ctxFor("run-read-long-config");
        const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
        const x = await shRead(ctx, [r.ok.stdout.token, { offset: 0, length: 100 }]);
        assert.ok("error" in x || "refused" in x || !("ok" in x), JSON.stringify(x).slice(0, 300));
        assert.match(JSON.stringify(x), /too long to scrub a range/);
        assert.ok(!JSON.stringify(x).includes("\u8a9e") && !JSON.stringify(x).includes("語"), "the refusal names no part of the value");
    } finally { sync.apiKey = saved; }
});

test("a read range that cuts a registered value shows its marker, never a front or back of it, and says it scrubbed", T, async () => {
    const pad = "b".repeat(SH_HEAD_BYTES + 100);
    const text = `${pad}${VALUE}${"c".repeat(200)}`;
    hostPrinting(text);
    const ctx = ctxFor("run-read");
    const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
    assert.ok("ok" in r);
    const at = pad.length;
    // Two ranges that split the value between them, and one that holds it whole.
    const left = await shRead(ctx, [r.ok.stdout.token, { offset: at - 10, length: 14 }]);
    const right = await shRead(ctx, [r.ok.stdout.token, { offset: at + 4, length: 30 }]);
    for (const x of [left, right]) {
        assert.ok("ok" in x, JSON.stringify(x));
        assert.ok(!leaks(x.ok.text) && !x.ok.text.includes(VALUE.slice(4, 12)), x.ok.text);
        assert.ok(x.ok.text.includes(MARK), x.ok.text);
        assert.equal(x.ok.scrubbed, 1);
        assert.equal(x.ok.offset, x === left ? at - 10 : at + 4, "offset stays the raw byte offset");
    }
    const clean = await shRead(ctx, [r.ok.stdout.token, { offset: 0, length: 10 }]);
    assert.equal(clean.ok.text, "bbbbbbbbbb");
    assert.equal(clean.ok.scrubbed, undefined);
});

test("a read range that starts inside a multi-byte character ends where the range ends, not in the margin", T, async () => {
    const pad = "b".repeat(SH_HEAD_BYTES + 100);
    hostPrinting(`${pad}€${"A".repeat(20)}${"B".repeat(50)}`);
    const ctx = ctxFor("run-read-utf8");
    const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
    // Byte pad+1 is inside the three-byte "€"; 20 bytes from there are its two continuation bytes and 18 "A"s.
    const x = await shRead(ctx, [r.ok.stdout.token, { offset: pad.length + 1, length: 20 }]);
    assert.ok("ok" in x, JSON.stringify(x));
    assert.equal(x.ok.text, `€${"A".repeat(18)}`, "the straddled character whole, and not one character past the range");
});

test("a binary read range comes back as scrubbed bytes with scrubbed: n", T, async () => {
    const pad = "\u0000\u0001\u0002".repeat(SH_HEAD_BYTES / 3 + 50);
    hostPrinting(`${pad}${VALUE}\u0000\u0000`);
    const ctx = ctxFor("run-bin");
    const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
    const x = await shRead(ctx, [r.ok.stdout.token, { offset: Buffer.byteLength(pad) - 4, length: 40 }]);
    assert.ok("ok" in x && x.ok.bytes, JSON.stringify(x).slice(0, 200));
    const got = Buffer.from(x.ok.bytes.$bytes, "base64").toString("latin1");
    assert.ok(!got.includes(VALUE.slice(0, 6)) && got.includes(MARK), JSON.stringify(got));
    assert.equal(x.ok.scrubbed, 1);
});

test("a binary read range holding an unregistered GitHub token reads [a GitHub token] in its bytes, and counts it in scrubbed", T, async () => {
    const pad = "\u0000\u0001\u0002".repeat(SH_HEAD_BYTES / 3 + 50);
    const gh = `ghp_${"Ab3dEf6hIj".repeat(4).slice(0, 36)}`;
    hostPrinting(`${pad}${gh}\u0000\u0000${"\u0003".repeat(64)}`);
    const ctx = ctxFor("run-bin-token");
    const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
    const x = await shRead(ctx, [r.ok.stdout.token, { offset: Buffer.byteLength(pad) - 4, length: gh.length + 8 }]);
    assert.ok("ok" in x && x.ok.bytes, JSON.stringify(x).slice(0, 200));
    const got = Buffer.from(x.ok.bytes.$bytes, "base64").toString("latin1");
    assert.equal(got, `${pad.slice(-4)}[a GitHub token]\u0000\u0000\u0003\u0003`, "the token's bytes become the marker's, the rest as read");
    assert.equal(x.ok.scrubbed, 1, "the bytes were changed, so the answer says so");
    assert.equal(x.ok.length, gh.length + 8, "length stays the raw range's byte count");
    // A binary range with no match is the bytes as read, and says nothing.
    const clean = await shRead(ctx, [r.ok.stdout.token, { offset: 0, length: 12 }]);
    assert.equal(Buffer.from(clean.ok.bytes.$bytes, "base64").toString("latin1"), pad.slice(0, 12));
    assert.equal(clean.ok.scrubbed, undefined);
});

// --- a live output's view (streamOutput), per delta ---

test("forLive scrubs the text so far and holds back a tail that begins a value, at every delta", () => {
    let so_far = "";
    for (const ch of `log: ${VALUE} done`) {
        so_far += ch;
        const shown = forLive(so_far);
        assert.ok(!shown.includes(VALUE.slice(0, 3)) || shown.includes(MARK), `after ${so_far.length} chars: ${shown}`);
    }
    assert.equal(forLive(so_far), `log: ${MARK} done`);
});

test("the agent loop's live emits and its appended lines go through scrubText", T, async () => {
    const emits = [];
    const msgs = [{ role: "user", content: "go" }];
    let turn = 0;
    await runAgentLoop("go", { tools: [{ name: "probe" }], maxSteps: () => 3, stream: true }, {
        callModel: async () => (turn++ === 0 ? { content: "", tool_calls: [{ id: "c1", name: "probe", arguments: {} }] } : { content: "done", tool_calls: [] }),
        approve: async () => true, autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        runTool: async (_n, _a, push) => { for (const part of ["first ", VALUE.slice(0, 7), VALUE.slice(7), " last"]) { push?.(part); await new Promise((r) => setTimeout(r, 300)); } return { result: `out ${VALUE}` }; },
        pushToolResult: (m, call, content) => { m.push({ role: "tool", tool_call_id: call.id, content }); msgs.push({ role: "tool", content }); },
        emit: (ev) => emits.push(ev),
        forModel: async (_n, r) => (await forModel(r)).text,
        scrubText: (t, live) => (live ? forLive(t) : forPerson(t)),
    });
    const live = emits.filter((e) => e.streamOutput != null).map((e) => e.streamOutput);
    assert.ok(live.length > 0, "the tool streamed");
    for (const s of live) assert.ok(!leaks(s), s);
    for (const m of msgs) assert.ok(!leaks(m.content), m.content);
});

// --- what the run stores beside the result: the Out render (sidebar, both exports) and a pointer's fuller capture ---

const { forStored, forPage } = await import("../src/sw/sw-scrub.ts");
const { derefPipe } = await import("../src/pointers/token-pipe.ts");
const { sessionToJson } = await import("../src/sidebar/export/export-json.ts");
await import("./stub-css.mjs");   // export.ts imports the panel's CSS
const { serializeSession } = await import("../src/sidebar/export/export.ts");

/**
 * One worker-hosted step of an exec that printed a registered value: the DONE event and the run's token store.
 * @returns the DONE event and the store
 */
async function execThatPrints() {
    const emits = [];
    const tokenStore = new TokenStore();
    let turn = 0;
    const long = `${"x".repeat(400)} ${VALUE} ${"y".repeat(400)}`;
    await runAgentLoop("go", { tools: [{ name: "exec" }], maxSteps: () => 3, tokenStore, toolTokens: true, runHash: "abc12345" }, {
        callModel: async () => (turn++ === 0 ? { content: "", tool_calls: [{ id: "c1", name: "exec", arguments: { js: "1" } }] } : { content: "done", tool_calls: [] }),
        approve: async () => true, autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        runTool: async () => ({ result: `out ${VALUE}`, renderIn: { type: "code", text: "1" }, renderOut: { type: "exec-out", stdout: long, capture: long, value: `v ${VALUE}`, error: `e ${VALUE}` } }),
        pushToolResult: (m, call, content) => m.push({ role: "tool", tool_call_id: call.id, content }),
        emit: (ev) => emits.push(ev),
        forModel: async (_n, r) => (await forModel(r)).text,
        scrubText: (t, live) => (live ? forLive(t) : forPerson(t)),
        scrubStored: forStored,
    });
    return { done: emits.find((e) => e.tool === "exec" && e.result != null), tokenStore };
}

test("an exec that printed a registered value leaves none of it in the Out render the sidebar draws", T, async () => {
    const { done } = await execThatPrints();
    const out = done.renderOut;
    for (const k of ["stdout", "capture", "value", "error"]) assert.ok(!leaks(out[k]) && out[k].includes(MARK), `${k}: ${out[k]}`);
});

test("neither export of that step holds the registered value", T, async () => {
    const { done } = await execThatPrints();
    const session = { hash: "abc12345", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok", config: {}, turns: [], task: "go", maxSteps: 3,
        steps: [{ step: 1, seq: 1, ts: 1, tool: "exec", arguments: { js: "1" }, result: done.result, renderIn: done.renderIn, renderOut: done.renderOut, ...(done.modelResult ? { modelResult: done.modelResult } : {}) }],
        answers: [], summary: "" };
    const json = JSON.stringify(sessionToJson(session));
    assert.ok(!leaks(json) && json.includes(MARK), "the JSON export");
    const { md } = serializeSession(session);
    assert.ok(!leaks(md), "the Markdown export");
});

test("a @tool: read of that step's output hands back the marker, never the value", T, async () => {
    const { done, tokenStore } = await execThatPrints();
    assert.ok(done.token, "the step minted a pointer");
    const v = tokenStore.get(done.token);
    assert.ok(v.full, "the pointer keeps the fuller capture");
    const read = derefPipe(v, "out");
    assert.ok(!leaks(read) && read.includes(MARK), read.slice(0, 200));
});

test("text nested deeper than the stored scrub reads is withheld, never kept as it is; a deep subtree with no text is kept", async () => {
    let deep = { note: `p ${VALUE}` }, counts = { n: 3 };
    for (let i = 0; i < 12; i++) { deep = { d: deep }; counts = { d: counts }; }
    const got = await forStored({ type: "python-out", deep, counts, list: [[[[[[[[[[[`x ${VALUE}`]]]]]]]]]]] });
    assert.ok(!leaks(JSON.stringify(got)), JSON.stringify(got).slice(0, 300));
    assert.ok(JSON.stringify(got).includes("nested deeper than the scrub reads"));
    assert.equal(JSON.stringify(got.counts), JSON.stringify(counts), "numbers alone are kept");
});

test("a registered value used as a KEY is scrubbed like a value: no value is lost to a collision, and a deep one withholds its subtree", async () => {
    const marker = `[REDACTED:${NAME}]`;
    const got = await forStored({ byColumn: { [VALUE]: ["row"], [`x ${VALUE}`]: 1, [`${marker}`]: "kept", plain: 2 } });
    const text = JSON.stringify(got);
    assert.ok(!leaks(text), text);
    // The key the scrub left alone keeps its name; the two that scrub to one text are numbered after it.
    assert.deepEqual(Object.keys(got.byColumn), [`${marker} (2)`, `x ${marker}`, marker, "plain"]);
    assert.deepEqual(got.byColumn[`${marker} (2)`], ["row"]);
    assert.equal(got.byColumn[marker], "kept");
    // A "__proto__" key stays a key, never the copy's prototype.
    const proto = await forStored(JSON.parse(`{"__proto__": {"${VALUE}": 1}, "a": "${VALUE}"}`));
    assert.equal(Object.getPrototypeOf(proto), Object.prototype);
    assert.ok(Object.hasOwn(proto, "__proto__") && !leaks(JSON.stringify(proto)), JSON.stringify(proto));
    // Past the depth, a key holding a registered value withholds the subtree; one with plain keys is kept.
    let deep = { [VALUE]: 1 }, plain = { n: 3 };
    for (let i = 0; i < 12; i++) { deep = { d: deep }; plain = { d: plain }; }
    const far = await forStored({ deep, plain });
    assert.ok(!leaks(JSON.stringify(far)) && JSON.stringify(far).includes("nested deeper than the scrub reads"), JSON.stringify(far).slice(0, 300));
    assert.equal(JSON.stringify(far.plain), JSON.stringify(plain));
    // Fail closed (the store throws): a schema-shaped key is kept so the record keeps its shape; any other is withheld.
    const real = chrome.storage.local.get;
    chrome.storage.local.get = async () => { throw new Error("gone"); };
    _coldRegistryForTest();
    try {
        const shut = await forStored({ type: "ask", byColumn: { [VALUE]: ["row"], plain: 2 } });
        assert.ok(!leaks(JSON.stringify(shut)), JSON.stringify(shut));
        assert.deepEqual(Object.keys(shut), ["type", "byColumn"]);
        assert.deepEqual(Object.keys(shut.byColumn), ["[withheld: the registered secrets could not be read]", "plain"]);
    } finally { chrome.storage.local.get = real; _setRegistryForTest([{ name: NAME, value: VALUE }]); }
});

test("a render whose secrets cannot be read is withheld whole, and its image data is left alone", async () => {
    const r = { type: "python-out", stdout: `p ${VALUE}`, image: "data:image/png;base64,AAAA" };
    const real = chrome.storage.local.get;
    chrome.storage.local.get = async () => { throw new Error("gone"); };
    _coldRegistryForTest();
    try {
        const got = await forStored(r);
        assert.ok(!leaks(got.stdout) && /could not be read/.test(got.stdout), got.stdout);
        assert.equal(got.image, r.image);
    } finally { chrome.storage.local.get = real; _setRegistryForTest([{ name: NAME, value: VALUE }]); }
});

test("every model-bound read of a stored whole (a pointer read, a pipe's head, grep and tail) crosses the scrub", T, async () => {
    const tokenStore = new TokenStore();
    tokenStore.note({ id: "a1b2c3f", tool: "fetch_url", kind: "text", out: "preview", value: "whole-1", in: "{}", t: 1, step: 1, seq: 1 });
    const whole = `line one\nthe key is ${VALUE} here\n${"filler\n".repeat(40)}last ${VALUE}\n`;
    const pipes = [undefined, "head 3", "grep key", "tail 1"];
    const sent = [];
    let turn = 0;
    await runAgentLoop("go", { tools: [{ name: "dereference" }], maxSteps: () => 6, tokenStore, readText: async (k) => { if (k !== "whole-1") throw new Error("gone"); return whole; } }, {
        callModel: async () => (turn < pipes.length
            ? { content: "", tool_calls: [{ id: `c${turn}`, name: "dereference", arguments: { token: "@tool:a1b2c3f", ...(pipes[turn++] ? { pipe: pipes[turn - 1] } : {}) } }] }
            : { content: "done", tool_calls: [] }),
        approve: async () => true, autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        pushToolResult: (m, call, content) => { m.push({ role: "tool", tool_call_id: call.id, content }); sent.push(content); },
        emit: () => {},
        forModel: async (_n, r) => (await forModel(r)).text,
        scrubText: (t, live) => (live ? forLive(t) : forPerson(t)),
        scrubStored: forStored,
    });
    assert.equal(sent.length, pipes.length, "each read reached the model");
    for (const [i, c] of sent.entries()) {
        assert.ok(!leaks(c), `read ${i} (${pipes[i] ?? "no pipe"}): ${c.slice(0, 300)}`);
        assert.ok(c.includes(MARK), `read ${i} carries the marker: ${c.slice(0, 300)}`);
    }
});

// --- a GitHub token at a glued edge: what is beside a token is not part of it ---

// On main the token was `\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b` (secret-scrub.ts): a word
// character before the prefix breaks the leading `\b`, and `_` after a `gh?_` body breaks the trailing one. A token a
// log, an id or another secret is glued to is still a token, so the property each row asserts is that NO 6-character run
// of the match's raw text reaches the output (long enough to identify it), not that the shape stops at its edges.
//
// Two families, and where each fails:
//   - glued after a word character (and the trailing `_`) fails on main only because of the boundary; dropping the
//     boundaries fixes it, so these are the rows a boundary repair alone turns green.
//   - overlapping a registered value, a config-field value, or another span fails on main AND after a boundary drop:
//     the token pass runs before the registry's (scrubSecrets), and scrubRange's `free()` drops a registered hit that
//     overlaps a token, so the token takes the value's middle and the value's remainder shows. These need the spans
//     merged (or the value scrubbed first), which is the rest of the repair.
// A read of a token glued after a registered value is the exception that already holds: the stored text has the value
// as a marker before the range scrub reads it, so the token's leading boundary is there. It stays green.

const TOKEN_BODY = "Ab3dEf6hIj".repeat(4).slice(0, 36);
const PAT_BODY = "A1b2C3d4E5f6G7h8I9j0_K1l2M";   // 28: inside github_pat_'s 22..255
const PREFIXES = ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"];
const tokenOf = (p) => p + (p === "github_pat_" ? PAT_BODY : TOKEN_BODY);

/** Every 6-character run of `raw`: a fragment long enough to identify what it came from. */
const fragmentsOf = (raw) => Array.from({ length: Math.max(0, raw.length - 5) }, (_, i) => raw.slice(i, i + 6));

/** No fragment of `raw`'s own match survives in `out`. */
function noFragment(out, raw, label) {
    for (const f of fragmentsOf(raw)) assert.ok(!out.includes(f), `${label}: ${JSON.stringify(f)} reached the output: ${JSON.stringify(out)}`);
}

/** `out` holds the token marker and no fragment of the token's raw match. */
function maskedWhole(out, raw, label) {
    noFragment(out, raw, label);
    assert.ok(out.includes("[a GitHub token]"), `${label}: no token marker: ${JSON.stringify(out)}`);
}

test("forModel: a token glued after a word character is masked whole, for every prefix the shape knows", async () => {
    for (const p of PREFIXES) for (const c of ["x", "_", "7"]) {
        const raw = tokenOf(p);
        const got = (await forModel(`at ${c}${raw} end`)).text;
        // The character before the prefix is not the token's: the marker replaces the token and leaves it.
        assert.equal(got, `at ${c}[a GitHub token] end`, `${p} after ${JSON.stringify(c)}`);
    }
});

test("forModel: a token followed by a word character is masked whole, for every prefix the shape knows", async () => {
    for (const p of PREFIXES) for (const tail of ["_backup", "_", "0"]) {
        const raw = tokenOf(p);
        const got = (await forModel(`at ${raw}${tail} end`)).text;
        maskedWhole(got, raw, `${p} followed by ${JSON.stringify(tail)}`);
        // `_` is not in a gh?_ body, so it and what follows are ordinary text; an alnum tail, and the PAT's `_` body
        // alphabet, are the shape's, so the marker takes them.
        const visible = p !== "github_pat_" && !/^[A-Za-z0-9]/.test(tail) ? tail : "";
        assert.equal(got, `at [a GitHub token]${visible} end`, `${p} followed by ${JSON.stringify(tail)}`);
    }
});

test("forModel: a token glued after a registered value masks the value and the token, for every prefix", async () => {
    for (const p of PREFIXES) {
        const raw = tokenOf(p);
        const got = (await forModel(`at ${VALUE}${raw} end`)).text;
        assert.ok(got.includes(MARK), `${p}: the value's marker is missing: ${JSON.stringify(got)}`);
        maskedWhole(got, raw, `value before ${p}`);
    }
});

test("forModel: a registered value whose end runs into a token's prefix is masked whole in each overlap", async () => {
    // The value's last characters ARE the token's first ones, so scrubbing the value first leaves no broken token and
    // scrubbing the token first leaves the value's front: only a merged span hides both.
    const cases = [{ end: "g", rest: "hp_" }, { end: "gh", rest: "p_" }, { end: "ghp", rest: "_" }, { end: "ghp_", rest: "" }];
    for (const { end, rest } of cases) {
        const v = `TOPSECRET-9-${end}`;
        const raw = `ghp_${TOKEN_BODY}`;
        try {
            _setRegistryForTest([{ name: NAME, value: v }]);
            const got = (await forModel(`at ${v}${rest}${TOKEN_BODY} end`)).text;
            noFragment(got, v, `a value ending ${JSON.stringify(end)}`);
            maskedWhole(got, raw, `a value ending ${JSON.stringify(end)}`);
        } finally { _setRegistryForTest([{ name: NAME, value: VALUE }]); }
    }
});

test("forModel: a registered value that straddles a token's tail is masked whole past the token's end", async () => {
    // The value begins inside the token's body and runs past it: the token's marker cannot cover the part after it.
    const inner = TOKEN_BODY.slice(-4);
    const v = `${inner}-LEAKTAIL`;
    const raw = `ghp_${TOKEN_BODY}`;
    try {
        _setRegistryForTest([{ name: NAME, value: v }]);
        const got = (await forModel(`at ghp_${TOKEN_BODY.slice(0, 32)}${v} end`)).text;
        noFragment(got, v, "a value straddling the token's tail");
        maskedWhole(got, raw, "a value straddling the token's tail");
    } finally { _setRegistryForTest([{ name: NAME, value: VALUE }]); }
});

test("forModel: a registered value glued to a token's tail is masked whole, not just the part the body cannot hold", async () => {
    // The body is greedy and alnum: it takes the value's front and stops at its first `-`, which would be all that is left.
    const raw = `ghp_${TOKEN_BODY}`;
    const got = (await forModel(`at ${raw}${VALUE} end`)).text;
    noFragment(got, VALUE, "a value after the token's tail");
    maskedWhole(got, raw, "a value after the token's tail");
});

test("forModel: a registered value on either side of one token is masked whole, and so is the token", async () => {
    const raw = `ghp_${TOKEN_BODY}`;
    const got = (await forModel(`at ${VALUE}${raw}${VALUE} end`)).text;
    noFragment(got, VALUE, "the values on either side of a token");
    maskedWhole(got, raw, "the token between two values");
});

test("every crossing: a token glued after the config's own key is masked whole, and the key's form is still taken", async () => {
    const key = "sk-live-config-key-9";
    const saved = sync.apiKey;
    const raw = `ghp_${TOKEN_BODY}`;
    try {
        sync.apiKey = key;
        const text = `at ${key}${raw} end`;
        for (const [what, got] of [
            ["forModel", (await forModel(text)).text],
            ["forPage", (await forPage({ error: text })).error],
            ["forStored", (await forStored({ text })).text],
        ]) {
            noFragment(got, raw, `${what}: a token after the API key`);
            noFragment(got, key, `${what}: the API key before a token`);
        }
    } finally { sync.apiKey = saved; }
});

test("forModel: a config value whose end runs into a token's prefix is masked whole with the token", async () => {
    // The key's last characters are the token's first: the token pass takes the key's tail, and the key's form no
    // longer matches, so the key would show its front.
    const key = "sk-live-config-key-gh";
    const saved = sync.apiKey;
    const raw = `ghp_${TOKEN_BODY}`;
    try {
        sync.apiKey = key;
        const got = (await forModel(`at ${key}p_${TOKEN_BODY} end`)).text;
        noFragment(got, key, "a key ending in the token's prefix");
        maskedWhole(got, raw, "a key ending in the token's prefix");
    } finally { sync.apiKey = saved; }
});

test("forPage: a token glued after a word character is masked whole in an error string, for every prefix", async () => {
    for (const p of PREFIXES) {
        const raw = tokenOf(p);
        const got = await forPage({ error: `at x${raw} end` });
        maskedWhole(got.error, raw, p);
    }
});

test("forPage: a registered value that runs into a token's prefix shows neither, and the page learns no name", async () => {
    const v = "TOPSECRET-9-g";
    const raw = `ghp_${TOKEN_BODY}`;
    try {
        _setRegistryForTest([{ name: NAME, value: v }]);
        const got = await forPage({ error: `at ${v}hp_${TOKEN_BODY} end` });
        noFragment(got.error, v, "a page's value into a token");
        maskedWhole(got.error, raw, "a page's value into a token");
        assert.ok(!got.error.includes(NAME), `a page learned the name: ${JSON.stringify(got.error)}`);
    } finally { _setRegistryForTest([{ name: NAME, value: VALUE }]); }
});

test("forStored: a token glued after a word character is masked whole in a stored render, for every prefix", async () => {
    for (const p of PREFIXES) {
        const raw = tokenOf(p);
        const got = await forStored({ out: `at x${raw} end` });
        maskedWhole(got.out, raw, p);
    }
});

test("forStored: a registered value that runs into a token's prefix is masked whole in a stored render", async () => {
    const v = "TOPSECRET-9-g";
    const raw = `ghp_${TOKEN_BODY}`;
    try {
        _setRegistryForTest([{ name: NAME, value: v }]);
        const got = await forStored({ out: `at ${v}hp_${TOKEN_BODY} end` });
        noFragment(got.out, v, "a stored value into a token");
        maskedWhole(got.out, raw, "a stored value into a token");
    } finally { _setRegistryForTest([{ name: NAME, value: VALUE }]); }
});

test("ml.sh.read: a range holding a token glued to a registered value shows neither", T, async () => {
    const pad = "b".repeat(SH_HEAD_BYTES + 100);
    const raw = `ghp_${TOKEN_BODY}`;
    hostPrinting(`${pad}${VALUE}${raw}${"c".repeat(200)}`);
    const ctx = ctxFor("run-read-glued");
    const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
    assert.ok("ok" in r, JSON.stringify(r).slice(0, 300));
    const x = await shRead(ctx, [r.ok.stdout.token, { offset: Buffer.byteLength(pad), length: VALUE.length + raw.length + 8 }]);
    assert.ok("ok" in x, JSON.stringify(x));
    noFragment(x.ok.text, VALUE, "a read range's value before a token");
    maskedWhole(x.ok.text, raw, "a read range's token");
});

test("ml.sh.read: a range holding a token glued after a word character shows no part of it", T, async () => {
    const pad = "b".repeat(SH_HEAD_BYTES + 100);
    const raw = `ghp_${TOKEN_BODY}`;
    hostPrinting(`${pad}x${raw}${"c".repeat(200)}`);
    const ctx = ctxFor("run-read-glued-char");
    const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
    assert.ok("ok" in r, JSON.stringify(r).slice(0, 300));
    const x = await shRead(ctx, [r.ok.stdout.token, { offset: Buffer.byteLength(pad) - 2, length: raw.length + 10 }]);
    assert.ok("ok" in x, JSON.stringify(x));
    maskedWhole(x.ok.text, raw, "a read range's token after a word character");
});

test("ml.sh.read: a range whose registered value runs into the token's prefix shows neither", T, async () => {
    // scrubRange drops a registered hit that overlaps a token (`free()`), so the token wins and the value's front is left.
    const v = "TOPSECRET-9-g";
    const pad = "b".repeat(SH_HEAD_BYTES + 100);
    const raw = `ghp_${TOKEN_BODY}`;
    try {
        _setRegistryForTest([{ name: NAME, value: v }]);
        hostPrinting(`${pad}${v}hp_${TOKEN_BODY}${"c".repeat(200)}`);
        const ctx = ctxFor("run-read-overlap");
        const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
        assert.ok("ok" in r, JSON.stringify(r).slice(0, 300));
        const x = await shRead(ctx, [r.ok.stdout.token, { offset: Buffer.byteLength(pad), length: v.length + raw.length + 8 }]);
        assert.ok("ok" in x, JSON.stringify(x));
        noFragment(x.ok.text, v, "a read range's value into a token");
        maskedWhole(x.ok.text, raw, "a read range's value into a token");
    } finally { _setRegistryForTest([{ name: NAME, value: VALUE }]); }
});

test("the token shape does not take ordinary text: a bare prefix, a short body, a plain run stay as written", async () => {
    for (const text of [
        "ghp_is a prefix, not a token",
        "github_pat_ is a prefix, not a token",
        `a 36-character run: ${TOKEN_BODY}`,
        `xghp_${TOKEN_BODY.slice(0, 35)}`,
        `github_pat_${PAT_BODY.slice(0, 21)}`,
    ]) assert.equal((await forModel(text)).text, text, JSON.stringify(text));
});

test("maskName: a form that ends in a token's 'gh' shows the form's marker and the token's, never the token's body", async () => {
    // The form takes the token's first two characters, so a name masked form-first leaves `p_<body>` and the token's
    // shape no longer matches the rest: the body shows under `/files`.
    const { maskName } = await import("../src/secret-mask.ts");
    const body = "a1B2".repeat(9);   // 36: the shortest a `gh?_` body may be
    const raw = `ghp_${body}`;
    const got = maskName(`Secret-77${raw}.txt`, [{ find: "Secret-77gh", put: "[REDACTED:GH_PW]" }]);
    assert.equal(got, "[REDACTED:GH_PW][a GitHub token].txt", `the form's end was left as the token's body: ${got}`);
    for (const f of fragmentsOf(raw)) assert.ok(!got.includes(f), `${JSON.stringify(f)} reached the shown name: ${JSON.stringify(got)}`);
});

test("maskName: two forms overlapping in a name show both markers, and neither form's remainder shows", async () => {
    // `abcdefgh` and `efghijkl` share `efgh`: masked left to right, the first takes the start and the second's `ijkl`
    // shows, though it is inside a form too.
    const { maskName } = await import("../src/secret-mask.ts");
    const got = maskName("abcdefghijkl", [
        { find: "abcdefgh", put: "[REDACTED:ONE]" },
        { find: "efghijkl", put: "[REDACTED:TWO]" },
    ]);
    assert.equal(got, "[REDACTED:ONE][REDACTED:TWO]", `a remainder of the overlapped form showed: ${got}`);
});

test("a case-insensitive form after İ matches at its raw offset, in a scrub, a held cut and a model's text", async () => {
    // `toLowerCase` turns İ into two code units, so a hit found on the lowered text sat four units early on this one and
    // the replacement cut into the URL. The canonical fold keeps one code unit for one, so every offset holds.
    const { scrubAll, heldCut } = await import("../src/secret-registry.ts");
    const form = { find: "http://host.example", put: "[the server URL]", ci: true };
    const text = "İİİİ url=http://HOST.example/x end";
    assert.equal(scrubAll(text, [form], []).text, "İİİİ url=[the server URL]/x end", "a scrub moved the hit");
    const raw = "İİİİ url=http://HOST.exa";
    const cut = heldCut(raw, [form], []);
    assert.equal(cut, raw.indexOf("http://"), `the held cut is not the form's start: ${JSON.stringify(raw.slice(cut))}`);
    assert.equal(raw.slice(cut), "http://HOST.exa", "the cut holds the form's front whole");
    const saved = sync.chatUrl;
    try {
        sync.chatUrl = "http://host.example";
        // forModel writes the config field's own marker, `[server]`; the offset is the property here.
        assert.equal((await forModel(text)).text, "İİİİ url=[server]/x end", "forModel moved the hit");
    } finally { sync.chatUrl = saved; }
});

test("ml.sh.read: a token whose greedy body takes the key's first letters shows the token's marker and the key's, never the key's rest", T, async () => {
    // `ghu_` + 40 body characters + "sk": the body takes the key's `sk`, and the key's own form no longer starts at a
    // match, so a range scan that matches no config field leaves `-test-config-key` to a later scrub that cannot see it.
    const body = "Ab3dEf6hIj".repeat(4);   // 40 token characters
    const pad = "a".repeat(SH_HEAD_BYTES + 200);
    hostPrinting(`${pad} ghu_${body}sk-test-config-key end\n`);
    const ctx = ctxFor("run-read-glued-key");
    const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
    assert.ok("ok" in r, JSON.stringify(r).slice(0, 300));
    const x = await shRead(ctx, [r.ok.stdout.token, { offset: SH_HEAD_BYTES + 150, length: 200 }]);
    assert.ok("ok" in x, JSON.stringify(x));
    assert.ok(!x.ok.text.includes("test-config-key"), `the key's rest showed: ${JSON.stringify(x.ok.text)}`);
    assert.ok(x.ok.text.includes("[a GitHub token][API key]"), `both markers are not written: ${JSON.stringify(x.ok.text)}`);
    assert.ok(x.ok.text.endsWith(" end\n"), `the range did not end where it should: ${JSON.stringify(x.ok.text.slice(-20))}`);
});

// --- the In render: an element's label or text a page-side render copied in, at the START and the DONE ---

/**
 * A click whose page-side In render copied the element's text, which holds the registered value, in its START (the
 * loop's `renderFor`) and its DONE (the tool's own `renderIn`).
 * @returns the START and DONE events
 */
async function clickOnTheValue() {
    const emits = [];
    let turn = 0;
    const drawn = () => ({ type: "action", verb: "click", kind: "code", target: `key ${VALUE}`, selector: "code" });
    await runAgentLoop("go", { tools: [{ name: "click" }], maxSteps: () => 3 }, {
        callModel: async () => (turn++ === 0 ? { content: "", tool_calls: [{ id: "c1", name: "click", arguments: { selector: "code" } }] } : { content: "done", tool_calls: [] }),
        approve: async () => true, autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        renderFor: async () => drawn(),
        runTool: async () => ({ result: "Clicked.", renderIn: { ...drawn(), note: `near ${VALUE}` }, renderOut: { type: "elements", items: [{ path: "code", text: `key ${VALUE}` }] } }),
        pushToolResult: (m, call, content) => m.push({ role: "tool", tool_call_id: call.id, content }),
        emit: (ev) => emits.push(ev),
        forModel: async (_n, r) => (await forModel(r)).text,
        scrubStored: forStored,
    });
    return { start: emits.find((e) => e.tool === "click" && e.pending), done: emits.find((e) => e.tool === "click" && e.result != null) };
}

test("a click whose In render copied the registered value keeps none of it, at the START or the DONE", T, async () => {
    const { start, done } = await clickOnTheValue();
    assert.ok(!leaks(start.renderIn.target) && start.renderIn.target.includes(MARK), `START: ${start.renderIn.target}`);
    for (const k of ["target", "note"]) assert.ok(!leaks(done.renderIn[k]) && done.renderIn[k].includes(MARK), `DONE ${k}: ${done.renderIn[k]}`);
    assert.equal(done.renderIn.selector, "code", "what has no value is kept");
});

/**
 * A session holding one click step with the given In.
 * @param renderIn the step's In render
 */
const sessionWithClick = (renderIn) => ({ hash: "abc12345", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok", config: {}, turns: [], task: "go", maxSteps: 3,
    steps: [{ step: 1, seq: 1, ts: 1, tool: "click", arguments: { selector: "code" }, result: "Clicked.", renderIn }], answers: [], summary: "" });

test("neither export of that click holds the registered value", T, async () => {
    const { done } = await clickOnTheValue();
    const session = sessionWithClick(done.renderIn);
    const json = JSON.stringify(sessionToJson(session));
    assert.ok(!leaks(json) && json.includes(MARK), "the JSON export");
    assert.ok(!leaks(serializeSession(session).md), "the Markdown export");
});

test("UPGRADE: a step stored before this keeps its In as stored, in both exports (the stated limit), and a new step is scrubbed", T, async () => {
    // What the old code stored: the In as the page drew it.
    const old = { type: "action", verb: "click", kind: "code", target: `key ${VALUE}`, selector: "code" };
    const { done } = await clickOnTheValue();
    const session = sessionWithClick(old);
    session.steps.push({ ...session.steps[0], step: 2, seq: 2, renderIn: done.renderIn });
    const json = sessionToJson(session);
    assert.equal(json.session.steps[0].renderIn.target, `key ${VALUE}`, "the old step: not rewritten at rest (SECRET_HANDLES.md, the In render)");
    assert.ok(!leaks(json.session.steps[1].renderIn.target), "the new step beside it is scrubbed");
});

// --- the files the sandbox held unreadable: their names are strings of the answer like any other ---

test("a held file whose name holds a registered value is scrubbed in the answer the model reads, the step's span, and both exports", T, async () => {
    const held = [`/w/s0/${VALUE}/.env`, "/w/s0/.netrc"];
    const host = fakeNativeHost({ hiddenSecrets: held, done: () => ({ out: "", err: "", code: 0 }) });
    native = host.onNative;
    sync.shellRoots = [`/w/s${++rootN}`];
    const r = await shRun(ctxFor("held01"), [["ls"]]);
    assert.deepEqual(r.ok.hiddenSecrets, held, "the worker hands the script the host's names");
    const span = { program: "ls", durationMs: 1, unasked: { by: "default", argv: ["ls"], hiddenSecrets: r.ok.hiddenSecrets, outcome: {} } };
    let turn = 0;
    const emits = [], sent = [];
    await runAgentLoop("go", { tools: [{ name: "exec" }], maxSteps: () => 3, tokenStore: new TokenStore(), toolTokens: true, runHash: "abc12345" }, {
        callModel: async () => (turn++ === 0 ? { content: "", tool_calls: [{ id: "c1", name: "exec", arguments: { js: "1" } }] } : { content: "done", tool_calls: [] }),
        approve: async () => true, autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        runTool: async () => ({ result: JSON.stringify({ hiddenSecrets: r.ok.hiddenSecrets }), shCalls: [span] }),
        pushToolResult: (m, call, content) => { m.push({ role: "tool", tool_call_id: call.id, content }); sent.push(content); },
        emit: (ev) => emits.push(ev),
        forModel: async (_n, t) => (await forModel(t)).text,
        scrubText: (t, live) => (live ? forLive(t) : forPerson(t)),
        scrubStored: forStored,
    });
    assert.ok(sent.length && sent.every((c) => !leaks(c)) && sent[0].includes(MARK), `model: ${sent[0]}`);
    const done = emits.find((e) => e.tool === "exec" && e.result != null);
    assert.ok(!leaks(JSON.stringify(done.shCalls)) && JSON.stringify(done.shCalls).includes(MARK), "the stored span");
    const session = { hash: "abc12345", kind: "agent", model: "m", tag: "session", createdTs: 1, lastTs: 2, status: "ok", config: {}, turns: [], task: "go", maxSteps: 3,
        steps: [{ step: 1, seq: 1, ts: 1, tool: "exec", arguments: { js: "1" }, result: done.result, shCalls: done.shCalls, ...(done.modelResult ? { modelResult: done.modelResult } : {}) }], answers: [], summary: "" };
    assert.ok(!leaks(JSON.stringify(sessionToJson(session))), "the JSON export");
    const { md } = serializeSession(session);
    assert.ok(!leaks(md) && md.includes("Held:"), "the Markdown export");
});

// --- what a page is answered: its error strings, with no name ---

test("an error answered to a page has a registered value as a bare [REDACTED], and no name", async () => {
    const got = await forPage({ error: `refused ${VALUE}`, data: { nested: { transportError: `t ${VALUE}` } }, text: `data ${VALUE}` });
    assert.equal(got.error, "refused [REDACTED]");
    assert.equal(got.data.nested.transportError, "t [REDACTED]");
    assert.ok(!JSON.stringify(got).includes(NAME), "no name reaches a page");
    assert.equal(got.text, `data ${VALUE}`, "a data field is the handler's answer, as before");
});

test("an error to a page fails closed when the registry cannot be read", async () => {
    const real = chrome.storage.local.get;
    chrome.storage.local.get = async () => { throw new Error("gone"); };
    _coldRegistryForTest();
    try {
        const got = await forPage({ error: `refused ${VALUE}` });
        assert.deepEqual(got, { error: "The request failed." });
    } finally { chrome.storage.local.get = real; _setRegistryForTest([{ name: NAME, value: VALUE }]); }
});

// --- the peek tail: it reaches the model through forModel ---

test("a running call's tail carries the marker through forModel, never the value", async () => {
    // peekTail's asked-and-cut branch stores `forModel(whole)`; its other branches reach the model as a task's text,
    // which crosses the agent loop's hook. Both are forModel: the registry rides it.
    const t = (await forModel(`tail line 1\nline with ${VALUE}\n`)).text;
    assert.ok(!leaks(t) && t.includes(MARK));
});

// --- resume: a session stored before the value was registered ---

test("UPGRADE: a resumed history the old scrub stored re-scrubs a glued token on the way to the model; a body whose prefix an old marker took stays (the stated limit)", async () => {
    // What main's scrub left in a stored tool result: a token glued after a word character (the `\b` let it through),
    // and a token whose "gh" a registered value took ("Secret-77gh" replaced first, then no token shape was left).
    const body = "Ab3dEf6hIj".repeat(4).slice(0, 36);
    _setRegistryForTest([{ name: NAME, value: VALUE }, { name: "GH_PW", value: "Secret-77gh" }]);
    try {
        const stored = [
            { role: "tool", tool_call_id: "c1", content: `token=xghp_${body} done` },
            { role: "tool", tool_call_id: "c2", content: `pw=[REDACTED:GH_PW]p_${body} done` },
        ];
        const messages = structuredClone(stored);
        assert.equal(await forModelHistory(messages), 1);
        assert.equal(messages[0].content, "token=x[a GitHub token] done");
        assert.equal(messages[1].content, stored[1].content, "no token shape is left to find: the old marker took its prefix");
        assert.equal(stored[0].content, `token=xghp_${body} done`, "the stored session itself is not rewritten");
    } finally { _setRegistryForTest([{ name: NAME, value: VALUE }]); }
});

test("a resumed history written before the value was registered is scrubbed from what the model is sent", async () => {
    // The UPGRADE case: a stored session's messages as the old code kept them, the value raw in a tool result and in
    // the model's own reply, read back by today's code after the person registered it.
    const stored = [
        { role: "system", content: "sys" },
        { role: "user", content: "read the config" },
        { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "exec", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: `PASSWORD=${VALUE}` },
        { role: "assistant", content: `The password is ${VALUE}.` },
    ];
    const messages = structuredClone(stored);
    const n = await forModelHistory(messages);
    assert.equal(n, 2);
    for (const m of messages) assert.ok(!leaks(m.content ?? ""), JSON.stringify(m));
    assert.equal(stored[3].content, `PASSWORD=${VALUE}`, "the stored session itself still holds it (a known limit)");
});

// --- the page-started seat: a page's model request leaves the worker with no registered value ---

/** A background whose storage holds the registry, and the bodies it sent to the backend. */
function backgroundWithRegistry() {
    const { loadBackground, jsonResponse } = require("./helpers");
    const bodies = [];
    const bg = loadBackground({
        config: { chatUrl: "http://backend.example/api/chat/completions", apiKey: "sk-bg-key-123456", model: "m", apiFormat: "openai", debugMode: "off" },
        local: { ml_secret_registry: [{ name: NAME, value: VALUE }] },
        onFetch: async (call) => { if (call.body) bodies.push(JSON.stringify(call.body)); return jsonResponse({ choices: [{ message: { role: "assistant", content: "ok" } }] }); },
    });
    return { bg, bodies };
}
const PAGE = { tab: { id: 7, url: "https://site.example/p" }, url: "https://site.example/p", origin: "https://site.example", frameId: 0 };

test("a page-started request with a registered value in every role sends none of it to the backend, as a bare [REDACTED]", T, async () => {
    const { bg, bodies } = backgroundWithRegistry();
    const payload = { model: "m", raw: true, messages: [
        { role: "system", content: `sys ${VALUE}` },
        { role: "user", content: [{ type: "text", text: `user ${VALUE}` }] },
        { role: "assistant", content: `asst ${VALUE}`, tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: JSON.stringify({ q: VALUE }) } }] },
        { role: "tool", tool_call_id: "c1", content: `tool ${VALUE}` },
    ] };
    await bg.send({ type: "FETCH_LLM", payload }, structuredClone(PAGE));
    const sent = bodies.find((b) => b.includes("messages"));
    assert.ok(sent, "the request reached the backend");
    assert.ok(!sent.includes(VALUE) && !sent.includes(NAME), sent);
    assert.ok(sent.includes("[REDACTED]"));
});

test("a page sees the same answer shape with and without a match, and no page-reachable message returns a name or a count", T, async () => {
    const { bg } = backgroundWithRegistry();
    const ask = (content) => bg.send({ type: "FETCH_LLM", payload: { model: "m", messages: [{ role: "user", content }] } }, structuredClone(PAGE));
    const hit = await ask(`x ${VALUE}`), miss = await ask("x nothing");
    assert.deepEqual(Object.keys(hit).sort(), Object.keys(miss).sort());
    assert.equal(JSON.stringify(hit), JSON.stringify(miss));
    const reg = await bg.send({ type: "SECRET_REGISTRY", payload: { op: "list" } }, structuredClone(PAGE));
    assert.ok(!JSON.stringify(reg ?? {}).includes(NAME), JSON.stringify(reg));
    assert.ok(!("data" in (reg ?? {})), "a page is refused the registry");
});

// --- a cold worker: no crossing reads a registry it has not read yet as "no secrets" ---

/**
 * Runs `f` with the worker's local store answering `get` by `answer`, then puts the store and the registry back.
 * @param answer what `chrome.storage.local.get` does
 * @param f the body
 */
async function withStore(answer, f) {
    const real = chrome.storage.local.get;
    chrome.storage.local.get = answer;
    _coldRegistryForTest();
    try { await f(); } finally { chrome.storage.local.get = real; _setRegistryForTest([{ name: NAME, value: VALUE }]); }
}

test("before the first read a live view shows nothing and the person's view is held back; after it both are scrubbed", async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    await withStore(async () => { await gate; return { ml_secret_registry: [{ name: NAME, value: VALUE }] }; }, async () => {
        const text = `log: ${VALUE} done`;
        assert.equal(forLive(text), "", "a live delta before the read");
        const held = forPerson(text);
        assert.ok(!leaks(held) && /not read yet/.test(held), held);
        release();
        await registryReady();
        assert.equal(forLive(text), `log: ${MARK} done`);
        assert.equal(forPerson(text), `log: ${MARK} done`);
    });
});

test("a store that cannot be read fails every crossing closed, and the next crossing reads it again", async () => {
    let fail = true;
    await withStore(async () => { if (fail) throw new Error("storage is gone"); return { ml_secret_registry: [{ name: NAME, value: VALUE }] }; }, async () => {
        const text = `token ${VALUE}`;
        const r = await forModel(text);
        assert.ok(!leaks(r.text) && r.changed, r.text);
        assert.equal(forLive(text), "");
        assert.ok(!leaks(forPerson(text)));
        const seen = [];
        const { housekeeping } = await import("../src/sw/sw-housekeeping.ts");
        const record = housekeeping.record;
        housekeeping.record = (r) => seen.push(r);
        try { await assert.rejects(registryReady()); } finally { housekeeping.record = record; }
        assert.deepEqual(seen, [{ level: "warn", subsystem: "secrets", kind: "registry-unreadable" }], "the failed read is logged with no name and no value");
        fail = false;
        const again = await forModel(text);
        assert.equal(again.text, `token ${MARK}`);
    });
});

test("a change that arrives while the first read is in flight is not overwritten by that read's older list", async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    await withStore(async () => { await gate; return { ml_secret_registry: [] }; }, async () => {
        const read = registryReady();
        for (const f of chrome.storage.onChanged.listeners) f({ ml_secret_registry: { newValue: [{ name: NAME, value: VALUE }] } }, "local");
        assert.equal(forLive(`k ${VALUE}`), `k ${MARK}`, "after the change");
        release();
        await read;
        assert.equal(forLive(`k ${VALUE}`), `k ${MARK}`, "after the older read lands");
        assert.equal((await forModel(`k ${VALUE}`)).text, `k ${MARK}`);
    });
});

// --- where the scrub cut: the step carries its cuts, and a forged marker gets none (SECRET_HANDLES.md, "Where the scrub cut") ---

/**
 * One step whose tool printed `out`, through the hook the worker installs (sw-run-host.ts): the scrubbed text with its
 * count line, and the cuts beside it.
 * @param out what the tool returned
 * @returns the step's DONE event
 */
async function stepPrinting(out) {
    const emits = [];
    let turn = 0;
    await runAgentLoop("go", { tools: [{ name: "probe" }], maxSteps: () => 3 }, {
        callModel: async () => (turn++ === 0 ? { content: "", tool_calls: [{ id: "c1", name: "probe", arguments: {} }] } : { content: "done", tool_calls: [] }),
        approve: async () => true, autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        runTool: async () => ({ result: out }),
        pushToolResult: (m, call, content) => m.push({ role: "tool", tool_call_id: call.id, content }),
        emit: (ev) => emits.push(ev),
        forModel: async (_n, r) => { const m = await forModel(r); return { text: m.text + redactedNote(m.counts), redactions: m.cuts }; },
        scrubText: (t, live) => (live ? forLive(t) : forPerson(t)),
    });
    return emits.find((e) => e.tool === "probe" && e.result != null);
}

test("a step's DONE carries where the scrub cut, as [start, name] over its result; the value and its length are not in it", async () => {
    const done = await stepPrinting(`a ${VALUE} b ${encodeURIComponent(VALUE)}`);
    assert.deepEqual(done.redactions, [[2, NAME], [2 + MARK.length + 3, NAME]]);
    for (const [start, name] of done.redactions) assert.ok(done.result.startsWith(`[REDACTED:${name}]`, start), `the marker is at ${start}`);
    assert.ok(!leaks(JSON.stringify(done.redactions)));
    assert.ok(!JSON.stringify(done.redactions).includes(String(VALUE.length)), "no length of the value");
});

test("a marker the tool printed itself is never a cut: only the value the scrub replaced is", async () => {
    const done = await stepPrinting(`${MARK} then ${VALUE}`);
    assert.deepEqual(done.redactions, [[MARK.length + 6, NAME]], "the forged one at 0 is not recorded");
    const none = await stepPrinting(`only ${MARK} here`);
    assert.equal(none.redactions, undefined, "nothing cut: no field");
});
