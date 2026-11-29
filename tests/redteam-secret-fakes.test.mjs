// redteam-secret-fakes.test.mjs — RED TEAM: the per-session fake that stands in for a secret in `/files` bytes and the
// splice that puts the value back (src/secret-fake.ts, rulings 100 and 101, SECRET_HANDLES.md). The unit rows in
// tests/secret-fake.test.mjs pin the round trip and the shape; these pin what an ATTACKER holding the fake must not get:
//
//   A. what a fake is made of: nothing of the value but its length, so two values of one length under one name and
//      index are the same string, and the name (not the value) is what separates one fake from another.
//   B. only INTO P, only FROM P, only for its own name: a fake restores a value from the file it is written to and
//      from no other file, takes no bytes from another value even at one length, and another session's fake restores
//      nothing at all — including through the rename path, where the bytes still come from the target.
//   C. a shaped string is not a slot: truncated, case-changed, re-encoded and merely plausible `RDCT…` strings are
//      stored as text, and a marker restores only the names the forms carry one for.
//
// Each row carries its own positive control (the same write with the real fake DOES restore), so none passes on a
// fixture whose forms were empty.
//
// The spec's three red-team properties are covered here and beside it: the wire assertion (no registered value crosses
// to a consumer other than the offscreen document, which IS the holder) and the no-session answer are in
// tests/redteam-files-scrub.test.mjs; "only into P" is B here plus tests/ranged-reader-splice.test.mjs; a page-started
// caller reaches none of it by the sender gate (no page or content-script sender is answered forms at all).
//
// Not rows here, because the spec states them as NOT caught: unlink-then-rename, a copy carried through a third path,
// renaming a directory that holds the source, a symlink, and a second handle (SECRET_HANDLES.md, rulings 100 and 101,
// "Not caught, stated"). A symlinked P is resolved by the host's holder, which is not built yet.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
    sessionFakeKey, deriveFakes, findSlots, resolveSlots, applySplice, namedForms,
} from "../src/secret-fake.ts";
import { secretFieldsOf } from "../src/secret-scrub.ts";

const enc = (s) => new TextEncoder().encode(s);
const dec = (b) => new TextDecoder().decode(b);
const master = Uint8Array.from({ length: 32 }, (_, i) => i);
const keyFor = (session = "s1") => sessionFakeKey(master, session);
const nf = (name, find, extra = {}) => ({ name, index: 0, find, ...extra });
const derive = async (forms, session = "s1") => deriveFakes(await keyFor(session), forms);
/** The whole write path: what P becomes when `written` is written over it (the shape ranged-reader.ts commits). */
const write = (written, P, forms) => {
    const w = enc(written);
    const p = P === null ? null : enc(P);
    const r = resolveSlots(findSlots(w, forms), p, forms);
    return { text: dec(p ? applySplice(w, p, r.parts) : w), ...r };
};

// --- A: what a fake is made of ---

test("RED TEAM (fake): two equal-length values under ONE name and index are one fake — nothing of the value enters it", async () => {
    const [a] = await derive([nf("TOK", "value-aaaa-1")]);
    const [b] = await derive([nf("TOK", "value-bbbb-2")]);
    assert.ok(a.fake && b.fake);
    assert.equal(a.fake, b.fake, "the fake is a function of (name, index, length), not of the value");
    assert.equal(enc(a.fake).length, enc("value-aaaa-1").length);
    // Control: the length IS in it, so a different-length value of the same name is a different fake.
    const [c] = await derive([nf("TOK", "value-aaaa-11")]);
    assert.notEqual(c.fake, a.fake, "a different length is a different fake");
});

test("RED TEAM (fake): another NAME or another INDEX under one value is another fake — the fake identifies the slot, not the value", async () => {
    const [x] = await derive([nf("X", "same-value-1")]);
    const [y] = await derive([nf("Y", "same-value-1")]);
    const [i1] = await derive([nf("X", "same-value-1", { index: 1 })]);
    assert.ok(x.fake && y.fake && i1.fake);
    assert.notEqual(x.fake, y.fake);
    assert.notEqual(x.fake, i1.fake);
});

// --- B: only into P, only from P, only for its own name ---

