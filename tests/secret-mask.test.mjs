// secret-mask.test.mjs — the byte mask of Python's `/files` mount (src/secret-mask.ts): every match of a secret's form
// becomes as many `*` bytes, so the length and every offset stay. Spec: docs/spec/FILE_ATTACHMENTS.md, "Python's view:
// two mounts". The reader's use of it (the widened window, a match across reads) is in ranged-reader.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { maskSecretBytes, maskOverlap, maskName, MASK_BYTE, byteString } from "../src/secret-mask.ts";
import { GITHUB_TOKEN } from "../src/secret-scrub.ts";

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const masked = (s, forms) => { const b = enc(s); const n = maskSecretBytes(b, forms); return { text: dec(b), n, len: b.length }; };

// --- what is masked ---

test("a form's every byte becomes `*`, the length unchanged, the rest untouched", () => {
    const { text, n, len } = masked("key=s3cr3t-value; next", [{ find: "s3cr3t-value" }]);
    assert.equal(text, "key=************; next");
    assert.equal(len, "key=s3cr3t-value; next".length);
    assert.equal(n, 1);
    assert.equal(MASK_BYTE, "*".charCodeAt(0));
});

test("every occurrence is masked, overlapping ones included, and a form of nothing is skipped", () => {
    assert.equal(masked("ab-s3cr3t-s3cr3t-cd", [{ find: "s3cr3t" }]).text, "ab-******-******-cd");
    assert.equal(masked("aaaaa", [{ find: "aaaa" }]).text, "*****", "two overlapping matches mask their union");
    assert.deepEqual(masked("plain", [{ find: "" }]), { text: "plain", n: 0, len: 5 });
    assert.deepEqual(masked("plain", []), { text: "plain", n: 0, len: 5 });
});

test("a ci form matches ASCII letters in any case and folds nothing else; a form without ci is exact", () => {
    assert.equal(masked("GET HTTP://HOST.example/x", [{ find: "http://host.EXAMPLE", ci: true }]).text, "GET *******************/x");
    assert.equal(masked("HUNTER2-horse", [{ find: "hunter2-horse" }]).text, "HUNTER2-horse");
    // É (C3 89) and é (C3 A9) are different bytes: folding only ASCII keeps every byte's offset.
    assert.equal(masked("pÉss-word-x", [{ find: "péss-word", ci: true }]).text, "pÉss-word-x");
});

test("a form with non-ASCII characters is matched as its UTF-8 bytes, each byte masked", () => {
    const { text, len } = masked("[pässwörd-ü]", [{ find: "pässwörd-ü" }]);
    assert.equal(len, enc("[pässwörd-ü]").length);
    assert.equal(text, `[${"*".repeat(enc("pässwörd-ü").length)}]`);
});

test("a GitHub token is masked with no form given", () => {
    const tok = `ghp_${"A".repeat(36)}`;
    assert.equal(masked(`token: ${tok} end`, []).text, `token: ${"*".repeat(tok.length)} end`);
});

test("a GitHub token glued to a letter, a digit or `_` on either side is masked whole (the shape has no word boundary)", () => {
    const body = "a1B2".repeat(9);
    // A letter or digit after the body is more body (up to 255); `_` is not a `ghp_` body character and stays.
    for (const [before, after, more] of [["x", "", ""], ["7", "", ""], ["_", "", ""], ["", "_backup", ""], ["x", "Z", "Z"]]) {
        const tok = `ghp_${body}${more}`;
        assert.equal(masked(`k=${before}ghp_${body}${after} end`, []).text, `k=${before}${"*".repeat(tok.length)}${after.slice(more.length)} end`, `${before}…${after}`);
    }
});

test("binary bytes around a match are left exactly as they were", () => {
    const b = Uint8Array.from([0, 255, 128, ...enc("s3cr3t-value"), 7, 0x80, 0xff]);
    maskSecretBytes(b, [{ find: "s3cr3t-value" }]);
    assert.deepEqual([...b], [0, 255, 128, ...new Array(12).fill(0x2a), 7, 0x80, 0xff]);
});

// --- the overlap ---

test("the overlap is the longest form's UTF-8 length less one, at least the GitHub token's 266 less one", () => {
    assert.equal(maskOverlap([]), 265);
    assert.equal(maskOverlap([{ find: "short" }]), 265);
    assert.equal(maskOverlap([{ find: "x".repeat(400) }, { find: "y" }]), 399);
    assert.equal(maskOverlap([{ find: "é".repeat(200) }]), 399, "counted in bytes, not characters");
});

