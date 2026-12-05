// redteam-files-scrub.test.mjs — the scrub inside /files's read keeps its promises under the shapes a reader can force (#2058): a
// secret split across a chunk boundary, at EVERY split offset of every form (enumerated, not sampled), at either edge of the file,
// longer than the range read, in another encoding, or registered mid-session is masked byte for byte with 0x2A and the length never
// changes; a malformed forms answer is EIO and writes nothing; and FILES_SECRET_FORMS answers the offscreen document alone. Source:
// src/secret-mask.ts, src/session/ranged-reader.ts (the read's widened window), src/sw/sw-python.ts (filesSecretForms).
import { test } from "node:test";
import assert from "node:assert/strict";
import { RangedReader } from "../src/session/ranged-reader.ts";
import { maskSecretBytes, maskOverlap, MASK_BYTE } from "../src/secret-mask.ts";
import { fakeSecretBytes } from "../src/secret-fake.ts";

const SECRET = "sk-live-1234567890abc";
const enc = new TextEncoder();
const bytes = (s) => enc.encode(s);

/** A reader over one file's bytes, whose forms a test can change between reads. */
function readerWith(content, forms = [{ find: SECRET }]) {
    let current = forms;
    const source = {
        attached: async () => [{ handle: "h1", name: "f.bin", key: "k1", bytes: content.length, sha256: "s", attachedMs: 1 }],
        blob: async () => new Blob([content]),
        secretForms: async () => current,
    };
    const reader = new RangedReader({ source });
    const ch = reader.openChannel("files");
    ch.setSession("run-1");
    return { ch, setForms: (f) => { current = f; } };
}
async function readAll(ch, size, chunk = 512 * 1024) {
    const { fd } = await ch.open("attached/h1/f.bin");
    const out = [];
    for (let pos = 0; pos < size; pos += chunk) {
        const dest = new Uint8Array(Math.min(chunk, size - pos));
        const n = await ch.read(fd, pos, dest.length, dest);
        out.push(dest.subarray(0, n));
    }
    return Buffer.concat(out);
}
const plaintext = (buf, secret = SECRET) => Buffer.from(buf).includes(Buffer.from(secret));

// --- the match is found wherever the range boundary falls ---

test("RED TEAM (scrub): a value split across a 512 KiB boundary is masked by both reads, and the length never changes", async () => {
    const content = new Uint8Array(1024).fill(0x41);
    content.set(bytes(SECRET), 500);         // spans 500..520: across the 512 boundary
    const { ch } = readerWith(content);
    const whole = await readAll(ch, 1024, 512);
    assert.equal(whole.length, 1024, "the read changed the length");
    assert.equal(plaintext(whole), false, "the value survived across the boundary");
    for (let i = 500; i < 500 + SECRET.length; i++) assert.equal(whole[i], MASK_BYTE, `byte ${i} is not 0x2A`);
    // The halves are each masked: neither half holds the value in plaintext.
    assert.equal(plaintext(whole.subarray(0, 512)), false);
    assert.equal(plaintext(whole.subarray(512)), false);
});

test("RED TEAM (scrub): a value at the first byte and one ending at the last are both masked (the window is clamped)", async () => {
    const head = Buffer.concat([Buffer.from(SECRET), Buffer.from("tail")]);
    const tail = Buffer.concat([Buffer.from("head"), Buffer.from(SECRET)]);
    for (const [content, what] of [[new Uint8Array(head), "start"], [new Uint8Array(tail), "end"]]) {
        const { ch } = readerWith(content);
        const whole = await readAll(ch, content.length);
        assert.equal(plaintext(whole), false, `${what}: the value survived`);
        assert.equal(whole.length, content.length, `${what}: the length changed`);
    }
});

test("RED TEAM (scrub): a value longer than the range read, straddling both of its edges, still masks every byte of it", async () => {
    const form = "Z".repeat(40);
    const content = bytes("abcd" + form + "efgh");
    const { ch } = readerWith(content, [{ find: form }]);
    const { fd } = await ch.open("attached/h1/f.bin");
    const dest = new Uint8Array(4);
    const n = await ch.read(fd, 22, 4, dest);      // four bytes from the middle of the 40
    assert.equal(n, 4);
    assert.deepEqual([...dest], [MASK_BYTE, MASK_BYTE, MASK_BYTE, MASK_BYTE], "a middle range escaped the widened window");
});

// --- every split offset, enumerated ---