test("RED TEAM (fake): one name's fake written over a file holding ANOTHER name's equal-length value restores nothing", async () => {
    const forms = await derive([nf("A", "secret-aaaa"), nf("B", "secret-bbbb")]);
    const P = "b=secret-bbbb\n";
    // Control: B's fake does restore, so the fixture holds a value the splice knows.
    assert.equal(write(`b=${forms[1].fake}\n`, P, forms).text, P);
    const cross = write(`b=${forms[0].fake}\n`, P, forms);
    assert.equal(cross.text, `b=${forms[0].fake}\n`, "A's fake took bytes from B's value");
    assert.equal(cross.literal, 1);
    assert.deepEqual([...cross.restored], []);
});

test("RED TEAM (fake): another SESSION's fake restores nothing in P — the session key is what a fake is bound to", async () => {
    const [mine] = await derive([nf("TOK", "secret-value")], "s1");
    const [theirs] = await derive([nf("TOK", "secret-value")], "s2");
    assert.notEqual(mine.fake, theirs.fake, "positive control: the two sessions' fakes differ");
    assert.equal(write(`k=${mine.fake}`, "k=secret-value", [mine]).text, "k=secret-value", "the session's own fake restores");
    const cross = write(`k=${theirs.fake}`, "k=secret-value", [mine]);
    assert.equal(cross.text, `k=${theirs.fake}`, "the other session's fake restored the value");
    assert.equal(cross.literal, 0, "the other session's fake is not even a slot under this reader's forms");
});

test("RED TEAM (fake): the rename path takes its bytes from the TARGET only — a source carrying another value's fake stays literal", async () => {
    const forms = await derive([nf("A", "secret-aaaa"), nf("B", "secret-bbbb")]);
    const target = "b=secret-bbbb\n";
    // A rename onto P is the source spliced against P (ranged-reader.ts, D6): the same computation, with P as the file.
    const r = write(`b=${forms[0].fake}\n`, target, forms);
    assert.equal(r.text, `b=${forms[0].fake}\n`);
    assert.ok(!r.text.includes("secret-bbbb"), "no byte of the target's value was spliced into the source's fake");
    assert.equal(r.literal, 1);
    // And the control: the source holding the TARGET's fake does restore from the target.
    assert.equal(write(`b=${forms[1].fake}\n`, target, forms).text, target);
});

// --- C: a shaped string is not a slot ---

test("RED TEAM (fake): truncated, case-changed, re-encoded and merely plausible RDCT strings are stored as text", async () => {
    const [f] = await derive([nf("TOK", "secret-value")]);
    const P = "k=secret-value";
    const last = f.fake.at(-1);
    const near = [
        f.fake.slice(0, -1),                              // truncated
        f.fake.toLowerCase(),                             // case-changed
        f.fake.toUpperCase(),                             // case-changed the other way
        f.fake.replace(/^RDCT/, "RDCT-"),                 // re-encoded (a hyphen the alphabet never makes)
        f.fake.slice(0, -1) + (last === "A" ? "B" : "A"), // one wrong character, same shape and length
    ];
    for (const s of near) {
        assert.notEqual(s, f.fake);
        const r = write(`k=${s}`, P, [f]);
        assert.equal(r.text, `k=${s}`, `a shaped string restored the value: ${s}`);
        assert.equal(r.literal, 0, `a shaped string is not a slot at all: ${s}`);
    }
    assert.equal(write(`k=${f.fake}`, P, [f]).text, P, "positive control: the exact fake restores");
});

test("RED TEAM (fake): a marker restores only a name the forms carry one for — the API key and the registry, never a server field", async () => {
    const cfg = { chatUrl: "https://llm.example.com:8443/v1", apiKey: "sk-abcdefghijklmnop" };
    const forms = await derive(namedForms([secretFieldsOf(cfg)], [{ name: "TOK", value: "registry-value-1" }]));
    // Positive controls: the API key's own marker and a registry name's marker restore their values.
    assert.equal(write("k=[REDACTED:window-ml-api-key]", "k=sk-abcdefghijklmnop", forms).text, "k=sk-abcdefghijklmnop");
    assert.equal(write("t=[REDACTED:TOK]", "t=registry-value-1", forms).text, "t=registry-value-1");
    // A server field has no `[REDACTED:…]` marker (its put is `[server]`), so a forged one restores nothing, even
    // though the file it is written to holds that field's URL.
    const forged = write("u=[REDACTED:window-ml-server]", "u=https://llm.example.com:8443/v1", forms);
    assert.equal(forged.text, "u=[REDACTED:window-ml-server]");
    assert.equal(forged.literal, 0, "the forged marker is not a slot at all");
});
