// code-reads-fakes.test.mjs — what the worker serves to code is faked (ruling 133, SECRET_HANDLES.md, "What the worker
// serves to code is faked"): the joined fake and its fallbacks, the wire's catch-all, the members a survey and a cell
// read, a pointer read before its pipe, a stored table's columns, and a stored table's bytes in each carrier. The
// red-team rows, one per input and code kind, are e4's (tests/e2e/redteam-code-reads-fakes.spec.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { tableFromArrays, tableToIPC, tableFromIPC, vectorFromArray, Utf8, Binary, Int64, Int32, Dictionary } from "apache-arrow";
import { parquetWriteBuffer } from "hyparquet-writer";

// The worker's chrome, as much as the registry, the session's fakes and the value store read.
const NAME = "DB_PASS";
const VALUE = "hunter2-correct-horse";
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

const { fakeStrings, fakeValue, fakeSecretText, FakedKeysClash, deriveFakes, sessionFakeKey } = await import("../src/secret-fake.ts");
const { sessionFakeForms } = await import("../src/sw/sw-fake-key.ts");
const { derefWhole, workerReadonlyMl, fakeToken, FORMS_UNREADABLE } = await import("../src/sw/worker-readonly-ml.ts");
const { serveWireCall, fakeKeyOf, wirePointer } = await import("../src/sw/ml-wire-serve.ts");
const { wireFake } = await import("../src/sw/sw-ml-wire.ts");
const { storeHeld, readStoredColumns } = await import("../src/sw/sw-values.ts");
const { fakeStoredTable, TableNotFaked } = await import("../src/python/table-fake.ts");
const { pipeStages, TokenStore } = await import("../src/pointers/token-pipe.ts");
const { runAgentLoop } = await import("../src/agent/agent-loop.ts");

/** The session's fake for `VALUE`: `RDCT` and letters and digits, its length (ruling 101). */
const FAKE = new RegExp(`RDCT[A-Za-z0-9]{${VALUE.length - 4}}`);
/** Fixed forms for the pure rows: the value, and a short one that reads as `*`. */
const master = Uint8Array.from({ length: 32 }, (_, i) => i);
const FORMS = await deriveFakes(await sessionFakeKey(master, "s1"), [{ name: NAME, index: 0, find: VALUE }, { name: "PIN", index: 0, find: "ab12" }, { name: "PIN2", index: 0, find: "cd34" }]);
const fakeOf = FORMS[0].fake;

// --- joining, and its fallbacks ---

test("many strings are faked in one joined call, each as it would be alone", () => {
    const strings = [`x ${VALUE} y`, "plain", "", VALUE, `${VALUE}${VALUE}`, "ab12 and cd34"];
    assert.deepEqual(fakeStrings(strings, FORMS), strings.map((s) => fakeSecretText(s, FORMS)));
    assert.equal(fakeStrings(strings, FORMS)[3], fakeOf);
});

test("a form holding U+0000, and a string holding U+0000, fall back to one call a string: every string still faked, the count unchanged", () => {
    const nul = [...FORMS, { name: "NUL", index: 0, find: "with\u0000nul", fake: undefined }];
    const strings = ["a with\u0000nul b", VALUE, "c"];
    const out = fakeStrings(strings, nul);
    assert.equal(out.length, 3);
    assert.equal(out[0], "a ******** b");
    assert.equal(out[1], fakeOf);
    const held = ["has\u0000inside", VALUE];
    assert.deepEqual(fakeStrings(held, FORMS), [held[0], fakeOf], "a string holding the joint splits wrong, so each is faked alone");
});

// --- a value as code is served it ---

test("fakeValue fakes strings and keys at any depth and bytes value by value; numbers, booleans and null pass", () => {
    const v = { [VALUE]: [VALUE, 1, true, null, { k: `p ${VALUE}` }], bytes: new TextEncoder().encode(VALUE) };
    const out = fakeValue(v, FORMS);
    assert.deepEqual(Object.keys(out), [fakeOf, "bytes"]);
    assert.deepEqual(out[fakeOf], [fakeOf, 1, true, null, { k: `p ${fakeOf}` }]);
    assert.equal(new TextDecoder().decode(out.bytes), fakeOf);
    assert.equal(new TextDecoder().decode(v.bytes), VALUE, "the input is not changed");
});

