// secret-registry.test.mjs — the registered secrets' matching (src/secret-registry.ts): the bounds, the forms a value
// is written in, the scrub of text, bytes and read ranges, and what a cut never shows.
import { test } from "node:test";
import assert from "node:assert/strict";

const R = await import("../src/secret-registry.ts");
const SCRUB = await import("../src/secret-scrub.ts");
const { entryRefusal, valueForms, registrySubs, scrubRegistry, redactedLine, heldTail, tokenTail, margin, scrubBytes, scrubRange } = R;

const e = (name, value) => ({ name, value });
const subsOf = (...entries) => registrySubs(entries);
const SECRET = "hunter2-REAL/secret";
const SUBS = subsOf(e("PW", SECRET));

// --- the bounds an entry is added under ---

test("entryRefusal: the value length edges, in characters", () => {
    assert.ok(entryRefusal([], e("A", "x".repeat(7))));
    assert.equal(entryRefusal([], e("A", "x".repeat(8))), null);
    assert.equal(entryRefusal([], e("A", "x".repeat(512))), null);
    assert.ok(entryRefusal([], e("A", "x".repeat(513))));
    assert.equal(entryRefusal([], e("A", "é".repeat(8))), null);
    assert.equal(entryRefusal([], e("A", "😀".repeat(8))), null);
});

test("entryRefusal: 64 entries, then a 65th; a same-name replacement at 64 is allowed", () => {
    const full = Array.from({ length: 64 }, (_, i) => e(`N${i}`, "value-" + String(i).padStart(4, "0")));
    assert.equal(entryRefusal(full.slice(0, 63), e("NEW", "abcdefgh")), null);
    assert.match(entryRefusal(full, e("NEW", "abcdefgh")), /64/);
    assert.equal(entryRefusal(full, e("N5", "another-value")), null);
});

test("entryRefusal: names", () => {
    for (const bad of ["lower", "", "A".repeat(41), "A B", "A]", "[A", "A-B"]) assert.ok(entryRefusal([], e(bad, "abcdefgh")), JSON.stringify(bad));
    for (const ok of ["A", "A".repeat(40), "PLUG_PASSWORD_2"]) assert.equal(entryRefusal([], e(ok, "abcdefgh")), null, ok);
});

// --- the forms a value is matched in ---

test("valueForms: the value first, no duplicates, no empty form", () => {
    const f = valueForms("plain-ascii-value");
    assert.equal(f[0], "plain-ascii-value");
    assert.equal(new Set(f).size, f.length);
    assert.ok(f.every((x) => x.length > 0));
});

test("valueForms: JSON and percent forms of a value with a quote, a slash, a space and a non-ASCII character", () => {
    const v = 'a"b/c défghij';
    const f = valueForms(v);
    assert.ok(f.includes('a\\"b/c défghij'));
    assert.ok(f.includes('a\\"b\\/c défghij'));
    assert.ok(f.includes(encodeURIComponent(v)));
});

