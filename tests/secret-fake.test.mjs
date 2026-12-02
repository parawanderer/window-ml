// secret-fake.test.mjs — the per-session fake that stands in for a secret in `/files` bytes, and the splice that puts
// the real bytes back on a write (src/secret-fake.ts, rulings 100 and 101, SECRET_HANDLES.md): derivation, the mask,
// the occurrence rule, window locality, and the write-back round trip.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
    sessionFakeKey, deriveFakes, formMatches, fakeOverlap, fakeSecretBytes, findSlots, resolveSlots, applySplice, FAKE_MIN, namedForms, fakeSecretText,
} from "../src/secret-fake.ts";
import { secretFieldsOf, secretsOf, SHOWN_MARKERS, holdsShownMarker, GITHUB_TOKEN_PUT } from "../src/secret-scrub.ts";

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const master = Uint8Array.from({ length: 32 }, (_, i) => i);
const keyFor = (session) => sessionFakeKey(master, session);
const nf = (name, find, extra = {}) => ({ name, index: 0, find, ...extra });
const derive = async (forms, session = "s1") => deriveFakes(await keyFor(session), forms);
const mask = (s, forms) => { const b = enc(s); const n = fakeSecretBytes(b, forms); return { text: dec(b), n }; };
/** The whole write path: what P becomes when `written` is written over it. */
const write = (written, P, forms) => {
    const w = enc(written);
    const p = P === null ? null : enc(P);
    const r = resolveSlots(findSlots(w, forms), p, forms);
    return { text: dec(p ? applySplice(w, p, r.parts) : w), ...r };
};

// --- shape and stability (row 4) ---

test("a form of 8 bytes or more gets a fake of its own byte length, RDCT plus alphanumerics; a shorter one gets none", async () => {
    const forms = [nf("a", "12345678"), nf("b", "a-much-longer-secret-value"), nf("c", "héllo-wörld-ü"), nf("d", "1234567"), nf("e", "x")];
    const out = await derive(forms);
    assert.equal(FAKE_MIN, 8);
    for (const f of out.slice(0, 3)) {
        assert.equal(enc(f.fake).length, enc(f.find).length, f.name);
        assert.match(f.fake, /^RDCT[A-Za-z0-9]+$/);
    }
    assert.equal(out[3].fake, undefined);
    assert.equal(out[4].fake, undefined);
});

test("deriving twice gives the same fakes; another session gives different ones", async () => {
    const forms = [nf("a", "12345678"), nf("b", "a-much-longer-secret-value")];
    const one = await derive(forms);
    assert.deepEqual(await derive(forms), one);
    const other = await derive(forms, "s2");
    assert.notEqual(other[0].fake, one[0].fake);
    assert.notEqual(other[1].fake, one[1].fake);
});

test("200 eight-byte values: fakes pairwise distinct, none equal to, inside or around another fake or any form (case-folded)", async () => {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let x = 12345;
    const next = () => (x = (Math.imul(x, 1103515245) + 12345) >>> 0);
    const forms = [];
    for (let i = 0; i < 200; i++) {
        let v = "";
        for (let j = 0; j < 8; j++) v += chars[(next() >>> 8) % chars.length];
        forms.push(nf(`n${i}`, v));
    }
    const out = await derive(forms);
    const fakes = out.map((f) => f.fake.toLowerCase());
    const finds = forms.map((f) => f.find.toLowerCase());
    for (const f of out) assert.equal(f.fake.length, 8);
    assert.equal(new Set(fakes).size, 200);
    for (let i = 0; i < 200; i++) {
        for (let j = 0; j < 200; j++) {
            if (i !== j) assert.ok(!fakes[i].includes(fakes[j]), `fake ${i} holds fake ${j}`);
            assert.ok(!fakes[i].includes(finds[j]) && !finds[j].includes(fakes[i]), `fake ${i} against form ${j}`);
        }
    }
});

// --- stable order (D3) ---

test("deriving [A, B] then [A, B, C] keeps A's and B's fakes", async () => {
    const A = nf("a", "secret-aaaa"), B = nf("b", "secret-bbbb"), C = nf("c", "secret-cccc");
    const two = await derive([A, B]);
    const three = await derive([A, B, C]);
    assert.equal(three[0].fake, two[0].fake);
    assert.equal(three[1].fake, two[1].fake);
    assert.ok(three[2].fake);
});