test("in wire form a { $bytes } tag is faked as bytes, and the object a { $ } wrap holds is data, its keys faked", () => {
    const b64 = btoa(VALUE);
    const out = fakeValue({ a: { $bytes: b64 }, w: { $: { $bytes: VALUE } } }, FORMS, true);
    assert.equal(atob(out.a.$bytes), fakeOf);
    assert.deepEqual(out.w, { $: { $bytes: fakeOf } }, "the wrapped dict's key is data and not a form; its value is faked as text");
});

test("two keys that fake to the same text are refused with the path; two such column names in a list are both kept", () => {
    assert.throws(() => fakeValue({ t: { ab12: 1, cd34: 2 } }, FORMS), (e) => e instanceof FakedKeysClash && /at \.t that read the same/.test(e.message));
    assert.deepEqual(fakeValue({ columns: ["ab12", "cd34"] }, FORMS), { columns: ["****", "****"] });
});

test("an answer holding nothing registered is byte for byte what it was", () => {
    const v = { columns: ["a", "b"], rows: [["x", 1], [null, 2.5]], nested: { $: { $bytes: "AA==" } } };
    assert.equal(JSON.stringify(fakeValue(v, FORMS, true)), JSON.stringify(v));
});

test("an ml.sh answer's markers are not forms, so the wire's mask leaves them", () => {
    const answer = { head: `password = [REDACTED:${NAME}]`, scrubbed: { [NAME]: 1 } };
    assert.deepEqual(wireFake(FORMS)(answer), answer);
});

// --- the wire's catch-all ---

/** Serve one call of `member` with the mask, as sw-ml-wire.ts does. */
const serve = (member, fake, extra = {}) => serveWireCall({ seq: 1, call: "m", args: [], run: null }, { run: null, members: { m: member }, later: extra.later ?? (() => {}), isOpen: () => true, scrub: async (s) => s, fake, ...extra });

test("every wire answer passes the mask: a value, a pointer's label, and the answer after an ask", async () => {
    const a = await serve({ run: () => ({ rows: [[VALUE]] }) }, wireFake(FORMS));
    assert.deepEqual(a.value, { rows: [[fakeOf]] });
    const p = await serve({ run: () => wirePointer({ token: "@tool:abc", label: VALUE, size: 9 }) }, wireFake(FORMS));
    assert.equal(p.pointer.label, fakeOf);
    let later;
    const asked = await serve({ run: () => VALUE, gate: async () => ({ ask: "card", decided: Promise.resolve(true) }) }, wireFake(FORMS), { later: (x) => { later = x; } });
    assert.ok("ask" in asked);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(later.value, fakeOf, "the final answer is faked as the first is");
});

test("forms that cannot be read fail every answer, and none of the value crosses", async () => {
    const a = await serve({ run: () => ({ rows: [[VALUE]] }) }, wireFake(null));
    assert.equal(a.error.code, "Failed");
    assert.match(a.error.message, /withheld/);
    assert.ok(!JSON.stringify(a).includes(VALUE));
});

test("a client with no run fakes under its own key, which no session hash equals", () => {
    assert.equal(fakeKeyOf({ run: "run-1" }, "mlw-1"), "run-1");
    assert.equal(fakeKeyOf({ run: null }, "mlw-1"), "page:mlw-1");
});

// --- structural: every door ---