test("valueForms: base64 at every alignment, standard and URL-safe", () => {
    const value = "p@ss/wörd+tok~?>>";
    const bytes = new TextEncoder().encode(value);
    const f = valueForms(value);
    const prefixes = [[], [0xff], [0xfa, 0x03]];
    for (let k = 0; k < 3; k++) {
        const all = [...prefixes[k], ...bytes, 0xfb, 0xff];
        const run = btoa(String.fromCharCode(...all)).replace(/=+$/, "");
        const from = Math.ceil((8 * k) / 6);
        const to = Math.floor((8 * (k + bytes.length)) / 6);
        const core = run.slice(from, to);
        assert.ok(f.includes(core), `std k=${k}`);
        const safe = core.replace(/\+/g, "-").replace(/\//g, "_");
        assert.ok(f.includes(safe), `url k=${k}`);
        assert.ok(run.includes(core));
    }
});

test("valueForms: a base64 form under 8 characters is dropped", () => {
    const f = valueForms("abcd");
    assert.ok(f.every((x) => x === "abcd" || x.length >= 8 || !/^[A-Za-z0-9+/_-]+$/.test(x) || x === "abcd"));
    assert.deepEqual(f, ["abcd"]);
});

test("valueForms: shell forms of a value with a quote and a dollar sign", () => {
    const f = valueForms("it's $ecret!!");
    assert.ok(f.includes("it'\\''s $ecret!!"));
    assert.ok(f.includes("it\\'s\\ \\$ecret\\!\\!"));
    assert.deepEqual(valueForms("safe/path.v1:x@y"), valueForms("safe/path.v1:x@y").filter((x, i, a) => a.indexOf(x) === i));
});

test("valueForms: no shell form when it equals the value", () => {
    const f = valueForms("abc_def.ghi/jkl");
    assert.equal(f.filter((x) => x === "abc_def.ghi/jkl").length, 1);
});

// --- scrubbing a text ---

test("scrubRegistry: the spec's discriminating case", () => {
    const subs = subsOf(e("PLUG_PASSWORD", "REALSECRET"));
    const r = scrubRegistry("FOO_SOURCES=a=x@http://u:REALSECRET@10.0.0.1", subs);
    assert.equal(r.text, "FOO_SOURCES=a=x@http://u:[REDACTED:PLUG_PASSWORD]@10.0.0.1");
    assert.deepEqual(r.counts, { PLUG_PASSWORD: 1 });
});

test("scrubRegistry: each form type inside surrounding text, counted per name", () => {
    const v = 'pa"ss/w rdé!\'$';
    const subs = subsOf(e("ONE", v), e("TWO", "second-secret-value"));
    const forms = valueForms(v);
    const text = forms.map((f) => `<${f}>`).join(" ") + " and second-secret-value";
    const r = scrubRegistry(text, subs);
    assert.ok(!forms.some((f) => f.length > 3 && r.text.includes(f)), r.text);
    assert.equal(r.counts.ONE, forms.length);
    assert.equal(r.counts.TWO, 1);
});

test("scrubRegistry: base64 of the value inside a longer run is matched", () => {
    const run = btoa("zz" + SECRET + "yy");
    const r = scrubRegistry(`tok ${run} end`, SUBS);
    assert.match(r.text, /\[REDACTED:PW\]/);
    assert.equal(r.counts.PW, 1);
});

test("scrubRegistry: the longer value wins when one contains another", () => {
    const subs = subsOf(e("SHORT", "abcdefgh"), e("LONG", "abcdefgh-ijklmnop"));
    const r = scrubRegistry("x abcdefgh-ijklmnop y abcdefgh z", subs);
    assert.equal(r.text, "x [REDACTED:LONG] y [REDACTED:SHORT] z");
    assert.deepEqual(r.counts, { LONG: 1, SHORT: 1 });
});

test("scrubRegistry: an existing marker is neither re-matched nor counted", () => {
    const subs = subsOf(e("PW", "REDACTED:PW"), e("X", "abcdefghij"));
    const r = scrubRegistry("a [REDACTED:PW] b abcdefghij", subs);
    assert.equal(r.text, "a [REDACTED:PW] b [REDACTED:X]");
    assert.deepEqual(r.counts, { X: 1 });
});

test("scrubRegistry: no match leaves the text identical and the counts empty", () => {
    const r = scrubRegistry("nothing here", SUBS);
    assert.equal(r.text, "nothing here");
    assert.deepEqual(r.counts, {});
    assert.deepEqual(scrubRegistry("abc", []).counts, {});
});

test("registrySubs: each find once with the first entry winning, longest first, no double spaces", () => {
    const subs = subsOf(e("A", "samevalue"), e("B", "samevalue"));
    assert.equal(subs.filter((s) => s.find === "samevalue").length, 1);
    assert.equal(subs.find((s) => s.find === "samevalue").name, "A");
    for (let i = 1; i < subs.length; i++) assert.ok(subs[i - 1].find.length >= subs[i].find.length);
    assert.equal(subs[0].put, `[REDACTED:${subs[0].name}]`);
    assert.ok(!/ {2}/.test(redactedLine({ A: 2, B: 1 })));
});

// --- the line that says it was touched ---

test("redactedLine: empty, one, several", () => {
    assert.equal(redactedLine({}), "");
    assert.equal(redactedLine({ A: 0 }), "");
    assert.equal(redactedLine({ PLUG_PASSWORD: 1 }), "1 secret redacted (PLUG_PASSWORD)");
    assert.equal(redactedLine({ B: 2, A: 1 }), "3 secrets redacted (A, B)");
    assert.equal(redactedLine({ A: 3 }), "3 secrets redacted (A)");
});

// --- what to hold back at the end of a cut text ---

test("heldTail: a text ending in a prefix of a value", () => {
    assert.equal(heldTail("output hunter2-RE", SUBS), "hunter2-RE".length);
    assert.equal(heldTail("output h", SUBS), 1);
});

test("heldTail: a full value at the end is a match, not a prefix; none holds nothing", () => {
    const subs = subsOf(e("PW", "abcdefgh"));
    assert.equal(heldTail("x abcdefgh", subs.filter((s) => s.find === "abcdefgh")), 0);
    assert.equal(heldTail("plain text", SUBS), 0);
    assert.equal(heldTail("", SUBS), 0);
    assert.equal(heldTail("abc", []), 0);
});

test("tokenTail: a text ending in a GitHub token's prefix and a body short of the shape holds them; 39 at most", () => {
    const body = "Ab3dEf6hIj".repeat(4);
    assert.equal(tokenTail("x ghp_"), 4);
    assert.equal(tokenTail(`x ghp_${body.slice(0, 35)}`), 39, "the worst case: one character short of a match");
    assert.equal(tokenTail(`x github_pat_${body.slice(0, 21)}`), 32);
    assert.equal(tokenTail("x gho_ab"), 6);
    // A body the shape already matches was replaced before this runs; one the shape cannot match is no token's front.
    assert.equal(tokenTail(`x ghp_${body.slice(0, 36)}`), 0);
    // Glued to a word it is still a token's front, as the token's shape has no word boundary (this row held 0 before the
    // glued-token repair): the "x" shows, the front is held.
    assert.equal(tokenTail("xghp_abc"), 7);
    // Any part of a prefix is held too (it was 0 before the glued-token repair): a cut head is decided on the raw
    // text and its note names the raw offset, so what is held comes back in the read, and "gh" never shows apart from
    // the token it begins.
    assert.equal(tokenTail("x gh"), 2);
    assert.equal(tokenTail("running"), 1, "a word ending in g: one character, given back by the read");
    assert.equal(tokenTail("plain text"), 0);
    assert.equal(tokenTail(""), 0);
});

test("margin: the longest form, and never less than the longest GitHub token (266), which scrubRange matches by shape", () => {
    assert.equal(margin([]), 266, "nothing registered still widens enough to see a cut token whole");
    assert.ok(Math.max(...SUBS.map((s) => s.find.length)) < 266);
    assert.equal(margin(SUBS), 266);
    const long = subsOf(e("LONG", "x".repeat(400)));
    assert.equal(margin(long), Math.max(...long.map((s) => s.find.length)), "a registered form longer than a token sets it");
});

// --- raw bytes ---

test("scrubBytes: a match among non-UTF-8 bytes", () => {
    const v = new TextEncoder().encode(SECRET);
    const bytes = new Uint8Array([0xff, 0xfe, 0x00, ...v, 0x80, 0xc3]);
    const r = scrubBytes(bytes, SUBS);
    assert.equal(r.scrubbed, 1);
    assert.deepEqual([...r.bytes], [0xff, 0xfe, 0x00, ...new TextEncoder().encode("[REDACTED:PW]"), 0x80, 0xc3]);
});

test("scrubBytes: no match returns the same array; an existing marker is not a match", () => {
    const bytes = new Uint8Array([1, 2, 3, 0xff]);
    const r = scrubBytes(bytes, SUBS);
    assert.equal(r.bytes, bytes);
    assert.equal(r.scrubbed, 0);
    const m = new TextEncoder().encode("[REDACTED:PW]");
    assert.equal(scrubBytes(m, subsOf(e("PW", "REDACTED:PW"))).bytes, m);
});

// --- a read range cut out of a wider window ---

const V = "SECRETVALUE";
const RS = subsOf(e("PW", V));
const WIN = `0123456789${V}abcdefghij`;
const VS = 10;
const VE = VS + V.length;

test("scrubRange: a value fully inside the range", () => {
    const r = scrubRange(WIN, 5, 25, RS);
    assert.equal(r.text, "56789[REDACTED:PW]abcd");
    assert.deepEqual(r.counts, { PW: 1 });
});

test("scrubRange: straddling the left edge", () => {
    const r = scrubRange(WIN, VS + 4, VE + 3, RS);
    assert.equal(r.text, "[REDACTED:PW]abc");
    assert.deepEqual(r.counts, { PW: 1 });
});

test("scrubRange: straddling the right edge", () => {
    const r = scrubRange(WIN, 7, VS + 4, RS);
    assert.equal(r.text, "789[REDACTED:PW]");
    assert.deepEqual(r.counts, { PW: 1 });
});

test("scrubRange: a value fully outside is neither shown nor counted", () => {
    const a = scrubRange(WIN, 0, 8, RS);
    assert.equal(a.text, "01234567");
    assert.deepEqual(a.counts, {});
    const b = scrubRange(WIN, VE + 2, WIN.length, RS);
    assert.equal(b.text, "cdefghij");
    assert.deepEqual(b.counts, {});
});

test("scrubRange: two ranges that split a value between them never show a prefix of it", () => {
    const mid = VS + 5;
    const left = scrubRange(WIN, 0, mid, RS);
    const right = scrubRange(WIN, mid, WIN.length, RS);
    for (const t of [left.text, right.text]) {
        assert.ok(!t.includes("SECR"));
        assert.ok(!t.includes("VALUE"));
        assert.match(t, /\[REDACTED:PW\]/);
    }
    assert.equal(left.text, "0123456789[REDACTED:PW]");
});

test("scrubRange: out-of-bounds and empty ranges", () => {
    assert.equal(scrubRange(WIN, -5, 3, RS).text, "012");
    assert.equal(scrubRange(WIN, 5, 5, RS).text, "");
    assert.equal(scrubRange(WIN, 0, 999, RS).text, scrubRegistry(WIN, RS).text);
});

// --- the registry is in no backup, and a restore never writes it ---

test("a settings backup leaves the registry out, encrypted or not, and a restore that carries one does not write it", async () => {
    const B = await import("../src/backup/backup-settings.ts");
    const entries = [{ name: "PLUG_PASSWORD", value: "REALSECRET-4b1d-77" }];
    for (const encrypted of [false, true]) {
        const { payload } = B.collectSettings({ sync: {}, local: { ml_secret_registry: entries } }, { encrypted, includeApiKey: true });
        assert.ok(!("ml_secret_registry" in payload.local), `encrypted: ${encrypted}`);
        assert.ok(!JSON.stringify(payload).includes("REALSECRET"), `encrypted: ${encrypted}`);
    }
    // A forged backup carrying the registry beside an ordinary setting: the setting is written (the control), the registry is not.
    const forged = { format: "wml-settings", v: 1, created: new Date().toISOString(), apiKeyIncluded: false, sync: { model: "gemma4:31b" }, local: { ml_secret_registry: entries } };
    const plan = B.planRestore(forged, { sync: {}, local: {} });
    const written = { sync: {}, local: {} };
    await B.applyRestore(plan, B.chromeStorageWriter({ sync: { set: async (x) => { Object.assign(written.sync, x); } }, local: { set: async (x) => { Object.assign(written.local, x); } } }));
    assert.equal(written.sync.model, "gemma4:31b", "the restore ran");
    assert.ok(!("ml_secret_registry" in written.local), "a restore never writes the registry");
});

// --- one scan of the raw text: every hit of every shape, merged where they overlap ---

/** A seeded generator, so a failure names its case. */
/** A seeded draw in [0, n): an LCG in 32-bit arithmetic (`Math.imul`; a double product loses the low bits, and every
 *  draw after the first was a multiple of 4), read from its high bits. */
function seeded(seed) { return (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; }; }
const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const SCAN_VALUES = [["PW", "Secret-77gh"], ["A_PW", "pw-9zQ]"], ["TAIL_PW", "]tail-secret-9f3c"], ["DASH_PW", "Secret-7-gh"]];
/** A config field whose form starts AND ends in "gh", so it overlaps a value ending in "gh" and a token's prefix. */
const SCAN_CONFIG = [{ find: "gh-cfg-KEY-9gh", put: "[API key]" }];
/** The GitHub token's two shapes, written out here apart from the code they check, each matched where it is put. */
const TOKEN_STICKY = [/gh[pousr]_[A-Za-z0-9]{36,255}/y, /github_pat_[A-Za-z0-9_]{22,255}/y];
/**
 * Every token-shaped match starting at EVERY offset, by brute force: the reference `githubTokenSpans` is checked
 * against. A body may hold another prefix (`github_pat_` takes `_`), so a scan from the left alone misses some.
 * @param raw the text
 * @returns each match's [start, end], by start
 */
function tokenSpansRef(raw) {
    const spans = [];
    for (let i = 0; i < raw.length; i++) for (const re of TOKEN_STICKY) { re.lastIndex = i; const m = re.exec(raw); if (m) spans.push([i, i + m[0].length]); }
    return spans;
}
/** The union of spans (touching ones joined), by start. */
const unionOf = (spans) => {
    const out = [];
    for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0])) { const last = out.at(-1); if (last && a <= last[1]) last[1] = Math.max(last[1], b); else out.push([a, b]); }
    return out;
};
/** A `github_pat_` token whose body holds other prefixes (`github_pat_`, `ghp_`, `gh`) among fresh characters. */
const nestedPat = (rnd) => {
    let b = "";
    for (const n = 22 + rnd(60); b.length < n;) b += rnd(5) ? `${ALNUM}_`[rnd(63)] : ["github_pat_", "ghp_", "gh", "g"][rnd(4)];
    return `github_pat_${b}`;
};
const SCAN_MARKERS = ["[a GitHub token]", "[API key]", ...SCAN_VALUES.map(([n]) => `[REDACTED:${n}]`)];