/** Every fragment of `form`'s bytes long enough to matter: 6 bytes, the shortest window a search would use. */
const fragmentsOf = (form) => {
    const b = bytes(form);
    const out = [];
    for (let i = 0; i + 6 <= b.length; i++) out.push(b.slice(i, i + 6));
    return out;
};
/** What a read of the whole file answers, the law every range must agree with. */
const wholeMask = (content, forms) => { const copy = new Uint8Array(content); fakeSecretBytes(copy, forms); return copy; };

// ENUMERATED, not sampled: the boundary walks through each form one byte at a time, so every way a caller can cut the
// file is measured. The multi-byte form and the CRLF are here because the reader never decodes: the split is on UTF-8
// bytes, and a boundary inside a character has no decoder to fool — what must hold is that neither read answers any
// fragment of the form's bytes.
//
// The two GitHub tokens have NO registered form: they are matched by SHAPE (secret-mask.ts, githubTokenSpans), and the
// reader's widening must cover the shape's longest reach (maskOverlap's 265) when no form names it. A read widened by
// the registered forms alone answers the half of a token the window reached and the other half in the next read.
//
// ONE TEST PER CASE, not a loop inside one test: a loop stops at its first failing case, so under the widening
// mutation the ghp_ case fails and github_pat_ is never shown to fail on its own — and the token shapes are the only
// cases that can catch a widening narrowed below GITHUB_TOKEN_MAX.
const GHP = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";        // 36 after the prefix
const PAT = "github_pat_" + "11ABCDEFG0123456789_abcde";              // 25 after the prefix
/** `label` names the row; the fourth element is its forms list: `null` registers the form itself (the default), and `[]` registers none, leaving the match to the GitHub-token shape alone. */
const SPLIT_CASES = [
    ["a registered value", SECRET, "left-pad " + SECRET + " right-pad", null],
    ["a URL", "https://chat.example.com:8443/api/", "a https://chat.example.com:8443/api/\r\nb", null],
    ["a multi-byte form", "pässwörd-α-β", "x pässwörd-α-β\r\ny", null],
    ["a ghp_ token with no registered form", GHP, "x " + GHP + " y", []],
    ["a github_pat_ token with no registered form", PAT, "x " + PAT + " y", []],
];
for (const [label, form, text, registered] of SPLIT_CASES) {
    test(`RED TEAM (scrub): ${label} is masked in EVERY split of the file, at every offset, through the live read`, async () => {
        const content = bytes(text);
        const forms = registered ?? [{ find: form }];
        const want = wholeMask(content, forms);
        const frags = fragmentsOf(form);
        const { ch } = readerWith(content, forms);
        const { fd } = await ch.open("attached/h1/f.bin");
        for (let at = 0; at <= content.length; at++) {
            const first = new Uint8Array(at);
            const second = new Uint8Array(content.length - at);
            assert.equal(await ch.read(fd, 0, at, first), at, `${form.slice(0, 9)}…: read [0,${at})`);
            assert.equal(await ch.read(fd, at, second.length, second), second.length, `${form.slice(0, 9)}…: read [${at},${content.length})`);
            assert.deepEqual([...first], [...want.subarray(0, at)], `${form.slice(0, 9)}…: the first read is not that range of the whole mask, split at ${at}`);
            assert.deepEqual([...second], [...want.subarray(at)], `${form.slice(0, 9)}…: the second read is not that range of the whole mask, split at ${at}`);
            for (const part of [first, second]) {
                for (const f of frags) {
                    assert.ok(!Buffer.from(part).includes(Buffer.from(f)), `${form.slice(0, 9)}…: a fragment was answered at split ${at}: ${JSON.stringify(Buffer.from(part).toString("latin1"))}`);
                }
            }
        }
    });
}