// --- maskName: a file name as /files shows it ---

test("a form in a name becomes its put", () => {
    assert.equal(maskName("dump-hunter2.txt", [{ find: "hunter2", put: "[REDACTED:DB_PASS]" }]), "dump-[REDACTED:DB_PASS].txt");
});

test("two forms in one name are each replaced by their own put", () => {
    const forms = [{ find: "alpha-secret", put: "[REDACTED:A]" }, { find: "beta-secret", put: "[REDACTED:B]" }];
    assert.equal(maskName("alpha-secret_beta-secret", forms), "[REDACTED:A]_[REDACTED:B]");
});

test("the longest form at a position wins over a shorter one that is its prefix", () => {
    const forms = [{ find: "abc", put: "[S]" }, { find: "abcdef", put: "[L]" }];
    assert.equal(maskName("x-abcdef-y", forms), "x-[L]-y");
    assert.equal(maskName("x-abcdef-y", [...forms].reverse()), "x-[L]-y", "the order of the forms does not matter");
});

test("a ci form matches in any ASCII case, a case-sensitive one does not", () => {
    assert.equal(maskName("a-HuNtEr2-b", [{ find: "hunter2", ci: true, put: "[P]" }]), "a-[P]-b");
    assert.equal(maskName("a-HuNtEr2-b", [{ find: "hunter2", put: "[P]" }]), "a-HuNtEr2-b");
});

test("a form with no put shows [REDACTED]", () => {
    assert.equal(maskName("k-secretval.txt", [{ find: "secretval" }]), "k-[REDACTED].txt");
});

test("a GitHub token in a name shows [a GitHub token]", () => {
    assert.equal(maskName(`t-ghp_${"a1B2".repeat(9)}.txt`, []), "t-[a GitHub token].txt");
});

test("a GitHub token glued to a letter, a digit or `_` in a name shows [a GitHub token] (the shape has no word boundary)", () => {
    const body = "a1B2".repeat(9);
    assert.equal(maskName(`backupghp_${body}.txt`, []), "backup[a GitHub token].txt");
    assert.equal(maskName(`v7ghp_${body}.txt`, []), "v7[a GitHub token].txt");
    assert.equal(maskName(`x_ghs_${body}_old.txt`, []), "x_[a GitHub token]_old.txt");
});

