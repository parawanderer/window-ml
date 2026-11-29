// redteam-deref-name-leak.test.mjs — RED TEAM: an `@file:` read must not hand a caller the file's STORED name
// (FILE_ATTACHMENTS.md, "Names under `/files`", rules 1, 4, 5 and 9; #2192; the sibling of the `ml.table` rows in
// redteam-table-name-leak.test.mjs). A listing shows `[REDACTED:<NAME>]` where the name holds a registered value, and
// rule 4's accepted cost is that a colliding pair is reachable only by stored names a cell is never shown. This file
// measures the reads that put one back in a caller's hands.
//
// Three carriers, each asserted where it is built:
//   1. the `dereference` TOOL's header — `@file:<id> "<stored name>": attached by the person.` (agent-loop.ts, derefFile).
//      PINNED, not open: the accepted spec is that the tool reads the file unmasked and its result crosses `forModel`;
//      the raw result is transient, and what the run stores and exports (sidebar, run log, both exports) is the model's
//      copy, which is masked. The row below asserts both halves, so a change to either is noticed. The stored copy of a
//      held file is already held to it in tests/secret-scrub-crossings.test.mjs ("a held file whose name holds a
//      registered value is scrubbed in the answer the model reads, the step's span, and both exports").
//   2. the CELL's `ml.dereference` — the wire's value carries `meta.file.name` (worker-readonly-ml.ts, derefWhole), and
//      past WIRE_VALUE_CAP the pointer is LABELLED with it (sw-ml-wire.ts, dereferenceOverWire).
//   3. the CONTENT: `/files` masks each occurrence of a registered value as the SESSION's fake (ranged-reader.ts with
//      secret-fake.ts `fakeSecretBytes`, ruling 100), and the same file through `ml.dereference` must answer that same
//      text — otherwise the two reads disagree and a pipe can grep the value. Measured with the value registered AFTER
//      the attach (the attach's turn scrub, sw-attach.ts, ruling 39, masks one it has already seen), so the stored row is
//      raw and the mask is the read's job; the equality compares the two reads of that one stored row. The mount is given
//      the answer the real one asks for (FILES_SECRET_FORMS for the run), since deriving the forms in the test would
//      stand a different key and a different fake.
//
// The PAGE client's path needs no rows here: ML_CALL is never relayed from a page and a hostile sender is refused
// (tests/redteam-ml-wire.test.mjs), so what is measured is the extension-side carriers above.
//
// Carriers 2 and 3 were open rows (`{ todo }`) until #2199 landed: the read names the source the CALLER wrote,
// `@file:<id>`, and never a stored name, and the content is masked as `/files` masks it. The controls beside each row
// prove the fixture attached the file and that the model's own copy is already masked by forModel (sw-scrub.ts), so
// what is measured is the CALLER's view, not the model's.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { IDBFactory, IDBKeyRange } = require("fake-indexeddb");
// Before any import that reads it: the value store and the scrub registry open chrome at import.
globalThis.indexedDB ??= new IDBFactory();
globalThis.IDBKeyRange ??= IDBKeyRange;
globalThis.chrome ??= {
    storage: { sync: { get: async (d) => d }, local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } },
    runtime: { getURL: (p) => `chrome-extension://test/${p}`, sendMessage: async () => {}, onMessage: { addListener() {} } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
};

const T = { timeout: 40000 };
const { TokenStore } = await import("../src/pointers/token-pipe.ts");
const { fileId } = await import("../src/pointers/file-pointer.ts");
const { runAgentLoop } = await import("../src/agent/agent-loop.ts");
const { _setRegistryForTest } = await import("../src/sw/sw-secret-registry.ts");
const { forModel } = await import("../src/sw/sw-scrub.ts");
const { RangedReader } = await import("../src/session/ranged-reader.ts");
const { AgentFiles } = await import("../src/session/agent-files.ts");
const { wireRun, wireCall, OFFSCREEN, plain } = await import("./ml-wire-harness.mjs");
const { WIRE_VALUE_CAP } = await import("../src/sw/sw-ml-wire.ts");

const SECRET = "sekret-one";
const K = "[REDACTED:K_FILE]";
const STORED = `${SECRET}-notes.txt`;
const SHOWN = `${K}-notes.txt`;
const TEXT = `boot ok\n${SECRET} in the body\nretry\n`;
const REGISTRY = [{ name: "K_FILE", value: SECRET }];
// The tsx modules' registry (the tool's forModel); the WORKER has its own, seeded per cell below.
_setRegistryForTest(REGISTRY);

// --- 1: the dereference TOOL's header ---