test("RED TEAM (scrub): a form longer than any read window is not split at any of its offsets either", async () => {
    // The form sets the widening: every read's window is widened by the longest form less one byte, so a form this
    // long exercises the branch at its own scale. Every offset is enumerated; the fragment scan is sampled over the
    // form's length (every 97th window), since the equality above already holds for every byte of every read.
    const form = "q7X".repeat(1000) + "L";   // 3001 bytes
    const content = bytes("Z".repeat(7) + form + "Z".repeat(7));
    const forms = [{ find: form }];
    const want = wholeMask(content, forms);
    const frags = fragmentsOf(form).filter((_, i) => i % 97 === 0);
    const { ch } = readerWith(content, forms);
    const { fd } = await ch.open("attached/h1/f.bin");
    for (let at = 0; at <= content.length; at++) {
        const first = new Uint8Array(at);
        const second = new Uint8Array(content.length - at);
        assert.equal(await ch.read(fd, 0, at, first), at, `read [0,${at})`);
        assert.equal(await ch.read(fd, at, second.length, second), second.length, `read [${at},${content.length})`);
        assert.deepEqual([...first], [...want.subarray(0, at)], `the first read is not that range of the whole mask, split at ${at}`);
        assert.deepEqual([...second], [...want.subarray(at)], `the second read is not that range of the whole mask, split at ${at}`);
        for (const part of [first, second]) {
            for (const f of frags) assert.ok(!Buffer.from(part).includes(Buffer.from(f)), `a fragment was answered at split ${at}`);
        }
    }
});

test("RED TEAM (scrub): the filler is 0x2A per byte, so st_size and every later offset are unchanged", async () => {
    const content = new Uint8Array(64).fill(0x42);
    content.set(bytes(SECRET), 10);
    const { ch } = readerWith(content);
    const st = await ch.stat("attached/h1/f.bin");
    const whole = await readAll(ch, 64);
    assert.equal(st.size, 64, "st_size changed");
    assert.equal(Buffer.from(whole.subarray(0, 10)).toString(), Buffer.from(content.subarray(0, 10)).toString(), "bytes before the match changed");
    assert.equal(Buffer.from(whole.subarray(10 + SECRET.length)).toString(), Buffer.from(content.subarray(10 + SECRET.length)).toString(), "bytes after the match changed");
});

test("RED TEAM (scrub): a binary file whose member holds the value still parses — its offset table is untouched", async () => {
    // An "archive": two u32 offsets at 0 and 4, then members. Only the member's value bytes may change.
    const header = new Uint8Array(8);
    new DataView(header.buffer).setUint32(0, 8, true);
    new DataView(header.buffer).setUint32(4, 9 + SECRET.length, true);
    const member1 = bytes(SECRET);
    const member2 = bytes("payload!");
    const content = Buffer.concat([Buffer.from(header), Buffer.from(member1), Buffer.from(member2)]);
    const { ch } = readerWith(new Uint8Array(content));
    const whole = await readAll(ch, content.length);
    const view = new DataView(whole.buffer, whole.byteOffset, whole.byteLength);
    assert.equal(view.getUint32(0, true), 8, "the first member's offset moved");
    assert.equal(view.getUint32(4, true), 9 + SECRET.length, "the second member's offset moved or the file shrank");
    assert.equal(plaintext(whole), false, "the member's value survived");
});

test("RED TEAM (scrub): a form with non-ASCII characters is matched as its UTF-8 bytes", async () => {
    const form = "clé-secrète";
    const content = bytes("x" + form + "y");
    const { ch } = readerWith(content, [{ find: form }]);
    const whole = await readAll(ch, content.length);
    assert.equal(plaintext(whole, form), false, "the UTF-8 form survived");
    assert.equal(whole.length, content.length);
    assert.equal(whole[0], 0x78);
    assert.equal(whole[whole.length - 1], 0x79);
});

test("RED TEAM (scrub): a value registered after the first read masks the next one (the forms are asked every read)", async () => {
    const content = bytes("before " + SECRET + " after");
    const { ch, setForms } = readerWith(content, []);
    const first = await readAll(ch, content.length);
    assert.equal(plaintext(first), true, "positive control: with no forms registered the bytes are the file's");
    setForms([{ find: SECRET }]);
    const second = await readAll(ch, content.length);
    assert.equal(plaintext(second), false, "a value registered mid-session was not masked");
});

test("RED TEAM (scrub): a malformed or failed forms answer is EIO, and not one byte of it reaches dest", async () => {
    const content = bytes("payload " + SECRET);
    for (const forms of [null, "x", {}, [{ find: 5 }], [{ nope: "x" }]]) {
        const source = { attached: async () => [{ handle: "h1", name: "f.bin", key: "k1", bytes: content.length, sha256: "s", attachedMs: 1 }], blob: async () => new Blob([content]), secretForms: async () => forms };
        const reader = new RangedReader({ source });
        const ch = reader.openChannel("files");
        ch.setSession("run-1");
        const { fd } = await ch.open("attached/h1/f.bin");
        const dest = new Uint8Array(content.length).fill(0xaa);
        await assert.rejects(ch.read(fd, 0, content.length, dest), (e) => e?.code === "EIO" && !JSON.stringify(e).includes(SECRET), JSON.stringify(forms));
        assert.deepEqual([...dest], [...new Uint8Array(content.length).fill(0xaa)], "an unscrubbed read wrote into dest");
    }
});