test("STRUCTURAL every readStoredColumns caller passes forms, every serveWireCall caller a mask, and each served member of workerReadonlyMl is faked", async () => {
    const src = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
    for (const p of ["background.ts", "sw/sw-run-host.ts", "sw/worker-readonly-ml.ts"]) {
        // Each call is one line, and the forms ride it.
        const lines = src(p).split("\n").filter((l) => /readStoredColumns\(/.test(l));
        assert.ok(lines.length, p);
        for (const l of lines) assert.match(l.slice(l.indexOf("readStoredColumns(")), /\bforms\b/, `${p}: ${l.trim().slice(0, 160)}`);
    }
    const calls = [...src("sw/sw-ml-wire.ts").matchAll(/serveWireCall\(message, \{([^}]*)\}/g)];
    assert.ok(calls.length >= 1);
    for (const c of calls) assert.match(c[1], /fake: wireFake\(forms\)/);
    // With no forms, each member that answers what the worker holds answers nothing; the pure ones still answer.
    const ml = workerReadonlyMl("https://a.example/", undefined, "", null, true);
    const pure = new Set(["pipe", "jsonPath", "schema", "range"]);
    for (const [name, fn] of Object.entries(ml)) {
        if (pure.has(name)) continue;
        await assert.rejects(async () => fn("x"), (e) => e.message === `ml.${name}: ${FORMS_UNREADABLE}`, name);
    }
    assert.deepEqual(Object.keys(ml).filter((n) => !pure.has(n)).sort(), ["_fetchCached", "capabilities", "config", "getModel", "info", "models", "ps", "serverTools", "settings"]);
});

// --- a pointer read, before its pipe ---

/** A run's resolver over one captured value, as the loop hands it to the host. */
async function resolverOver(value) {
    const tokenStore = new TokenStore();
    tokenStore.note(value);
    let deref;
    await runAgentLoop("t", { tools: [], maxSteps: () => 1, toolTokens: true, runHash: "r", tokenStore, tokenSink: (fn) => { deref = fn; } }, {
        callModel: async () => ({ content: "done", tool_calls: [] }),
        runTool: async () => ({ result: "" }),
        autoApprove: () => null,
        buildMessages: (task) => [{ role: "user", content: task }],
        pushAssistant: (m, msg) => m.push({ role: "assistant", ...msg }),
        pushToolResult: () => {},
    });
    return deref;
}

test("code's read of an in-memory pointer is faked before the pipe: a grep for the value finds no line; the label and a table's preview are faked too", async () => {
    const out = `line 0\n${VALUE} here\nline 2\n`;
    const deref = await resolverOver({ id: "abc1234", tool: "fetch_url", kind: "text", out, label: `the ${VALUE} page`, t: 0, step: 1,
        table: { columns: [VALUE], rows: [[VALUE]], shape: [1, 1], dtypes: { [VALUE]: "str" } } });
    const r = await derefWhole("code-fakes-1", deref, "@tool:abc1234", []);
    assert.match(r.value, new RegExp(`^line 0\\n${FAKE.source} here\\nline 2\\n$`));
    assert.match(r.meta.label, FAKE);
    assert.ok(!JSON.stringify(r.meta).includes(VALUE), JSON.stringify(r.meta));
    assert.equal((await derefWhole("code-fakes-1", deref, "@tool:abc1234", pipeStages(`grep ${VALUE}`))).value, "", "the pipe reads the fake");
    assert.equal((await derefWhole("code-fakes-1", deref, "@tool:abc1234", pipeStages("grep RDCT"))).value.split("\n").length, 1, "and finds the fake where the value was");
    assert.equal(deref("@tool:abc1234").value, out, "the model's read, which passes no mask, is unchanged");
});

test("one value gives one fake throughout a session; another session's is different", async () => {
    const [a, b, c] = await Promise.all([sessionFakeForms("code-fakes-2"), sessionFakeForms("code-fakes-2"), sessionFakeForms("code-fakes-3")]);
    const at = (forms) => forms.find((f) => f.find === VALUE).fake;
    assert.equal(at(a), at(b));
    assert.notEqual(at(a), at(c));
});

test("fakeToken leaves an image's pixels as they are", () => {
    const image = `data:image/png;base64,${btoa("ab12ab12")}`;
    assert.equal(fakeToken({ id: "x", tool: "t", kind: "text", out: VALUE, image, t: 0, step: 0 }, FORMS).image, image);
});

// --- a stored table's columns ---

test("a stored table's columns reach code faked; forms that cannot be read read nothing", async () => {
    const row = await storeHeld(new Blob([`id,token\n1,${VALUE}\n2,filler\n`]), "csv", "t.csv", "code-fakes-4");
    const forms = await sessionFakeForms("code-fakes-4");
    const r = await readStoredColumns(row.key, ["token", "id"], {}, forms);
    assert.match(r.columns.token[0], FAKE);
    assert.equal(r.columns.token[1], "filler");
    assert.deepEqual(r.columns.id, [1, 2]);
    await assert.rejects(readStoredColumns(row.key, ["token"], {}, null), /withheld/);
});

// --- a stored table's bytes, in each carrier ---

const N = 2000, AT = 1500;
const token = Array.from({ length: N }, (_, i) => (i === AT ? VALUE : "filler"));
const order = Array.from({ length: N }, (_, i) => BigInt(i));
const bufOf = (u8) => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);

test("Arrow, file and stream: string values faked in place, other columns and every offset untouched", async () => {
    const t = tableFromArrays({ order: vectorFromArray(order, new Int64()), token: vectorFromArray(token, new Utf8()) });
    for (const kind of ["file", "stream"]) {
        const bytes = bufOf(tableToIPC(t, kind));
        const size = bytes.byteLength;
        const out = await fakeStoredTable(`arrow-${kind}`, bytes, FORMS);
        assert.equal(out.buffer, bytes, "the same bytes, changed where they lie");
        assert.equal(out.buffer.byteLength, size);
        const back = tableFromIPC(new Uint8Array(out.buffer));
        assert.equal(back.getChild("token").get(AT), fakeOf, kind);
        assert.equal(back.getChild("token").get(0), "filler");
        assert.equal(back.getChild("order").get(AT), BigInt(AT));
    }
});