// --- the mask ---

test("a value twice reads as its fake twice, same length; a fakeless form and a GitHub token read `*`; the return counts matches", async () => {
    const token = "ghp_" + "a1B2c3D4e5".repeat(3) + "abcdef";
    assert.equal(token.length, 40);
    const forms = await derive([nf("v", "s3cr3t-value"), nf("short", "tiny")]);
    const src = `a=s3cr3t-value b=s3cr3t-value c=tiny d=${token}`;
    const { text, n } = mask(src, forms);
    assert.equal(text.length, src.length);
    assert.equal(text, `a=${forms[0].fake} b=${forms[0].fake} c=**** d=${"*".repeat(40)}`);
    assert.equal(n, 4);
});

// --- nested forms (row 5) ---

test("a URL and the host forms inside it: the buffer reads as the URL's fake only, one occurrence", async () => {
    const forms = await derive([nf("url", "http://example.com:8080/v1"), nf("hp", "example.com:8080"), nf("host", "example.com", { ci: true })]);
    const src = "see http://example.com:8080/v1 end";
    const { text, n } = mask(src, forms);
    assert.equal(text, `see ${forms[0].fake} end`);
    assert.equal(n, 1);
    const ms = formMatches(enc(src), forms);
    assert.equal(ms.length, 1);
    assert.deepEqual(ms[0], { at: 4, end: 30, form: 0, occurrence: true });
});

// --- partial overlap (row 6) ---

test("two forms overlapping in part: both matches are non-occurrences and every byte reads `*`", async () => {
    const forms = await derive([nf("a", "abcdefgh12"), nf("b", "gh12345678")]);
    const src = "abcdefgh12345678";
    const ms = formMatches(enc(src), forms);
    assert.equal(ms.length, 2);
    assert.ok(ms.every((m) => !m.occurrence));
    assert.equal(mask(src, forms).text, "*".repeat(16));
});

test("a form overlapping itself (periodic): the two matches are non-occurrences and read `*`", async () => {
    const forms = await derive([nf("p", "abababab")]);
    const src = "ababababab";
    const ms = formMatches(enc(src), forms);
    assert.deepEqual(ms.map((m) => [m.at, m.occurrence]), [[0, false], [2, false]]);
    assert.equal(mask(src, forms).text, "*".repeat(10));
});

// --- a tie ---

test("one span, two forms with the same find under different names: the earlier form in the list is kept", () => {
    const a = nf("first", "same-value-1"), b = nf("second", "same-value-1");
    assert.deepEqual(formMatches(enc("x same-value-1 y"), [a, b]).map((m) => m.form), [0]);
    assert.deepEqual(formMatches(enc("x same-value-1 y"), [b, a]).map((m) => m.form), [0]);
});

// --- window locality ---

test("a window widened by fakeOverlap on each side masks to the same bytes as the whole buffer, for every window", async () => {
    const forms = await derive([nf("a", "abcdefgh12"), nf("b", "gh12345678"), nf("c", "zzzzzzzz"), nf("d", "Example.COM", { ci: true }), nf("e", "abababab")]);
    const src = "xx abcdefgh12345678 yy zzzzzzzzzz EXAMPLE.com ababababab abcdefgh12 gh12345678 zzzzzzzz example.com tail";
    const whole = enc(src);
    fakeSecretBytes(whole, forms);
    const w = fakeOverlap(forms);
    assert.equal(w, 2 * (11 - 1));
    for (let lo = 0; lo < src.length; lo += 3) {
        for (const len of [1, 5, 12, 30]) {
            const hi = Math.min(src.length, lo + len);
            const wlo = Math.max(0, lo - w), whi = Math.min(src.length, hi + w);
            const win = enc(src).slice(wlo, whi);
            fakeSecretBytes(win, forms);
            assert.equal(dec(win.slice(lo - wlo, hi - wlo)), dec(whole.slice(lo, hi)), `window ${lo}..${hi}`);
        }
    }
});

// --- round trip (row 1) ---