test("UPGRADE: a name shows differently from main only where main showed a character inside a hit, or a form lies inside a token's body", () => {
    // main's maskName, kept as the reference: the longest form at each position first, then the token, with word
    // boundaries, over that OUTPUT. Each output character carries the stored index it came from (-1 for a marker's).
    const MAIN_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b/g;
    const fold = (x) => x.replace(/[A-Z]+/g, (m) => m.toLowerCase());
    const mainMask = (name, forms) => {
        const live = forms.filter((f) => f.find).sort((x, y) => y.find.length - x.find.length);
        const folded = fold(name);
        let out = "", from = [];
        for (let i = 0; i < name.length;) {
            const hit = live.find((f) => (f.ci ? folded.startsWith(fold(f.find), i) : name.startsWith(f.find, i)));
            if (hit) { const p = hit.put ?? "[REDACTED]"; out += p; from.push(...Array(p.length).fill(-1)); i += hit.find.length; } else { out += name[i]; from.push(i++); }
        }
        let text = "", kept = [], pos = 0;
        for (const m of out.matchAll(MAIN_TOKEN)) { text += out.slice(pos, m.index) + "[a GitHub token]"; kept.push(...from.slice(pos, m.index)); pos = m.index + m[0].length; }
        text += out.slice(pos); kept.push(...from.slice(pos));
        return { text, kept: kept.filter((k) => k >= 0) };
    };
    // Every hit on the stored name, as the one scan finds them: each occurrence of each form, the token by its shape.
    const hitsOf = (name, forms) => {
        const hits = [], tokens = [];
        for (const f of forms) {
            const hay = f.ci ? name.toLowerCase() : name, needle = f.ci ? f.find.toLowerCase() : f.find;
            for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) hits.push([i, i + f.find.length]);
        }
        for (const m of name.matchAll(new RegExp(GITHUB_TOKEN))) tokens.push([m.index, m.index + m[0].length]);
        return { forms: hits, tokens, all: [...hits, ...tokens] };
    };
    const forms = [{ find: "Secret-77gh", put: "[REDACTED:GH_PW]" }, { find: "abcdefgh", put: "[REDACTED:A]" }, { find: "efghijkl", put: "[REDACTED:B]" },
        { find: "srv.example", put: "[server]", ci: true }, { find: "pw-9zQ]", put: "[REDACTED:C]" }, { find: "]tail-77", put: "[REDACTED:D]" }, { find: "bücher.example", put: "[server]", ci: true }];
    let seed = 0x2a7e;
    const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return (seed >>> 8) % n; };
    const AN = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const kinds = { same: 0, leaked: 0, inToken: 0 };
    for (let i = 0; i < 3000; i++) {
        const token = `gh${"pousr"[rnd(5)]}_${Array.from({ length: 36 + rnd(8) }, () => AN[rnd(62)]).join("")}`;
        const parts = [...forms.map((f) => f.find), "SRV.EXAMPLE", "BÜCHER.EXAMPLE", token, "x", "7", "_", "-", ".", "gh", "ab", "ijkl", "]", " ", "é", ".txt"];
        let name = "";
        for (let k = 0; k < 2 + rnd(6); k++) name += parts[rnd(parts.length)];
        const main = mainMask(name, forms), now = maskName(name, forms);
        if (main.text === now) { kinds.same++; continue; }
        const hits = hitsOf(name, forms);
        const leaked = main.kept.some((k) => hits.all.some(([s, e]) => s <= k && k < e));
        // A form all of whose characters are a token's body, glued after one: the token's greedy body now covers it, and
        // the token's marker stands for both, where main wrote the form's marker after the token's.
        const inToken = hits.forms.some(([s, e]) => hits.tokens.some(([ts, te]) => ts <= s && e <= te));
        if (leaked) kinds.leaked++; else if (inToken) kinds.inToken++;
        // A name main showed without a character of any hit reads the same now, but for a form inside a token's body. (A
        // name main left unmasked, a glued token or a non-ASCII letter in another case, is among the leaks.)
        assert.ok(leaked || inToken, `${JSON.stringify(name)}: main ${JSON.stringify(main.text)}, now ${JSON.stringify(now)}`);
    }
    assert.ok(kinds.leaked > 50 && kinds.inToken > 5 && kinds.same > 500, JSON.stringify(kinds));
});

test("a name with no match is returned unchanged", () => {
    assert.equal(maskName("plain.txt", [{ find: "nothere", put: "[X]" }]), "plain.txt");
    assert.equal(maskName("plain.txt", []), "plain.txt");
});

test("an empty find is ignored", () => {
    assert.equal(maskName("plain.txt", [{ find: "", put: "[X]" }]), "plain.txt");
    assert.equal(maskName("a-s3-b", [{ find: "", put: "[X]" }, { find: "s3", put: "[Y]" }]), "a-[Y]-b");
});

// --- byteString: one character per byte ---

test("byteString is one character per byte on both of its paths: all-ASCII bytes, and bytes with any above 0x7f", () => {
    const perByte = (b) => Array.from(b, (c) => String.fromCharCode(c)).join("");
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    const enc = new TextEncoder();
    const cases = {
        "empty": new Uint8Array(0),
        "every ASCII byte": all.subarray(0, 128),
        "every byte": all,
        "0x80 to 0x9f, which windows-1252 maps elsewhere": all.subarray(0x80, 0xa0),
        "a high byte between ASCII": Uint8Array.from([0x41, 0x80, 0x42]),
        "a high byte last": Uint8Array.from([0x41, 0x42, 0xff]),
        "0xfe 0xff and 0xff 0xfe first, which a UTF-16 decoder could read as a byte order mark": Uint8Array.from([0xfe, 0xff, 0xff, 0xfe, 0x41]),
        "UTF-8 of two-, three- and four-byte characters": enc.encode("café ✓ 😀"),
        "a megabyte of ASCII": enc.encode("a".repeat(1_000_000)),
        "a megabyte of ASCII with one high byte": enc.encode("a".repeat(999_998) + "é"),
        "a megabyte of mixed text": enc.encode("café ✓ 😀 ".repeat(70_000)),
    };
    for (const [label, b] of Object.entries(cases)) {
        const s = byteString(b);
        assert.equal(s.length, b.length, label);
        assert.ok(s === perByte(b), label);
    }
});