test("Arrow: a dictionary's values and a Binary column are faked; a registered value holding NUL still fakes the column", async () => {
    const dict = tableFromArrays({ tok: vectorFromArray(token, new Dictionary(new Utf8(), new Int32())) });
    const d = await fakeStoredTable("arrow-stream", bufOf(tableToIPC(dict, "stream")), FORMS);
    assert.equal(tableFromIPC(new Uint8Array(d.buffer)).getChild("tok").get(AT), fakeOf);
    const bin = tableFromArrays({ blob: vectorFromArray(token.map((x) => new TextEncoder().encode(x)), new Binary()) });
    const b = await fakeStoredTable("arrow-file", bufOf(tableToIPC(bin, "file")), FORMS);
    assert.equal(new TextDecoder().decode(tableFromIPC(new Uint8Array(b.buffer)).getChild("blob").get(AT)), fakeOf);
    const nul = [...FORMS, { name: "NUL", index: 0, find: "with\u0000nul" }];
    const t = tableFromArrays({ token: vectorFromArray(token, new Utf8()) });
    const n = await fakeStoredTable("arrow-file", bufOf(tableToIPC(t, "file")), nul);
    const col = tableFromIPC(new Uint8Array(n.buffer)).getChild("token");
    assert.equal(col.get(AT), fakeOf);
    assert.equal(col.length, N);
});

test("Arrow: a column named with a registered value is refused, naming it by its fake", async () => {
    const t = tableFromArrays({ [VALUE]: vectorFromArray(["a"], new Utf8()) });
    await assert.rejects(fakeStoredTable("arrow-file", bufOf(tableToIPC(t, "file")), FORMS), (e) => e instanceof TableNotFaked && e.message.includes(fakeOf) && !e.message.includes(VALUE));
});

test("Arrow: a value split across two adjacent cells is faked in neither, and no cell is changed by its neighbour", async () => {
    const half = VALUE.length / 2;
    const cells = ["filler", VALUE.slice(0, half), VALUE.slice(half), "filler"];
    const t = tableFromArrays({ token: vectorFromArray(cells, new Utf8()) });
    const out = await fakeStoredTable("arrow-file", bufOf(tableToIPC(t, "file")), FORMS);
    assert.deepEqual([...tableFromIPC(new Uint8Array(out.buffer)).getChild("token")], cells, "each cell as a read of it alone, which matches nothing");
    const whole = tableFromArrays({ token: vectorFromArray(["x", VALUE, "y"], new Utf8()) });
    const w = await fakeStoredTable("arrow-file", bufOf(tableToIPC(whole, "file")), FORMS);
    assert.deepEqual([...tableFromIPC(new Uint8Array(w.buffer)).getChild("token")], ["x", fakeOf, "y"], "the neighbours of a faked cell are untouched");
});

test("Arrow: a FixedSizeBinary column is faked value by value; metadata holding a value refuses the read", async () => {
    const { FixedSizeBinary, Field, Schema, Table, RecordBatch, makeData, Struct } = await import("apache-arrow");
    const width = new TextEncoder().encode(VALUE).length;
    const values = new Uint8Array(width * 3);
    values.set(new TextEncoder().encode("x".repeat(width)), 0);
    values.set(new TextEncoder().encode(VALUE), width);
    values.set(new TextEncoder().encode("y".repeat(width)), width * 2);
    const type = new FixedSizeBinary(width);
    const field = new Field("fsb", type, false);
    const ipcOf = (schema) => bufOf(tableToIPC(new Table([new RecordBatch(schema, makeData({ type: new Struct(schema.fields), length: 3, nullCount: 0, children: [makeData({ type, length: 3, nullCount: 0, data: values })] }))]), "file"));
    const out = await fakeStoredTable("arrow-file", ipcOf(new Schema([field])), FORMS);
    const col = tableFromIPC(new Uint8Array(out.buffer)).getChild("fsb");
    assert.equal(new TextDecoder().decode(col.get(1)), fakeOf);
    assert.equal(new TextDecoder().decode(col.get(0)), "x".repeat(width));
    await assert.rejects(fakeStoredTable("arrow-file", ipcOf(new Schema([field], new Map([["note", `a ${VALUE}`]]))), FORMS), (e) => e instanceof TableNotFaked && /metadata/.test(e.message) && !e.message.includes(VALUE));
    const tagged = new Field("fsb", type, false, new Map([[VALUE, "1"]]));
    await assert.rejects(fakeStoredTable("arrow-file", ipcOf(new Schema([tagged])), FORMS), (e) => e instanceof TableNotFaked && /metadata/.test(e.message));
});