test("read, edit another line, write back: P with only that line changed; the name counted once, no literal", async () => {
    const forms = await derive([nf("tok", "s3cr3t-value-xyz")]);
    const P = "a=1\nkey=s3cr3t-value-xyz\nb=2\n";
    const read = enc(P);
    fakeSecretBytes(read, forms);
    assert.ok(dec(read).includes(forms[0].fake));
    const edited = dec(read).replace("b=2", "b=3");
    const r = write(edited, P, forms);
    assert.equal(r.text, "a=1\nkey=s3cr3t-value-xyz\nb=3\n");
    assert.deepEqual([...r.restored], [["tok", 1]]);
    assert.equal(r.literal, 0);
});

// --- markers (D4) ---

test("a marker where P holds the value restores the value's bytes, the length changing", async () => {
    const forms = await derive([nf("TOK", "s3cr3t-value-xyz", { marker: "[REDACTED:TOK]" })]);
    const r = write("key=[REDACTED:TOK];", "key=s3cr3t-value-xyz;", forms);
    assert.equal(r.text, "key=s3cr3t-value-xyz;");
    const r2 = write("[REDACTED:TOK]", "s3cr3t-value-xyz", forms);
    assert.equal(r2.text, "s3cr3t-value-xyz");
    assert.equal(r2.restored.get("TOK"), 1);
    assert.notEqual("[REDACTED:TOK]".length, r2.text.length);
});

test("the k-th marker takes the k-th occurrence by offset across that name's forms", async () => {
    const forms = await derive([
        { name: "TOK", index: 0, find: "tokenvalue-one", marker: "[REDACTED:TOK]" },
        { name: "TOK", index: 1, find: "tokenvalue-two", marker: "[REDACTED:TOK]" },
    ]);
    const r = write("A [REDACTED:TOK] B [REDACTED:TOK] C", "x tokenvalue-two y tokenvalue-one z", forms);
    assert.equal(r.text, "A tokenvalue-two B tokenvalue-one C");
    assert.equal(r.restored.get("TOK"), 2);
});

// --- no occurrence (row 9) ---

test("P missing, or P without the value: no parts, every slot literal, content unchanged", async () => {
    const forms = await derive([nf("tok", "s3cr3t-value-xyz")]);
    const written = `a=${forms[0].fake}\nb=${forms[0].fake}`;
    for (const P of [null, "nothing here"]) {
        const r = write(written, P, forms);
        assert.deepEqual(r.parts, []);
        assert.equal(r.literal, 2);
        assert.equal(r.text, written);
    }
});

// --- more slots than occurrences (D10) ---

test("two fakes written, P holds one occurrence: both take the first occurrence's bytes", async () => {
    const forms = await derive([nf("tok", "s3cr3t-value-xyz")]);
    const f = forms[0].fake;
    const r = write(`${f} and ${f}`, "key=s3cr3t-value-xyz", forms);
    assert.equal(r.text, "s3cr3t-value-xyz and s3cr3t-value-xyz");
    assert.equal(r.literal, 0);
    assert.equal(r.restored.get("tok"), 2);
});

// --- the upgrade row ---

test("a P stored with `********` where a value was: the run reads as text, a real value reads as its fake, an unchanged write lands equal to P", async () => {
    const forms = await derive([nf("tok", "real-value-12345")]);
    const P = "pw=********\nkey=real-value-12345\n";
    const read = enc(P);
    fakeSecretBytes(read, forms);
    assert.equal(dec(read), `pw=********\nkey=${forms[0].fake}\n`);
    const r = write(dec(read), P, forms);
    assert.equal(r.text, P);
    assert.equal(r.parts.length, 1, "the `*` run is not a slot");
    assert.equal(r.literal, 0);
});

// --- the stable order (namedForms, secretFieldsOf) ---