/**
 * The invariant, checked from spans found apart from the scrub: every character outside every hit is kept as it was,
 * and each run of hits (merged where they overlap or touch) is replaced by one or more markers and nothing else.
 * @param raw the text
 * @param out what the scrub returned
 */
function assertInvariant(raw, out) {
    const spans = [];
    for (const [, v] of SCAN_VALUES) for (let i = raw.indexOf(v); i >= 0; i = raw.indexOf(v, i + 1)) spans.push([i, i + v.length]);
    for (const c of SCAN_CONFIG) for (let i = raw.indexOf(c.find); i >= 0; i = raw.indexOf(c.find, i + 1)) spans.push([i, i + c.find.length]);
    spans.push(...tokenSpansRef(raw));
    spans.sort((a, b) => a[0] - b[0]);
    const runs = [];
    for (const [a, b] of spans) { const last = runs.at(-1); if (last && a <= last[1]) last[1] = Math.max(last[1], b); else runs.push([a, b]); }
    let at = 0, prev = 0;
    for (const [a, b] of runs) {
        const kept = raw.slice(prev, a);
        assert.equal(out.slice(at, at + kept.length), kept, `text before a hit kept: ${JSON.stringify(raw.slice(Math.max(0, a - 20), b + 20))}`);
        at += kept.length;
        let markers = 0;
        for (let m; (m = SCAN_MARKERS.find((x) => out.startsWith(x, at)));) { at += m.length; markers++; }
        assert.ok(markers > 0, `a hit replaced by markers: ${JSON.stringify(raw.slice(a, b))} → ${JSON.stringify(out.slice(at - 10, at + 30))}`);
        prev = b;
    }
    assert.equal(out.slice(at), raw.slice(prev), "the text after the last hit kept");
}

