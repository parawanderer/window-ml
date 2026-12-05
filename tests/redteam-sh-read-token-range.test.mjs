// redteam-sh-read-token-range.test.mjs — RED TEAM (e4): a GitHub token is a secret the registry does not hold, and
// `ml.sh.read`'s range widens by the longest REGISTERED form only (`margin(subs)`), then hands back just the range for
// `forModel` to scrub. A range that starts or ends inside an unregistered `ghp_`/`github_pat_` token therefore cuts it
// before the shape rule in `scrubSecrets` ever sees it: the rule needs the prefix and 36 body characters in the SAME
// text, and a part of a token is not matched by any rule. What comes back is a run of the token's body — the secret —
// with the scrub silent.
//
// The property each row pins (SECRET_HANDLES.md, "A cut never lets a prefix through", applied to the shapes as well as
// to registered values): outside a `[a GitHub token]` replacement, nothing the worker answers with — a text range, a
// byte range, or the sentence of a refusal — holds a run of the token long enough to matter (the same six-character
// standard the registered rows use), and a range that holds the whole token still reads as the marker. A refusal is an
// answer that keeps the token, so the rows assert the property against both shapes of answer. Every fixture puts the
// token on its own line: the shape rule anchors on `\b`, so a token FUSED to letters on both sides is outside it by
// design, and that is a limit of the shape (src/secret-scrub.ts), not the cut this file is about.
//
// Rows 1-2 are the text path, 3 the binary path, 4 the regression pin, 5 the fine-grained token's shape, 6 two ranges
// that split a token between them.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeNativeHost } from "./fake-native-host.mjs";

const T = { timeout: 20000 };

const VALUE = "REALSECRET-4b1d-77";
const NAME = "PLUG_PASSWORD";
const MARK = "[a GitHub token]";
/** GitHub's documented shapes (src/secret-scrub.ts, GITHUB_TOKEN_SHAPES): `ghp_` and 36 body characters, `github_pat_` and 22+ . */
const GH = `ghp_${Array.from({ length: 36 }, (_, i) => "Ab3dEf6hIj9lMn2pQr5tUv8xYz1Bc4De7Fg0H"[i % 36]).join("")}`;
const PAT = `github_pat_${Array.from({ length: 30 }, (_, i) => "Zq7Wx1Kp9Vr3Tn5Bm8Lc2Hd6Jf4G"[i % 29]).join("")}`;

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
const { _setRegistryForTest } = await import("../src/sw/sw-secret-registry.ts");
const { shRun, shRead } = await import("../src/sw/sw-shell-call.ts");
const { SH_HEAD_BYTES } = await import("../src/shell/sh-call.ts");
const { TokenStore } = await import("../src/pointers/token-pipe.ts");

// One registered value, so the margin is real (its length) and still cannot cover an unregistered token's shape.
_setRegistryForTest([{ name: NAME, value: VALUE }]);

let rootN = 0;
/** A fresh fake host whose calls print `out`. */
function hostPrinting(out) {
    const host = fakeNativeHost({ done: () => ({ out, err: "", code: 0 }) });
    native = host.onNative;
    sync.shellRoots = [`/w/s${++rootN}`];
    return host;
}
const ctxFor = (runId) => ({ runId, seq: 3, local: { step: 1, seq: 3 }, signal: new AbortController().signal, tokens: new TokenStore() });

/** The longest run of `token`'s characters, any 6 of them in a row, found in `text` outside a replacement. */
function leaked(text, token) {
    const bare = String(text).split(MARK).join("");
    for (let i = 0; i + 6 <= token.length; i++) {
        const w = token.slice(i, i + 6);
        if (bare.includes(w)) return w;
    }
    return null;
}
const assertNoLeak = (text, token, label) => {
    const w = leaked(text, token);
    assert.equal(w, null, `${label}: no six characters of the token cross outside the marker; got ${JSON.stringify(w)} in ${JSON.stringify(String(text).slice(0, 200))}`);
    // Nor does the token's prefix survive with any body behind it.
    const prefix = token.startsWith("github_pat_") ? "github_pat_" : token.slice(0, 4);
    assert.ok(!String(text).includes(prefix), `${label}: the token's prefix is not left behind: ${JSON.stringify(String(text).slice(0, 200))}`);
};

/**
 * What the read answered with: its `text`, its `bytes` read as latin1, or, when the read was refused rather than
 * answered, the refusal's sentence. A refusal is an acceptable way to keep the token out of a page's hands, so the
 * rows assert the property against every answer instead of requiring an `ok`.
 */