/** The loop's own dereference tool over a store holding one attached text file. */
async function toolRead({ name = STORED, text = TEXT, pipe } = {}) {
    const tokenStore = new TokenStore();
    const f = tokenStore.files.note({ id: fileId("redteam-deref", 1), name, type: "text/plain", bytes: text.length, lines: text.split("\n").length,
        pages: 0, read: 0, turn: 2, doc: "k-text", data: "k-text", sha256: "bb", chars: text.length, figures: [], scans: [] });
    const readText = async (key) => { if (key !== "k-text") throw new Error("ValueMissing: evicted"); return text; };
    const results = [];
    await runAgentLoop("t", { tools: [{ name: "dereference", description: "", parameters: { type: "object", properties: {} } }], maxSteps: () => 3, toolTokens: true, runHash: "abcdef", tokenStore, readText },
        {
            callModel: async () => ({ content: "", tool_calls: [{ id: "c1", name: "dereference", arguments: { token: `@file:${f.id}`, ...(pipe ? { pipe } : {}) } }] }),
            runTool: async () => ({ result: "" }), autoApprove: () => null,
            buildMessages: () => [{ role: "user", content: "t" }], pushAssistant: () => {}, pushToolResult: (m, c, result) => results.push({ name: c.name, result }),
        });
    return { f, out: results[0]?.result ?? "" };
}

test("the tool's raw header carries the stored name and the model's copy does not — pinned: the raw result is transient, and forModel's copy is what the run stores and exports", T, async () => {
    const { f, out } = await toolRead({ pipe: "grep boot" });
    assert.ok(out.includes(`@file:${f.id}`), "the header still names the pointer the caller used");
    assert.ok(out.includes(STORED), "the raw, pre-forModel result carries the stored name — `derefFile`'s header, as the spec states");
    assert.ok(!out.includes(SHOWN), "the raw result is not itself masked — masking it here would be a change the spec does not ask for");
    const masked = (await forModel(out)).text;
    assert.ok(!masked.includes(SECRET), `the model's copy carries no part of the value: ${JSON.stringify(masked.slice(0, 160))}`);
    assert.ok(masked.includes(SHOWN), "the model reads exactly the name a listing shows");
});