test("scrubAll: a case-insensitive form after characters whose lower case is longer (\"İ\") is replaced where it is, whole", () => {
    // Folded with toLowerCase, "İ" became two code units, the hits' offsets shifted by one each, and the replacement
    // landed late: "url=http[the server URL]nd", the URL's front shown. Folded ASCII-only, every offset holds.
    const cfg = [{ find: "http://host.example", put: "[the server URL]", ci: true }];
    assert.equal(R.scrubAll("İİİİ url=http://HOST.example/x end", cfg, []).text, "İİİİ url=[the server URL]/x end");
    assert.equal(R.heldCut("İİİİ url=HTTP://HO", cfg, []), "İİİİ url=".length);
    // A non-ASCII letter folds as main's `gi` regex folded it: the server URL as written, "bücher", in any case.
    const idn = [{ find: "http://bücher.example", put: "[the server URL]", ci: true }];
    assert.equal(R.scrubAll("at HTTP://BÜCHER.EXAMPLE/x", idn, []).text, "at [the server URL]/x");
    assert.equal(R.heldCut("at HTTP://BÜC", idn, []), "at ".length);
});

test("foldCase: two code units fold equal exactly when one, as a regex literal with `i` and no `u`, matches the other: every BMP pair", () => {
    // The scrub matched a case-insensitive form with a `gi` regex before the one scan; the fold must lose no match that
    // regex made and add none, one code unit for one. Enumerated, not sampled: 65,536 regexes, each run over all 65,536.
    const { foldCase } = SCRUB;
    let all = "";
    for (let c = 0; c < 65536; c++) all += String.fromCharCode(c);
    const folded = foldCase(all);
    assert.equal(folded.length, 65536);
    const byFold = new Map();
    for (let c = 0; c < 65536; c++) { const k = folded.charCodeAt(c); (byFold.get(k) ?? byFold.set(k, []).get(k)).push(c); }
    const esc = (ch) => ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    for (let b = 0; b < 65536; b++) {
        const matched = [...all.matchAll(new RegExp(esc(String.fromCharCode(b)), "gi"))].map((m) => m.index);
        const same = byFold.get(folded.charCodeAt(b));
        if (matched.length !== same.length || matched.some((a, k) => a !== same[k])) assert.fail(`U+${b.toString(16)}: /i matches ${matched.map((a) => a.toString(16))}, the fold groups ${same.map((a) => a.toString(16))}`);
    }
    // The fast path (a text with no exception folds by one native toUpperCase) agrees with the table: each code unit
    // alone, and every one that takes it in one text.
    let plain = "", plainFolded = "";
    for (let c = 0; c < 65536; c++) {
        const one = foldCase(String.fromCharCode(c));
        assert.equal(one, folded[c], `U+${c.toString(16)} alone`);
        if (String.fromCharCode(c).toUpperCase() === folded[c]) { plain += String.fromCharCode(c); plainFolded += folded[c]; }
    }
    assert.equal(foldCase(plain), plainFolded);
    // A pair is two code units to the regex: an astral letter in another case is not matched, and does not fold equal.
    assert.equal(/\u{10428}/iu.test("\u{10400}"), true);
    assert.equal(new RegExp("\ud801\udc28", "i").test("\ud801\udc00"), false);
    assert.notEqual(foldCase("x\ud801\udc28"), foldCase("x\ud801\udc00"));
    // The cases a per-character toLowerCase got wrong, named.
    assert.equal(foldCase("ς"), foldCase("Σ"));
    assert.equal(foldCase("σ"), foldCase("Σ"));
    assert.notEqual(foldCase("K"), foldCase("k"), "the Kelvin sign is not k");
    assert.equal(foldCase("İ").length, 1);
});

