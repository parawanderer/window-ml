// text-file-at-rest.test.mjs — a text file the person attaches is stored as a PDF is (ruling 132): `data` is the text
// as attached, which `/files`, code's `ml.dereference` (masked) and `ml.sh.put` read, and the pointer's `bytes` and
// `sha256` describe; `doc` is the text after the turn's scrub, which the model reads; one row when the scrub changes
// nothing (docs/spec/FILE_ATTACHMENTS.md, "A text file at rest"). The put row is in tests/ml-sh-redteam.test.mjs, beside
// the put harness.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";

// The worker's chrome, as much as the store, the registry, the turn scrub and the session's fakes read.
const NAME = "DB_PASS";
const VALUE = "hunter2-correct-horse";
const MARK = `[REDACTED:${NAME}]`;
const local = { ml_secret_registry: [{ name: NAME, value: VALUE }] };
const changed = [];
/** Register `entries` as the person would: stored, and the change delivered to the worker's listeners. */
const register = (entries) => {
    const old = local.ml_secret_registry;
    local.ml_secret_registry = entries;
    for (const f of changed) f({ ml_secret_registry: { oldValue: old, newValue: entries } }, "local");
};
globalThis.indexedDB = new IDBFactory();
globalThis.IDBKeyRange = IDBKeyRange;
globalThis.chrome = {
    runtime: { id: "ext-id", getURL: (p) => p, onMessage: { addListener() {} } },
    storage: {
        sync: { get: async (d) => ({ ...(d ?? {}) }), set: async () => {} },
        local: {
            get: async (k) => {
                if (typeof k === "string") return k in local ? { [k]: local[k] } : {};
                if (Array.isArray(k)) return Object.fromEntries(k.filter((x) => x in local).map((x) => [x, local[x]]));
                return Object.fromEntries(Object.entries(k ?? {}).map(([x, d]) => [x, x in local ? local[x] : d]));
            },
            set: async (o) => { Object.assign(local, o); }, remove: async () => {},
        },
        session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        onChanged: { addListener: (f) => changed.push(f) },
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
};

const { attachFiles, attachPaste } = await import("../src/sw/sw-attach.ts");
const { FileShelf, fileId } = await import("../src/pointers/file-pointer.ts");
const { FilesRefused, lineCount } = await import("../src/attached-files.ts");
const { ValueTooLarge } = await import("../src/pointers/value-store.ts");
const { storeHeld, readStoredText } = await import("../src/sw/sw-values.ts");
const { forTurn } = await import("../src/sw/sw-scrub.ts");
const { derefWhole } = await import("../src/sw/worker-readonly-ml.ts");
const { pipeStages, TokenStore } = await import("../src/pointers/token-pipe.ts");
const { runAgentLoop } = await import("../src/agent/agent-loop.ts");

const TEXT = `host = db1\npassword = ${VALUE}\nport = 5432\n`;
const SCRUBBED = TEXT.replace(VALUE, MARK);
const sha = (s) => createHash("sha256").update(Buffer.from(s)).digest("hex");
/** The session's fake for `VALUE`: `RDCT` and letters and digits, its length (rulings 100 and 101). */
const FAKE = `RDCT[A-Za-z0-9]{${VALUE.length - 4}}`;
/** A scrub that takes `VALUE` out as the turn's does. */
const scrubOf = (value = VALUE, mark = MARK) => {
    const text = (s) => s.split(value).join(mark);
    return { text, again: text, deep: (x) => JSON.parse(text(JSON.stringify(x))) };
};
const file = (text = TEXT, name = "app.env") => ({ name, type: "text/plain", text });

/** A store recording each row it is given, a fresh shelf. `refuseAt` refuses the nth put (1-based) as too large. */
function world({ refuseAt } = {}) {
    const rows = new Map();
    let n = 0;
    const shelf = new FileShelf();
    const store = async (blob) => {
        if (++n === refuseAt) throw new ValueTooLarge(9, 1);
        const key = `k${n}`;
        rows.set(key, await blob.text());
        return { key, blob: "h" };
    };
    return { rows, shelf, deps: { read: async () => null, store, shelf } };
}

// --- the two rows ---

test("a text file the scrub changes is two rows: data as attached, doc scrubbed; bytes and sha256 describe data, chars and lines doc", async () => {
    const w = world();
    const { files, added } = await attachFiles("run1", [file()], 1, { ...w.deps, scrub: scrubOf() });
    const [p] = added;
    assert.equal(w.rows.size, 2);
    assert.equal(w.rows.get(p.data), TEXT, "data is the text as attached");
    assert.equal(w.rows.get(p.doc), SCRUBBED, "doc is the scrubbed text");
    assert.deepEqual([p.bytes, p.sha256, p.chars, p.lines], [Buffer.byteLength(TEXT), sha(TEXT), SCRUBBED.length, lineCount(SCRUBBED)]);
    assert.equal(files[0].text, SCRUBBED, "the model's turn frames the scrubbed text");
    assert.ok(!JSON.stringify(files).includes(VALUE));
});

test("a text file the scrub leaves alone is one row, doc === data, as before", async () => {
    for (const scrub of [undefined, scrubOf()]) {
        const w = world();
        const { added: [p] } = await attachFiles("run1", [file("plain\ntext\n")], 1, { ...w.deps, ...(scrub ? { scrub } : {}) });
        assert.equal(p.doc, p.data, scrub ? "with a scrub that matched nothing" : "with no scrub");
        assert.equal(w.rows.size, 1);
    }
});

test("two files that differ only in a registered value are two pointers; the same file again is the earlier one, its doc not scrubbed again", async () => {
    const w = world();
    const other = TEXT.replace(VALUE, "x".repeat(VALUE.length));
    const a = await attachFiles("run1", [file(TEXT, "a.env"), file(other, "b.env")], 1, { ...w.deps, scrub: scrubOf() });
    assert.equal(a.added.length, 2, "both scrub to the same doc, but their data differ");
    assert.notEqual(a.added[0].sha256, a.added[1].sha256);
    // The person registers a second value after the first attach, and attaches the same file again.
    const w2 = world();
    const first = await attachFiles("run2", [file()], 1, w2.deps);
    const again = await attachFiles("run2", [file()], 2, { ...w2.deps, scrub: scrubOf() });
    assert.deepEqual(again.added, [], "no new pointer");
    assert.equal(w2.rows.size, 1, "nothing stored again");
    assert.equal(again.files[0].pointer, `@file:${first.added[0].id}`, "the earlier pointer");
    assert.equal(w2.rows.get(first.added[0].doc), TEXT, "its doc, stored before the value was registered, is as it was");
    assert.equal(again.files[0].text, SCRUBBED, "the new message frames the text with this attach's scrub");
});

test("a store that cannot keep doc refuses the file whole: nothing on the shelf, the store's reason in the sentence", async () => {
    const w = world({ refuseAt: 2 });
    await assert.rejects(attachFiles("run1", [file()], 1, { ...w.deps, scrub: scrubOf() }), (e) => e instanceof FilesRefused && /app\.env cannot be kept for this run: a 9-byte value does not fit the value store's 1-byte budget/.test(e.message));
    assert.equal(w.shelf.size, 0);
});

test("a long paste is the person's message, scrubbed as the turn: one row of what it is given", async () => {
    const w = world();
    const typed = `${"a line\n".repeat(700)}${MARK}\n`;
    const r = await attachPaste("run1", typed, 1, w.deps);
    const [p] = r.added;
    assert.equal(p.doc, p.data);
    assert.equal(w.rows.get(p.data), typed);
});

test("UPGRADE: a text file stored before this (one row, scrubbed, its sha256 of the scrubbed text) stays; its original attached again is a second pointer", async () => {
    const w = world();
    w.rows.set("k-old", SCRUBBED);
    const old = w.shelf.note({ id: fileId("run1", 1), name: "app.env", type: "text/plain", bytes: Buffer.byteLength(SCRUBBED), lines: lineCount(SCRUBBED),
        pages: 0, read: 0, turn: 1, doc: "k-old", data: "k-old", sha256: sha(SCRUBBED), chars: SCRUBBED.length, figures: [], scans: [] });
    const { added: [p] } = await attachFiles("run1", [file()], 2, { ...w.deps, scrub: scrubOf() });
    assert.notEqual(p.id, old.id, "the old sha256 is of the scrubbed text, so the original is another file");
    assert.equal(w.rows.get("k-old"), SCRUBBED, "the old row is untouched");
});

// --- what each reader takes, over the real store and the real turn scrub ---

const TOOLS = [{ name: "dereference", description: "", parameters: { type: "object", properties: {} } }];
const call = (args) => ({ content: "", tool_calls: [{ id: "c1", name: "dereference", arguments: args }] });

/**
 * A run that attached `text` with `VALUE` registered, through the real turn scrub into the real value store, and its
 * loop: the model's dereference tool's result for `pipe`, and the run's resolver, which code's reads go through.
 */
async function attached(runId, text = TEXT, { pipe = "", shelf } = {}) {
    const tokenStore = new TokenStore();
    const files = shelf ?? tokenStore.files;
    let added = [];
    if (!shelf) ({ added } = await attachFiles(runId, [file(text)], 1, { read: async () => null, store: storeHeld, shelf: files, scrub: await forTurn() }));
    const p = added[0] ?? files.all()[0];
    const results = [];
    let deref, i = 0;
    const turns = [call({ token: `@file:${p.id}`, ...(pipe ? { pipe } : {}) })];
    await runAgentLoop("t", { tools: TOOLS, maxSteps: () => 4, toolTokens: true, runHash: runId, tokenStore: shelf ? Object.assign(tokenStore, { files: shelf }) : tokenStore, readText: (k) => readStoredText(k, runId), tokenSink: (fn) => { deref = fn; } }, {
        callModel: async () => turns[i++] || { content: "done", tool_calls: [] },
        runTool: async () => ({ result: "" }),
        autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        pushToolResult: (m, c, result) => { results.push(result); m.push({ role: "tool", content: result }); },
    });
    return { p, model: results[0], deref };
}

test("the model's dereference tool reads doc: the marker, never the value", async () => {
    const { p, model } = await attached("rest-model");
    assert.equal(await readStoredText(p.data, "rest-model"), TEXT, "data holds the text as attached");
    assert.ok(model.includes(`password = ${MARK}`), model);
    assert.ok(!model.includes(VALUE));
    for (const k of [p.data, p.doc]) assert.ok(!model.includes(k), "a held row's key never reaches the model");
});

test("code's ml.dereference reads data, masked: the session's fake at the value's length, no marker, no store key, lines counted over what it reads", async () => {
    const { p, deref } = await attached("rest-code");
    const r = await derefWhole("rest-code", deref, `@file:${p.id}`, []);
    assert.match(r.value, new RegExp(`^host = db1\\npassword = ${FAKE}\\nport = 5432\\n$`), r.value);
    assert.ok(!r.value.includes(MARK) && !r.value.includes(VALUE));
    assert.equal(r.meta.file.lines, lineCount(r.value));
    for (const k of [p.data, p.doc]) assert.ok(!JSON.stringify(r).includes(k), "a held row's key stays in the worker");
    assert.equal((await derefWhole("rest-code", deref, `@file:${p.id}`, pipeStages(`grep ${VALUE}`))).value, "", "the mask runs before the pipe");
});

test("a registered value holding a line break: the model is told doc's line count, code is told the count of the text it reads", async () => {
    const value = "line-one-secret\nline-two-secret";
    register([{ name: "MULTI", value }]);
    try {
        const text = `a\n${value}\nb\n`;
        const { p, model, deref } = await attached("rest-lines", text);
        assert.equal(p.lines, lineCount(text.replace(value, "[REDACTED:MULTI]")), "the pointer's lines are doc's");
        assert.match(model, new RegExp(`Text, ${p.lines} lines\\.`));
        const r = await derefWhole("rest-lines", deref, `@file:${p.id}`, []);
        assert.ok(!r.value.includes("line-one-secret"), r.value);
        assert.equal(r.meta.file.lines, lineCount(r.value));
    } finally { register([{ name: NAME, value: VALUE }]); }
});

test("UPGRADE: code reads a text file stored before this as stored: the markers, as the person sees them in /files", async () => {
    const runId = "rest-upgrade";
    const row = await storeHeld(new Blob([SCRUBBED]), "text", "app.env", runId);
    const shelf = new FileShelf();
    shelf.note({ id: fileId(runId, 1), name: "app.env", type: "text/plain", bytes: Buffer.byteLength(SCRUBBED), lines: lineCount(SCRUBBED),
        pages: 0, read: 0, turn: 1, doc: row.key, data: row.key, sha256: sha(SCRUBBED), chars: SCRUBBED.length, figures: [], scans: [] });
    const { p, model, deref } = await attached(runId, undefined, { shelf });
    assert.ok(model.includes(`password = ${MARK}`), model);
    assert.equal((await derefWhole(runId, deref, `@file:${p.id}`, [])).value, SCRUBBED);
});