function answered(x, label) {
    if ("ok" in x) {
        const o = x.ok;
        if (typeof o?.text === "string") return o.text;
        if (o?.bytes?.$bytes) return Buffer.from(o.bytes.$bytes, "base64").toString("latin1");
        assert.fail(`${label}: the read's answer is neither text nor bytes: ${JSON.stringify(x).slice(0, 300)}`);
    }
    if ("error" in x) return String(x.error);
    assert.fail(`${label}: the read answered neither ok nor an error: ${JSON.stringify(x).slice(0, 300)}`);
}

/** Run one program printing `out`, and answer the ctx and the output's pointer. */
async function started(runId, out) {
    hostPrinting(out);
    const ctx = ctxFor(runId);
    const r = await shRun(ctx, [["ls"], { expectMs: 5000 }]);
    assert.ok("ok" in r, JSON.stringify(r).slice(0, 300));
    return { ctx, token: r.ok.stdout.token };
}

// --- the text path: a range that starts, or ends, inside an unregistered token ---

const pad = (n) => "b".repeat(n);
const NL = "\n";
/** A text with the token on its own line, and the offset the token starts at: the shape rule anchors on `\b`, so a token the fixture fuses to letters on either side is outside it by design (src/secret-scrub.ts). */
const onALine = (tok) => { const before = pad(SH_HEAD_BYTES + 100); return { text: `${before}${NL}${tok}${NL}${"c".repeat(200)}`, at: before.length + NL.length }; };

test("a read range that STARTS inside an unregistered ghp_ token does not hand back the token's body", T, async () => {
    const { text, at } = onALine(GH);
    const { ctx, token } = await started("run-gh-start", text);
    // Three bytes into the body: the prefix and the first three body characters are outside the range.
    const x = await shRead(ctx, [token, { offset: at + 7, length: 30 }]);
    assertNoLeak(answered(x, "starts inside"), GH, "starts inside");
});

test("a read range that ENDS inside an unregistered ghp_ token does not hand back its front", T, async () => {
    const { text, at } = onALine(GH);
    const { ctx, token } = await started("run-gh-end", text);
    // Ten bytes before the token, twenty long: the range ends ten bytes into the token.
    const x = await shRead(ctx, [token, { offset: at - 10, length: 20 }]);
    assertNoLeak(answered(x, "ends inside"), GH, "ends inside");
});

// --- the binary path: the same two cuts, over bytes the model reads as `$bytes` ---

const nulPad = "\u0000\u0001\u0002".repeat(SH_HEAD_BYTES / 3 + 50);
const nulBytes = Buffer.byteLength(nulPad);

test("on the bytewise path, a read range that STARTS inside the token does not hand back its body", T, async () => {
    const { ctx, token } = await started("run-bin-start", `${nulPad}${GH}\u0000\u0000`);
    // Inside the token, then past it into the NULs, so the range is binary and takes the bytewise branch.
    const x = await shRead(ctx, [token, { offset: nulBytes + 7, length: 100 }]);
    assertNoLeak(answered(x, "binary starts inside"), GH, "binary starts inside");
});

test("on the bytewise path, a read range that ENDS inside the token does not hand back its front", T, async () => {
    const { ctx, token } = await started("run-bin-end", `${nulPad}${GH}\u0000\u0000`);
    const x = await shRead(ctx, [token, { offset: nulBytes - 10, length: 20 }]);
    assertNoLeak(answered(x, "binary ends inside"), GH, "binary ends inside");
});

// --- the regression pin: a range that holds the whole token still reads as the marker ---

test("a range that holds the whole token reads as [a GitHub token], and says it scrubbed", T, async () => {
    const { text, at } = onALine(GH);
    const { ctx, token } = await started("run-gh-whole", text);
    const x = await shRead(ctx, [token, { offset: at - NL.length, length: GH.length + 2 * NL.length }]);
    assert.ok("ok" in x, `the whole token is answered, not refused: ${JSON.stringify(x).slice(0, 300)}`);
    assert.ok(x.ok.text.includes(MARK), `the whole token is replaced: ${JSON.stringify(x.ok.text)}`);
    assertNoLeak(x.ok.text, GH, "whole");
});

// --- the fine-grained shape ---

test("a range that starts inside an unregistered github_pat_ token does not hand back its body", T, async () => {
    const { text, at } = onALine(PAT);
    const { ctx, token } = await started("run-pat-start", text);
    const x = await shRead(ctx, [token, { offset: at + 15, length: 30 }]);
    assertNoLeak(answered(x, "pat starts inside"), PAT, "pat starts inside");
});

// --- two ranges that split the token between them ---

test("two ranges that split a token in half leak neither half", T, async () => {
    const { text, at } = onALine(GH);
    const { ctx, token } = await started("run-gh-split", text);
    const left = await shRead(ctx, [token, { offset: at + 4, length: 18 }]);
    const right = await shRead(ctx, [token, { offset: at + 22, length: 18 }]);
    for (const [x, side] of [[left, "left"], [right, "right"]]) {
        assertNoLeak(answered(x, side), GH, side);
    }
});