test("Parquet: key-value metadata holding a value refuses the read, even when no cell holds one", async () => {
    const pq = parquetWriteBuffer({ columnData: [{ name: "token", data: ["filler"], type: "STRING" }], kvMetadata: [{ key: "note", value: `a ${VALUE}` }] });
    await assert.rejects(fakeStoredTable("parquet", pq, FORMS), (e) => e instanceof TableNotFaked && /metadata/.test(e.message) && !e.message.includes(VALUE));
});

test("Parquet: handed over as it is when no cell holds a value; as an Arrow stream, faked, when one does", async () => {
    const clean = parquetWriteBuffer({ columnData: [{ name: "order", data: order, type: "INT64" }, { name: "token", data: token.map(() => "filler"), type: "STRING" }] });
    const c = await fakeStoredTable("parquet", clean, FORMS);
    assert.deepEqual([c.format, c.buffer], ["parquet", clean]);
    const held = parquetWriteBuffer({ columnData: [
        { name: "order", data: order, type: "INT64" }, { name: "ratio", data: token.map((_, i) => i / 4), type: "DOUBLE" },
        { name: "flag", data: token.map((_, i) => i === AT), type: "BOOLEAN" }, { name: "token", data: token, type: "STRING" },
        { name: "blob", data: token.map((x) => new TextEncoder().encode(x)), type: "BYTE_ARRAY" },
    ] });
    const h = await fakeStoredTable("parquet", held, FORMS);
    assert.equal(h.format, "arrow-stream");
    const back = tableFromIPC(new Uint8Array(h.buffer));
    assert.equal(back.numRows, N);
    assert.equal(back.getChild("token").get(AT), fakeOf);
    assert.equal(new TextDecoder().decode(back.getChild("blob").get(AT)), fakeOf);
    assert.equal(back.getChild("order").get(AT), BigInt(AT));
    assert.equal(back.getChild("ratio").get(AT), AT / 4);
    assert.equal(back.getChild("flag").get(AT), true);
    assert.equal(back.getChild("flag").get(0), false);
});

test("Parquet: a Decimal column is refused by name and type when a cell holds a value, and served as it is when none does", async () => {
    const typed = (labels) => parquetWriteBuffer({
        columnData: [{ name: "amount", data: labels.map(() => 123456789012345678901234567890n) }, { name: "label", data: labels }],
        schema: [{ name: "root", num_children: 2 },
            { name: "amount", type: "FIXED_LEN_BYTE_ARRAY", type_length: 16, converted_type: "DECIMAL", scale: 10, precision: 38, repetition_type: "REQUIRED" },
            { name: "label", type: "BYTE_ARRAY", converted_type: "UTF8", repetition_type: "REQUIRED" }],
    });
    await assert.rejects(fakeStoredTable("parquet", typed(token), FORMS), (e) => e instanceof TableNotFaked && /column amount is DECIMAL/.test(e.message));
    const clean = typed(token.map(() => "filler"));
    assert.equal((await fakeStoredTable("parquet", clean, FORMS)).buffer, clean);
});

test("delimited text is faked in place", async () => {
    const bytes = bufOf(new TextEncoder().encode(`a,b\n1,${VALUE}\n`));
    const out = await fakeStoredTable("csv", bytes, FORMS);
    assert.equal(new TextDecoder().decode(out.buffer), `a,b\n1,${fakeOf}\n`);
});

// --- upgrade ---

test("UPGRADE: a value stored before this is read faked, and a resolver called the old way (no mask) still answers", async () => {
    const row = await storeHeld(new Blob([`id,token\n1,${VALUE}\n`]), "csv", "old.csv", "code-fakes-5");
    const r = await readStoredColumns(row.key, ["token"], {}, await sessionFakeForms("code-fakes-5"));
    assert.match(r.columns.token[0], FAKE);
    const deref = await resolverOver({ id: "def5678", tool: "fetch_url", kind: "text", out: VALUE, t: 0, step: 1 });
    assert.equal(deref("@tool:def5678").value, VALUE);
    register([{ name: NAME, value: VALUE }]);
});