test("scrubAll: the shapes that overlap, each pair named, merge into one span and write each marker once", () => {
    const subs = R.registrySubs(SCAN_VALUES.map(([name, value]) => ({ name, value })));
    const B = "Ab3dEf6hIj".repeat(4).slice(0, 36);
    const cases = [
        // registry × token: a value's end is the token's "gh" (the "-gh" one leaked on main too)
        [`x Secret-77ghp_${B} end`, "x [REDACTED:PW][a GitHub token] end"],
        [`x Secret-7-ghp_${B} end`, "x [REDACTED:DASH_PW][a GitHub token] end"],
        // registry × registry: A's "]" is B's first character
        ["x pw-9zQ]tail-secret-9f3c end", "x [REDACTED:A_PW][REDACTED:TAIL_PW] end"],
        // registry × config: the value's "gh" is the config field's start
        ["x Secret-7-gh-cfg-KEY-9gh end", "x [REDACTED:DASH_PW][API key] end"],
        // config × token: the config field's "gh" is the token's start
        [`x gh-cfg-KEY-9ghp_${B} end`, "x [API key][a GitHub token] end"],
        // all three in one run
        [`x Secret-7-gh-cfg-KEY-9ghp_${B} end`, "x [REDACTED:DASH_PW][API key][a GitHub token] end"],
        // a token glued to a word on either side
        [`xghp_${B}_backup`, "x[a GitHub token]_backup"],
    ];
    for (const [raw, want] of cases) {
        const r = R.scrubAll(raw, SCAN_CONFIG, subs);
        assert.equal(r.text, want, raw);
        assertInvariant(raw, r.text);
    }
});