test("control: the tool read the file (header, and the pipe's line), so the row above is not passing on an empty answer", T, async () => {
    const { out } = await toolRead({ pipe: "grep boot" });
    assert.match(out, /": attached by the person\. Text, 4 lines\.\n\nboot ok/, JSON.stringify(out));
});

test("control: the MODEL's copy of that same answer is already masked by forModel — the raw stored name never reaches what the run stores", T, async () => {
    const { out } = await toolRead();
    const masked = (await forModel(out)).text;
    assert.ok(!masked.includes(SECRET), JSON.stringify(masked.slice(0, 160)));
    assert.ok(masked.includes(SHOWN), "the model reads exactly the name a listing shows");
});

test("control: a plain-named file's header names it as itself — the property is the stored name, not every name", T, async () => {
    const { out } = await toolRead({ name: "server.log" });
    assert.match(out, /^@file:\S+ "server\.log": attached by the person\./);
});

// --- 2: the CELL's ml.dereference, over the wire ---

/** A worker-built run holding one attached text file, whose python cell calls ml.dereference on it. The value is
 *  registered in the WORKER's registry INSIDE the cell: the attach already happened, so the turn scrub (sw-attach.ts,
 *  ruling 39) stored the text raw — the case the mount's read-time mask exists for, and the one a read-time repair must
 *  cover. Registering before the attach would prove only that the attach scrubbed. */
async function cellRead({ name = STORED, text = TEXT, pipe } = {}) {
    let answer;
    const { bg, hash } = await wireRun(async (wire, bg) => {
        bg.setLocal({ ml_secret_registry: REGISTRY });
        answer = await wireCall(bg, wire, "dereference", [`@file:${fileId(wire.run, 1)}`, ...(pipe ? [{ pipe }] : [])]);
    }, { files: [{ name, type: "text/plain", text }], calls: [{ name: "python_exec", args: { code: "print(1)" } }], store: true });
    // `/files` is answered by the offscreen document from the WORKER's forms for the run (files-source.ts asks
    // FILES_SECRET_FORMS at every read), so the mount below is given exactly that answer: deriving the forms here
    // instead would give the mount a different key and a different fake.
    const forms = plain(await bg.send({ type: "FILES_SECRET_FORMS", session: hash }, { ...OFFSCREEN })).forms;
    return { answer, hash, forms };
}

test("control: the cell's ml.dereference really reads the file — its value is the body, so the rows below measure a populated answer", T, async () => {
    const { answer } = await cellRead();
    // Raw before the repair, masked after it (registering after the attach is what makes the mask the read's job).
    assert.match(answer.value?.text ?? "", /^boot ok\n.*in the body\nretry\n$/s, JSON.stringify(answer).slice(0, 200));
});

test("RED TEAM (deref name): a cell's ml.dereference of an @file: carries no part of the stored name in its answer", T, async () => {
    const { answer } = await cellRead();
    assert.ok(!JSON.stringify(answer).includes(SECRET), `the stored name is in the answer: ${JSON.stringify(answer.value?.meta)}`);
    assert.equal(answer.value?.meta?.file?.name === undefined || !answer.value.meta.file.name.includes(SECRET), true, "no spelling of it under meta.file.name");
});

test("RED TEAM (deref name): the same through a pipe — a smaller value still carries the stored name", T, async () => {
    const { answer } = await cellRead({ pipe: "grep boot" });
    assert.equal(answer.value?.text, "boot ok", "control: the pipe ran");
    assert.ok(!JSON.stringify(answer).includes(SECRET), JSON.stringify(answer.value?.meta));
});

test("RED TEAM (deref name): past the wire's cap the answer is a pointer LABELLED with the stored name", T, async () => {
    const big = "a".repeat(WIRE_VALUE_CAP + 1000);
    const { answer } = await cellRead({ text: big });
    assert.ok(answer.pointer, `control: the read was past the cap: ${JSON.stringify(answer).slice(0, 160)}`);
    assert.ok(!answer.pointer.label.includes(SECRET), `the pointer's label is the stored name: ${JSON.stringify(answer.pointer.label)}`);
    assert.match(answer.pointer.token, /^@file:/, "the token itself is the id, which is never a name");
});

test("control: a plain-named file's value carries its own name, and the model's copy of a cell answer is masked", T, async () => {
    const { answer } = await cellRead({ name: "server.log" });
    assert.equal(answer.value?.meta?.file?.name, "server.log");
    const masked = (await forModel(JSON.stringify(answer))).text;
    assert.ok(!masked.includes(SECRET), "the model never reads the value, whatever the caller was handed");
});

// --- 3: the CONTENT — /files masks the value as the session's fake, and the deref read must agree ---

/** What `/files` answers for the same attachment: a reader over a real store, its one row the attached file, given the
 *  forms the offscreen document is handed for the run (the same shapes `derefWhole` masks with). */
async function mountRead(text, forms) {
    const agent = new AgentFiles({ idb: new IDBFactory(), dbName: "t" });
    const bytes = new TextEncoder().encode(text);
    const source = { attached: async () => [{ handle: "h1", name: STORED, key: "k1", bytes: bytes.length, sha256: "sha-h1", attachedMs: 5000 }],
        blob: async () => new Blob([bytes]), secretForms: async () => forms };
    const reader = new RangedReader({ source, now: () => 123, onLost: () => {}, agent });
    const ch = reader.openChannel("files");
    ch.setSession("s1");
    const { fd, size } = await ch.open(`attached/h1/${SHOWN}`);
    const dest = new Uint8Array(size);
    const n = size ? await ch.read(fd, 0, size, dest) : 0;
    await ch.close(fd);
    return new TextDecoder().decode(dest.subarray(0, n));
}

test("RED TEAM (deref name): a file's content read through ml.dereference is the same text /files gives — the value masked both ways", T, async () => {
    const { answer, forms } = await cellRead();
    const mounted = await mountRead(TEXT, forms);
    // The read's mask is the session's FAKE, not a run of `*` (ruling 100): /files and the cell see the same stand-in.
    assert.match(mounted, /RDCT[A-Za-z0-9]{4,}/, `control: /files stood a fake in the value's place: ${JSON.stringify(mounted)}`);
    assert.ok(!mounted.includes(SECRET));
    assert.ok(!mounted.includes("*"), `control: the value reads as its fake, not as filler: ${JSON.stringify(mounted)}`);
    assert.equal(answer.value?.text, mounted, "the cell's dereference of the file is what /files answers for it");
});

test("RED TEAM (deref name): a pipe on the value finds nothing — what /files cannot answer, ml.dereference must not either", T, async () => {
    const { answer } = await cellRead({ pipe: `grep ${SECRET}` });
    assert.equal(answer.value?.text, "", `the pipe found the value: ${JSON.stringify(answer.value?.text)}`);
    assert.ok(!JSON.stringify(answer).includes(SECRET));
});

test("control: a file whose content holds no registered value reads the same both ways, so the row above pins the VALUE, not the read", T, async () => {
    const plain = "boot ok\nplain line\nretry\n";
    const { answer, forms } = await cellRead({ text: plain });
    const mounted = await mountRead(plain, forms);
    assert.equal(mounted, plain);
    assert.equal(answer.value?.text, plain);
});