test("secretFieldsOf lists the four fields in a fixed order, and secretsOf is their merge", () => {
    const cfg = { chatUrl: "https://llm.example.com:8443/v1", apiKey: "sk-abcdefghijklmnop", modelFilter: "^(qwen|llama)", priceSnapshotUrl: "https://prices.example.org/p.json" };
    const fields = secretFieldsOf(cfg);
    assert.deepEqual(fields.map((f) => f.slug), ["window-ml-server", "window-ml-prices", "window-ml-api-key", "window-ml-model-filter"]);
    const flat = fields.flatMap((f) => f.subs);
    assert.deepEqual(new Set(secretsOf(cfg).map((s) => s.find)), new Set(flat.map((s) => s.find)));
    assert.deepEqual(secretFieldsOf({}).map((f) => f.subs.length), [0, 0, 0, 0]);
});

test("namedForms: config fields first (current config, then retired), then registry entries in stored order; only the API key and registry names carry a marker", () => {
    const now = secretFieldsOf({ chatUrl: "https://new.example.com", apiKey: "sk-abcdefghijklmnop" });
    const old = secretFieldsOf({ chatUrl: "https://old.example.com" });
    const forms = namedForms([now, old], [{ name: "B_TOKEN", value: "bbbbbbbbbbbb" }, { name: "A_TOKEN", value: "aaaaaaaaaaaa" }]);
    const names = [...new Set(forms.map((f) => f.name))];
    assert.deepEqual(names, ["window-ml-server", "window-ml-api-key", "B_TOKEN", "A_TOKEN"]);
    const server = forms.filter((f) => f.name === "window-ml-server");
    const firstOld = server.findIndex((f) => f.find.includes("old.example.com"));
    assert.ok(firstOld > 0 && server.slice(0, firstOld).every((f) => f.find.includes("new.example.com")), "the current config's forms come first");
    assert.ok(server.every((f) => f.marker === undefined && f.put === "[server]" && f.ci));
    assert.ok(forms.filter((f) => f.name === "window-ml-api-key").every((f) => f.marker === "[REDACTED:window-ml-api-key]" && f.put === f.marker));
    assert.ok(forms.filter((f) => f.name === "B_TOKEN").every((f) => f.marker === "[REDACTED:B_TOKEN]"));
});

test("namedForms: a form already listed is not listed again, and the indices of its name's other forms do not move", () => {
    const one = namedForms([], [{ name: "X", value: "shared-value-1" }]);
    const two = namedForms([], [{ name: "W", value: "shared-value-1" }, { name: "X", value: "shared-value-1" }]);
    assert.equal(two.filter((f) => f.name === "X").length, 0, "every form of X is W's");
    const idx = (list, name) => list.filter((f) => f.name === name).map((f) => [f.find, f.index]);
    assert.deepEqual(idx(two, "W"), idx(one, "X"));
});

test("adding a registry entry leaves every earlier fake unchanged", async () => {
    const fields = [secretFieldsOf({ apiKey: "sk-abcdefghijklmnop" })];
    const before = await derive(namedForms(fields, [{ name: "A", value: "value-aaaaaaaa" }]));
    const after = await derive(namedForms(fields, [{ name: "A", value: "value-aaaaaaaa" }, { name: "B", value: "value-bbbbbbbb" }]));
    for (const f of before) assert.equal(after.find((g) => g.find === f.find)?.fake, f.fake);
});