test("scrubAll: over seeded raw text mixing every shape glued and overlapping, no character of any hit survives", () => {
    const subs = R.registrySubs(SCAN_VALUES.map(([name, value]) => ({ name, value })));
    const rnd = seeded(0x51a7);
    const token = () => `gh${"pousr"[rnd(5)]}_${Array.from({ length: 36 + rnd(30) }, () => ALNUM[rnd(62)]).join("")}`;
    const pieces = () => [...SCAN_VALUES.map(([, v]) => v), "gh-cfg-KEY-9gh", "-cfg-KEY-9", token(), token(), nestedPat(rnd), "x", "7", "_", "-", " ", "g", "gh", "ghp_", "word", "]", "\n"];
    for (let i = 0; i < 400; i++) {
        const p = pieces();
        let raw = "";
        for (let k = 0; k < 24; k++) raw += p[rnd(p.length)];
        assertInvariant(raw, R.scrubAll(raw, SCAN_CONFIG, subs).text);
    }
});

test("cutPastHits: the one pass reaches the loop's fixed point, at every cut of seeded raw text and of one merged span", () => {
    // The reference is the loop heldCut ran before: sweep the hits in the order found, move the cut back past any that
    // straddles it, and sweep again until a sweep moves nothing. Quadratic on one long merged span, which is why it went.
    const loop = (cut, hits) => {
        for (let moved = true; moved;) { moved = false; for (const h of hits) if (h.start < cut && cut < h.end) { cut = h.start; moved = true; } }
        return cut;
    };
    // The hits found here by brute force, as shapeHits finds them: every occurrence of each form, the token by its shape.
    const hitsOf = (raw, finds) => {
        const hits = [];
        for (const f of finds) for (let i = raw.indexOf(f); i >= 0; i = raw.indexOf(f, i + 1)) hits.push({ start: i, end: i + f.length });
        for (const [start, end] of tokenSpansRef(raw)) hits.push({ start, end });
        return hits;
    };
    const subs = R.registrySubs(SCAN_VALUES.map(([name, value]) => ({ name, value })));
    const finds = [...subs.map((x) => x.find), ...SCAN_CONFIG.map((c) => c.find)];
    const rnd = seeded(0xc0f1);
    const token = () => `gh${"pousr"[rnd(5)]}_${Array.from({ length: 36 + rnd(30) }, () => ALNUM[rnd(62)]).join("")}`;
    const pieces = () => [...SCAN_VALUES.map(([, v]) => v), "gh-cfg-KEY-9gh", "-cfg-KEY-9", token(), token(), "x", "7", "_", "-", " ", "g", "gh", "ghp_", "word", "]", "€", "\n"];
    let compared = 0;
    for (let i = 0; i < 200; i++) {
        const p = pieces();
        let raw = "";
        for (let k = 0; k < 24; k++) raw += p[rnd(p.length)];
        const hits = hitsOf(raw, finds);
        for (let c = 0; c <= raw.length; c++, compared++) assert.equal(R.cutPastHits(c, hits), loop(c, hits), `seed ${i}, cut ${c}`);
    }
    const span = "ab".repeat(600), spanHits = hitsOf(span, ["abababab"]);
    for (let c = 0; c <= span.length; c++) assert.equal(R.cutPastHits(c, spanHits), loop(c, spanHits));
    assert.equal(R.cutPastHits(span.length - 1, spanHits), 0, "one merged span from the start holds everything");
    assert.ok(compared > 20000, `${compared} cuts compared`);
});