test("RED TEAM (scrub): writes are not masked because they are never written — EROFS on every verb", async () => {
    const { ch } = readerWith(bytes("x"));
    const txn = await ch.begin();
    await assert.rejects(ch.openWrite("attached/h1/f.bin", "w", txn), (e) => e?.code === "EROFS");
    await assert.rejects(ch.openWrite("agent/x.txt", "w", txn), (e) => e?.code === "EROFS");
});

test("RED TEAM (scrub): maskSecretBytes masks overlapping matches whole and counts each", () => {
    const buf = bytes("abcabcabc");
    const n = maskSecretBytes(buf, [{ find: "abcabc" }, { find: "bca" }]);
    assert.equal(n, 4, "abcabc once and bca at 1, 4 and 7 — overlapping matches each count");
    assert.deepEqual([...buf], [42, 42, 42, 42, 42, 42, 42, 42, 42]);
    assert.equal(maskOverlap([{ find: "é" }]), 265, "the overlap is the GitHub token's 266 less one when it is longest");
});

// --- the forms themselves: the offscreen document's alone, and never logged or sent to the worker ---

test("RED TEAM (scrub): FILES_SECRET_FORMS answers the offscreen document alone, and a form is never logged or posted to the worker", { timeout: 60000 }, async () => {
    const { wireRun, OFFSCREEN, SITE, plain } = await import("./ml-wire-harness.mjs");
    const logged = [];
    const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info };
    for (const k of Object.keys(orig)) console[k] = (...a) => { logged.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")); };
    let out;
    try {
        out = await wireRun(async () => {}, { files: [{ name: "a.txt", type: "text/plain", text: "x" }], calls: [{ name: "python_exec", args: { code: "print(1)" } }], store: true });
    } finally { Object.assign(console, orig); }
    const { bg, pyRuns, hash } = out;
    // The forms are per SESSION (secret-fake.ts): a message naming none is answered `{ forms: null }`, which fails every
    // read, so the ask carries the run's session and the rows below assert the sender gate around it.
    const ask = (sender = OFFSCREEN) => bg.send({ type: "FILES_SECRET_FORMS", session: hash }, { ...sender }).then(plain);
    const good = await ask();
    assert.ok(Array.isArray(good.forms) && good.forms.length > 0, "positive control: the offscreen document gets forms");
    // A form that exists only as a form — the percent-encoded chat URL — is the marker a leak would carry.
    const marker = good.forms.map((f) => String(f.find)).find((f) => f.includes("%3A%2F%2F"));
    assert.ok(marker, JSON.stringify(good.forms).slice(0, 200));
    const PAGE = { tab: { id: SITE.id, url: SITE.url }, url: SITE.url, origin: "https://site.example" };
    for (const [what, sender] of [
        ["a page's tab", PAGE],
        ["a content script", { id: "test", tab: { id: SITE.id, url: SITE.url }, url: SITE.url }],
        ["an extension page that is not offscreen", { id: "test", url: "chrome-extension://test/popup.html" }],
        ["a look-alike offscreen URL", { id: "test", url: "chrome-extension://test/offscreen.html?x" }],
        ["no facts", {}],
    ]) assert.deepEqual(await ask(sender), { forms: null }, what);
    // An offscreen document asking with no session, an empty one, a non-string or null is answered nothing: the fakes
    // are per session, and with none named there is nothing to derive one under.
    for (const session of [undefined, "", null, 0, 7, {}]) {
        const got = plain(await bg.send({ type: "FILES_SECRET_FORMS", ...(session === undefined ? {} : { session }) }, { ...OFFSCREEN }));
        assert.deepEqual(got, { forms: null }, `session ${JSON.stringify(session)}`);
    }
    const fakes = good.forms.map((f) => f.fake).filter(Boolean);
    assert.ok(fakes.length > 0, "positive control: the offscreen document's forms carry fakes");
    for (const leak of [marker, ...fakes]) {
        assert.ok(!JSON.stringify(pyRuns).includes(leak), `a form or a fake was posted to the Pyodide worker: ${leak}`);
        assert.ok(!logged.join("\n").includes(leak), `a form or a fake was logged to the console: ${leak}`);
    }
});