test("a config field changed mid-session: the replaced value's fake moves, the new value's is a fresh worker's, another field's stays (D3, a stated limit)", async () => {
    const fakesOf = (forms, find) => forms.filter((f) => f.find === find).map((f) => f.fake);
    const server = "https://llm.example.com:8443/v1";
    const oldKey = "sk-oldoldoldoldold";
    const newKey = "sk-newnewnewnewnew";   // the same length, so only the index parts their fakes
    // Before the change the old key is current. After it the new key is current, and the worker remembers the old key
    // the way sw-scrub.ts does: a retired config holding only the field that changed.
    const before = await derive(namedForms([secretFieldsOf({ chatUrl: server, apiKey: oldKey })], []));
    const after = await derive(namedForms([secretFieldsOf({ chatUrl: server, apiKey: newKey }), secretFieldsOf({ apiKey: oldKey })], []));
    const fresh = await derive(namedForms([secretFieldsOf({ chatUrl: server, apiKey: newKey })], []));
    assert.ok(fakesOf(before, oldKey)[0] && fakesOf(after, oldKey)[0]);
    assert.notDeepEqual(fakesOf(after, oldKey), fakesOf(before, oldKey), "the replaced value's fake changes: one read before the change is dead");
    assert.deepEqual(fakesOf(after, newKey), fakesOf(fresh, newKey), "the current value's fake is the one a worker with no retired config derives");
    for (const f of before.filter((g) => g.name === "window-ml-server")) {
        assert.equal(after.find((g) => g.find === f.find)?.fake, f.fake, "another field's fakes do not move");
    }
    // An eviction empties `retired`: the current value's fake is the same before and after it.
    const evicted = await derive(namedForms([secretFieldsOf({ chatUrl: server, apiKey: newKey })], []));
    assert.deepEqual(fakesOf(evicted, newKey), fakesOf(after, newKey), "the current value's fake survives an eviction");
    // A file holding the old key, read before the change and written back after it: the fake lands as written.
    const P = `key=${oldKey}\n`;
    const read = mask(P, before).text;
    assert.equal(read, `key=${fakesOf(before, oldKey)[0]}\n`);
    const w = write(read, P, after);
    assert.equal(w.text, read, "the stored bytes are the fake, literally");
    assert.equal(w.literal, 1);
    assert.equal(w.parts.length, 0);
    // The replaced value is still masked on a read after the change.
    const later = mask(P, after).text;
    assert.ok(!later.includes(oldKey), "the replaced value is masked after the change");
    assert.equal(later, `key=${fakesOf(after, oldKey)[0]}\n`);
});

// --- a text masked for a worker-served input (ruling 133) ---

test("fakeSecretText: a table cell reads its occurrence as the fake, keeps its byte length and its other characters, and is the same string when nothing matched", async () => {
    const forms = await derive([nf("tok", "välue-1234567")]);
    const cell = "naïve välue-1234567 ✓";
    const out = fakeSecretText(cell, forms);
    assert.equal(out, `naïve ${forms[0].fake} ✓`);
    assert.equal(enc(out).length, enc(cell).length);
    assert.equal(fakeSecretText("nothing here", forms), "nothing here");
});

// --- the shown markers are one static list (ruling 131) ---

// Every put the scrub can write into a name, enumerated from the functions that write them with every field set (never
// sampled): each must hold a SHOWN_MARKERS entry, or a refusal keyed on the list would let that name through.
test("SHOWN_MARKERS covers every put the scrub can write into a shown name, with every secret set", () => {
    const config = { chatUrl: "https://srv.example.com:8080/api", priceSnapshotUrl: "https://prices.example.net/p.json", apiKey: "sk-abcdefghijklmnopqrstuv", modelFilter: "^(qwen|llama).*$" };
    const fields = secretFieldsOf(config);
    // A new field is a new put: this list is where it is noticed.
    assert.deepEqual(fields.map((f) => f.slug), ["window-ml-server", "window-ml-prices", "window-ml-api-key", "window-ml-model-filter"]);
    const puts = new Set(fields.flatMap((f) => f.subs.map((s) => s.put)));
    for (const f of fields) assert.ok(f.subs.length > 0, `${f.slug} wrote no put with its secret set`);
    for (const n of namedForms([fields], [{ name: "DB_PASS", value: "correct-horse-battery" }])) puts.add(n.put);
    puts.add(GITHUB_TOKEN_PUT);
    puts.add("[REDACTED]");
    assert.ok(puts.has("([model filter])") && puts.has("[model filter]") && puts.has("[REDACTED:DB_PASS]"), [...puts].join(" "));
    for (const p of puts) assert.ok(holdsShownMarker(p), `the put ${p} is not in SHOWN_MARKERS`);
});

test("SHOWN_MARKERS is the same whatever is configured, and near-misses hold none", () => {
    assert.deepEqual([...SHOWN_MARKERS], ["[REDACTED", "[a GitHub token]", "[server]", "[price service]", "[API key]", "[model filter]"]);
    for (const s of ["[0-9]*.csv", "[redacted:x]", "REDACTED", "server", "[serve]", "[ server]", "API key", "[a github token]"]) assert.equal(holdsShownMarker(s), false, s);
    for (const s of ["a/[REDACTED:X]/b", "x[server]", "([model filter])"]) assert.equal(holdsShownMarker(s), true, s);
});