test("the token's two copies agree: a text ending in any front of a match is held by tokenTail, and no match is a front", () => {
    const fronts = ["g", "gh", "ghp", "gho", "ghu", "ghs", "ghr", "ghp_", "ghp_A", `ghp_${"a".repeat(35)}`, "github", "github_pat", "github_pat_", `github_pat_${"a".repeat(21)}`];
    for (const f of fronts) for (const glue of ["", " ", "x", "7", "_", "]"]) assert.equal(R.tokenTail(`${glue}${f}`), f.length, `${glue}${f}`);
    for (const t of [`ghp_${"a".repeat(36)}`, `github_pat_${"a".repeat(22)}`]) {
        assert.equal(R.tokenTail(t), 0, "a match is no front");
        assert.equal(R.scrubAll(t, [], []).text, "[a GitHub token]");
    }
    assert.equal(R.margin([]), "github_pat_".length + 255, "the margin is the longest match the shape allows");
});


// --- a token's match does not depend on where the scan starts: every match at every offset, as one union ---

/** reviews-1's probe (#2249): a `github_pat_` body holding a second `github_pat_`, then a `ghp_` token in its reach. */
const NESTED = `github_pat_${"a".repeat(20)}github_pat_${"a".repeat(228)}ghp_${"c".repeat(100)} end`;

/** The characters after a character that decide whether it is masked: a `gh?_` prefix starting at it and the body's
 *  least, 4 + 36 - 1 (`github_pat_` needs 11 + 22 - 1 = 32). */
const LOOKAHEAD = 39;

test("the lookahead is exact: 39 characters after a token's first decide it, and 38 do not", () => {
    const t = `ghp_${"a".repeat(36)} tail`;
    assert.deepEqual(SCRUB.githubTokenSpans(t.slice(0, 1 + LOOKAHEAD)), [[0, 40]], "39 after the first character: a match");
    assert.deepEqual(SCRUB.githubTokenSpans(t.slice(0, LOOKAHEAD)), [], "38 after it: no match, so 38 cannot decide it");
    const pat = `github_pat_${"a".repeat(22)} tail`;
    assert.deepEqual(SCRUB.githubTokenSpans(pat.slice(0, 33)), [[0, 33]], "github_pat_ needs 32 after its first character");
    assert.deepEqual(SCRUB.githubTokenSpans(pat.slice(0, 32)), []);
});

test("githubTokenSpans is the union of a match at every offset, and the same from wherever a scan starts", () => {
    const rnd = seeded(0x2249);
    const token = () => `gh${"pousr"[rnd(5)]}_${Array.from({ length: 30 + rnd(30) }, () => ALNUM[rnd(62)]).join("")}`;
    const texts = [NESTED, `ghp_${"a".repeat(255)}ghp_${"b".repeat(40)}`, `github_pat_${"x_".repeat(200)}`];
    for (let i = 0; i < 150; i++) {
        let raw = "";
        while (raw.length < 600) raw += [token(), nestedPat(rnd), nestedPat(rnd), "ghp_", "github_pat_", " ", "x", "_", "€"][rnd(9)];
        texts.push(raw);
    }
    const M = R.margin([]);
    for (const raw of texts) {
        const want = unionOf(tokenSpansRef(raw));
        assert.deepEqual(SCRUB.githubTokenSpans(raw), want, JSON.stringify(raw.slice(0, 80)));
        // The bound: whether a character is masked depends on the M - 1 characters before it and the LOOKAHEAD after it,
        // so a scan that sees that much on each side of a character masks it as the one pass does, wherever it starts.
        const covered = new Uint8Array(raw.length);
        for (const [a, b] of want) covered.fill(1, a, b);
        for (let s = 0; s < raw.length; s += 7) {
            const end = s + M + 90, part = new Uint8Array(raw.length);
            for (const [a, b] of SCRUB.githubTokenSpans(raw.slice(s, end))) part.fill(1, s + a, s + b);
            for (let i = s + M - 1; i < Math.min(raw.length, end - LOOKAHEAD); i++) assert.equal(part[i], covered[i], `start ${s}, char ${i}`);
        }
    }
});

