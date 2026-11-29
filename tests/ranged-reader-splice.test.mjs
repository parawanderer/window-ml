// ranged-reader-splice.test.mjs — the commit-time splice of src/session/ranged-reader.ts: a fake or marker written to the file that holds the value is stored as the value, pinned by version (EAGAIN once re-spliced, twice refused), and a rename onto such a file restores likewise (D6).
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { RangedReader } from "../src/session/ranged-reader.ts";
import { AgentFiles } from "../src/session/agent-files.ts";
import { deriveFakes, sessionFakeKey } from "../src/secret-fake.ts";

const { IDBFactory } = createRequire(import.meta.url)("fake-indexeddb");
const T = { timeout: 5000 };
const enc = (s) => new TextEncoder().encode(s);
const dec = (u) => new TextDecoder().decode(u);

const VALUE = "sk-live-abcdefghij0123456789";
const MASTER = new Uint8Array(32).map((_, i) => i * 7 + 3);
const FORM = { name: "TOK", index: 0, find: VALUE, marker: "[REDACTED:TOK]" };
const [DERIVED] = await deriveFakes(await sessionFakeKey(MASTER, "s1"), [FORM]);
const FAKE = DERIVED.fake;
const FORMS = [DERIVED];

/** A reader over a real store, with `wrap` applied to the store the reader sees; `records` collects onSplice. */
function setup(wrap = (a) => a, forms = FORMS) {
    const agent = new AgentFiles({ idb: new IDBFactory(), dbName: "t" });
    const records = [];
    const source = { attached: async () => [], blob: async () => { throw new Error("none"); }, secretForms: async () => forms };
    const reader = new RangedReader({ source, now: () => 1, agent: wrap(agent), onSplice: (r) => records.push(r) });
    const ch = reader.openChannel("files");
    ch.setSession("s1");
    return { agent, records, ch };
}