test("scrubAll and scrubRange on a github_pat_ body holding other prefixes: every read offset shows the one pass's text", () => {
    assert.equal(R.scrubAll(NESTED, [], []).text, "[a GitHub token] end");
    const M = R.margin([]);
    for (let off = 0; off <= NESTED.length; off++) {
        const lo = Math.max(0, off - M);
        const r = scrubRange(NESTED.slice(lo), off - lo, NESTED.length - lo, []);
        // reviews-1: from offset 270 (window lo 4) main's left-to-right scan read the nested github_pat_ to 297, and the
        // ghp_ token's body from 297 showed raw: "[a GitHub token]" and 77 c's.
        assert.equal(r.text, off < NESTED.length - 4 ? "[a GitHub token] end" : NESTED.slice(off), `offset ${off}`);
    }
});

test("heldCut never ends a head strictly inside any token match of the whole text, at any offset, at any cut", () => {
    const rnd = seeded(0x4e57);
    const texts = [NESTED];
    for (let i = 0; i < 40; i++) {
        let raw = "";
        while (raw.length < 400) raw += [nestedPat(rnd), `ghp_${"Ab3d".repeat(10)}`, "github_pat_", "ghp_", " ", "x"][rnd(6)];
        texts.push(raw);
    }
    for (const raw of texts) {
        const spans = tokenSpansRef(raw);
        for (let c = 0; c <= raw.length; c++) {
            const k = R.heldCut(raw.slice(0, c), [], []);
            const inside = spans.find(([a, b]) => a < k && k < b);
            assert.ok(!inside, `cut ${c} -> ${k} inside [${inside}] of ${JSON.stringify(raw.slice(0, 60))}`);
        }
    }
});

test("hits with one span: the lowest rank's marker is written (token, then config, then registry)", () => {
    // Rank breaks a tie only between hits of one span: a registered value that IS a token, or the config's form registered.
    const B = "Ab3dEf6hIj".repeat(4).slice(0, 36);
    const tok = R.registrySubs([{ name: "GH_PW", value: `ghp_${B}` }]);
    assert.equal(R.scrubAll(`x ghp_${B} end`, [], tok).text, "x [a GitHub token] end");
    const cfg = R.registrySubs([{ name: "KEY_PW", value: "gh-cfg-KEY-9gh" }]);
    assert.equal(R.scrubAll("x gh-cfg-KEY-9gh end", SCAN_CONFIG, cfg).text, "x [API key] end");
});

test("scrubRange writes the markers of hits that overlap the range, not of the other hits in their merged span", () => {
    // A [4,12) and B [8,16) merge into one span. A range that starts inside B alone writes B's marker only; one that ends
    // before B starts writes A's only. The hit outside the range was or will be written by the read that holds it.
    const subs = R.registrySubs([{ name: "A", value: "abcdefgh" }, { name: "B", value: "efghijkl" }]);
    const text = "0123abcdefghijkl9999";
    assert.equal(scrubRange(text, 13, 20, subs).text, "[REDACTED:B]9999");
    assert.equal(scrubRange(text, 0, 6, subs).text, "0123[REDACTED:A]");
    assert.equal(scrubRange(text, 0, 20, subs).text, "0123[REDACTED:A][REDACTED:B]9999");
});

// --- every other site that masks a token by shape takes the union: a scan from the left at any one of them shows a body ---

/** Two gh?_ tokens glued: a scan from the left reads the first body through the second's "ghp" and shows its body. */
const GLUED = `x ghp_${"A1b2".repeat(9)}ghp_${"C3d4".repeat(10)} y`;

test("scrubSecrets masks glued and nested tokens whole", () => {
    assert.equal(SCRUB.scrubSecrets(GLUED, []), "x [a GitHub token] y");
    assert.equal(SCRUB.scrubSecrets(NESTED, []), "[a GitHub token] end");
});

/** Each of the two byte masks on glued and nested tokens: every byte of the tokens masked, the text beside them kept. */
function masksTokensWhole(name, mask) {
    for (const [text, keep] of [[GLUED, 2], [NESTED, 0]]) {
        const tail = text.endsWith(" y") ? 2 : 4;
        const bytes = new TextEncoder().encode(text);
        mask(bytes, []);
        assert.equal(new TextDecoder().decode(bytes), text.slice(0, keep) + "*".repeat(text.length - keep - tail) + text.slice(text.length - tail), `${name}: ${text.slice(0, 24)}`);
    }
}

test("maskSecretBytes (a file's bytes under /files) masks every byte of glued and nested tokens", async () => {
    masksTokensWhole("maskSecretBytes", (await import("../src/secret-mask.ts")).maskSecretBytes);
});

test("fakeSecretBytes (a worker-served input's bytes) masks every byte of glued and nested tokens", async () => {
    masksTokensWhole("fakeSecretBytes", (await import("../src/secret-fake.ts")).fakeSecretBytes);
});