async function slurp(ch, path) {
    const { fd, size } = await ch.open(path);
    const dest = new Uint8Array(size + 8);
    const n = size ? await ch.read(fd, 0, size, dest) : 0;
    await ch.close(fd);
    return dec(dest.subarray(0, n));
}
/** The bytes the store holds at a path, read around the reader, which masks what it serves. */
async function stored(agent, path) {
    const n = await agent.node("s1", path.replace(/^agent\//, ""));
    return n?.kind === "file" ? dec(new Uint8Array(await (await agent.blob(n.blob)).arrayBuffer())) : null;
}
async function put(ch, path, text) {
    const t = await ch.begin();
    const { wfd } = await ch.openWrite(path, "w", t);
    await ch.write(wfd, 0, enc(text));
    await ch.closeWrite(wfd);
    await ch.commitTx(t);
}
async function refused(p, code) {
    let err;
    try { await p; } catch (e) { err = e; }
    assert.ok(err, `expected ${code}, the call resolved`);
    assert.equal(err.code, code, `got ${err.code}: ${err.message}`);
}
/** Delegates every store call, running `before` ahead of each commit (its call number from 1). */
const wrapStore = (before, counts = { node: 0, blob: 0, commit: 0 }) => (a) => ({
    node: (...x) => { counts.node++; return a.node(...x); },
    children: (...x) => a.children(...x),
    blob: (...x) => { counts.blob++; return a.blob(...x); },
    usage: (...x) => a.usage(...x),
    commit: async (...x) => { counts.commit++; await before?.(a, counts.commit); return a.commit(...x); },
});
const P = "agent/cfg.txt";

// --- a fake written over the file that holds the value ---

test("round trip: the fake becomes the value, the rest is as written, and the record holds neither", T, async () => {
    const { ch, records, agent } = setup();
    await put(ch, P, `key=${VALUE}\nother=1\n`);
    await put(ch, P, `key=${FAKE}\nother=2\n`);
    assert.equal(await stored(agent, P), `key=${VALUE}\nother=2\n`);
    assert.equal(records.length, 1);
    assert.deepEqual(records[0], { session: "s1", path: P, restored: { TOK: 1 }, literal: 0 });
    const json = JSON.stringify(records[0]);
    assert.ok(!json.includes(VALUE) && !json.includes(FAKE));
});

test("a marker restores the value, and the length changes", T, async () => {
    const { ch, records, agent } = setup();
    await put(ch, P, `key=${VALUE}\n`);
    await put(ch, P, "key=[REDACTED:TOK]\nmore\n");
    assert.equal(await stored(agent, P), `key=${VALUE}\nmore\n`);
    assert.deepEqual(records.map((r) => r.restored), [{ TOK: 1 }]);
});

// --- a fake with nothing to restore stays literal ---

test("a fake written to a new path is stored as written and counted literal", T, async () => {
    const { ch, records, agent } = setup();
    await put(ch, "agent/new.txt", `key=${FAKE}\n`);
    assert.equal(await stored(agent, "agent/new.txt"), `key=${FAKE}\n`);
    assert.deepEqual(records, [{ session: "s1", path: "agent/new.txt", restored: {}, literal: 1 }]);
});

test("a fake written to a P that does not hold the value is stored as written", T, async () => {
    const { ch, records, agent } = setup();
    await put(ch, P, "nothing here\n");
    await put(ch, P, `key=${FAKE}\n`);
    assert.equal(await stored(agent, P), `key=${FAKE}\n`);
    assert.deepEqual(records.at(-1), { session: "s1", path: P, restored: {}, literal: 1 });
});

// --- no slots: the stored file is not read ---

test("a write without a fake or marker stores as written, reports nothing, and reads neither node nor blob during commit", T, async () => {
    const counts = { node: 0, blob: 0, commit: 0 };
    const { ch, records, agent } = setup(wrapStore(undefined, counts));
    await put(ch, P, `key=${VALUE}\n`);
    const t = await ch.begin();
    const { wfd } = await ch.openWrite(P, "w", t);
    await ch.write(wfd, 0, enc("plain\n"));
    await ch.closeWrite(wfd);
    const before = { node: counts.node, blob: counts.blob };
    await ch.commitTx(t);
    assert.deepEqual({ node: counts.node, blob: counts.blob }, before);
    assert.equal(await stored(agent, P), "plain\n");
    assert.deepEqual(records, []);
});

// --- P changed under the splice ---

test("P changed once between the read and the commit: re-spliced, and the second attempt lands", T, async () => {
    const counts = { node: 0, blob: 0, commit: 0 };
    let versions = [];
    let armed = false;
    let base = 0;
    const { ch, records, agent } = setup(wrapStore(async (a, n) => {
        if (!armed || counts.commit - base !== 1) return;
        versions.push((await a.node("s1", "cfg.txt")).version);
        await a.commit("s1", [{ op: "put", path: "cfg.txt", data: new Blob([`key=${VALUE}\nother=9\n`]) }]);
        versions.push((await a.node("s1", "cfg.txt")).version);
    }, counts));
    await put(ch, P, `key=${VALUE}\nother=1\n`);
    armed = true;
    base = counts.commit;
    await put(ch, P, `key=${FAKE}\nother=2\n`);
    assert.equal(counts.commit - base, 2, "the splice commit ran twice");
    assert.notEqual(versions[0], versions[1]);
    assert.equal(await stored(agent, P), `key=${VALUE}\nother=2\n`);
    assert.deepEqual(records.at(-1), { session: "s1", path: P, restored: { TOK: 1 }, literal: 0 });
});

test("P changed twice: the commit is EAGAIN, P holds the other writer's content, and the record says refused", T, async () => {
    let n = 0;
    const { ch, records, agent } = setup(wrapStore(async (a) => {
        await a.commit("s1", [{ op: "put", path: "cfg.txt", data: new Blob([`key=${VALUE}\nwinner=${++n}\n`]) }]);
    }));
    await put(ch, P, `key=${VALUE}\nother=1\n`);
    n = 0;
    const seen = records.length;
    const t = await ch.begin();
    const { wfd } = await ch.openWrite(P, "w", t);
    await ch.write(wfd, 0, enc(`key=${FAKE}\nother=2\n`));
    await ch.closeWrite(wfd);
    await refused(ch.commitTx(t), "EAGAIN");
    assert.equal(await stored(agent, P), `key=${VALUE}\nwinner=${n}\n`);
    assert.ok(n >= 2);
    assert.equal(records.length, seen + 1);
    assert.equal(records.at(-1).refused, "changed");
    assert.ok(!JSON.stringify(records.at(-1)).includes(VALUE));
});

// --- rename onto P (D6) ---

test("a rename of a file holding the fake onto a file holding the value restores it and removes the source", T, async () => {
    const { ch, records, agent } = setup();
    await put(ch, P, `key=${VALUE}\n`);
    await put(ch, "agent/tmp", `key=${FAKE}\nnew=1\n`);
    records.length = 0;
    const t = await ch.begin();
    await ch.rename("agent/tmp", P, t);
    await ch.commitTx(t);
    assert.equal(await stored(agent, P), `key=${VALUE}\nnew=1\n`);
    assert.equal(await stored(agent, "agent/tmp"), null);
    assert.deepEqual(records, [{ session: "s1", path: P, restored: { TOK: 1 }, literal: 0 }]);
});

test("a rename onto a path that is not a file holding the value stays a plain rename", T, async () => {
    const { ch, records, agent } = setup();
    // a target that does not exist
    await put(ch, "agent/tmp", `key=${FAKE}\n`);
    let t = await ch.begin();
    await ch.rename("agent/tmp", "agent/fresh", t);
    await ch.commitTx(t);
    assert.equal(await stored(agent, "agent/fresh"), `key=${FAKE}\n`);
    assert.equal(await stored(agent, "agent/tmp"), null);
    // a target that is a file without the value
    await put(ch, "agent/tmp2", `key=${FAKE}\n`);
    await put(ch, "agent/plain", "no value\n");
    records.length = 0;
    t = await ch.begin();
    await ch.rename("agent/tmp2", "agent/plain", t);
    await ch.commitTx(t);
    assert.equal(await stored(agent, "agent/plain"), `key=${FAKE}\n`);
    assert.deepEqual(records, []);
});
