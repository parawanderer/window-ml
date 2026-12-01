// redteam-arrow-types.test.mjs — RED TEAM (e4): one row per Arrow type, enumerated from the library, not sampled.
//
// ruling 133 ("Where the mask sits", 6) serves a stored table's bytes to a cell with every registered value replaced by
// the session's fake, and src/python/table-fake.ts decides each column by its TYPE id. This file pins that decision for
// EVERY type id this library can write:
//
//   - text (Utf8, LargeUtf8) and bytes (Binary, LargeBinary, FixedSizeBinary) are faked where they lie: the cell's fake,
//     its neighbours and every other cell untouched, the buffer the same length, the value's bytes gone from it;
//   - a view type (Utf8View, BinaryView) that HOLDS a value refuses the read, naming the column and its type and never
//     the value — its short values sit inside the views, where a fake cannot be put; a clean view is served as it is;
//   - containers (List, LargeList, FixedSizeList, Struct, Map, and a Dictionary through its dictionary) are searched
//     through their children, so a value nested at any depth is faked as at the top;
//   - the unsearched types (Null, the ints, floats, Bool, Decimal, dates, times, timestamps, durations, intervals) are
//     served byte-identical: a STATED LIMIT. A printed number still crosses the output scrub, and the only way a
//     registered value lands in such a column is a table someone already wrote with the value in it.
//
// Every type id the library can produce is in exactly one of those groups (the first two rows enumerate them). An id in
// NONE (a run-end-encoded column, a type added later) refuses the read; that branch is an AUDIT row, because this
// apache-arrow cannot write one: there is no type id 22 (RunEndEncoded), and a Union (14) — a container — has a type but
// cannot enter a Schema here, so no cell can receive one (the reason sits with the enumeration row).

import { test } from "node:test";
import assert from "node:assert/strict";
import * as A from "apache-arrow";
import {
    tableFromArrays, tableToIPC, tableFromIPC, vectorFromArray, makeData, makeVector, Field, Schema, Table,
    RecordBatch, Struct, Null, Int32, Int64, Float64, Bool, Decimal, DateMillisecond, TimeSecond,
    TimestampMillisecond, DurationMillisecond, IntervalYearMonth, IntervalDayTime, IntervalMonthDayNano,
    Utf8, LargeUtf8, Binary, LargeBinary, FixedSizeBinary, Utf8View, BinaryView, List, LargeList, FixedSizeList,
    Map_, Dictionary, DenseUnion, SparseUnion,
} from "apache-arrow";

const { deriveFakes, sessionFakeKey } = await import("../src/secret-fake.ts");
const { fakeStoredTable, TableNotFaked } = await import("../src/python/table-fake.ts");

const NAME = "DB_PASS";
const VALUE = "hunter2-correct-horse";
const FRONT = VALUE.slice(0, 6);
/** The session's fake for VALUE: `RDCT` and letters and digits, its length (ruling 101 / 133). */
const FORMS = await deriveFakes(await sessionFakeKey(Uint8Array.from({ length: 32 }, (_, i) => i), "s1"), [{ name: NAME, index: 0, find: VALUE }]);
const FAKE = FORMS[0].fake;
const enc = new TextEncoder();

/** The IPC bytes of a table, as their own ArrayBuffer (what a stored row holds). */
const ipc = (t) => { const u8 = tableToIPC(t, "file"); return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength); };
/** The table a cell reads after the bytes are faked, with a copy of the bytes from BEFORE the faking and after it. */
async function faked(t, forms = FORMS) {
    const bytes = ipc(t);
    const before = Buffer.from(bytes);
    const out = await fakeStoredTable("arrow-file", bytes, forms);
    return { out, back: tableFromIPC(new Uint8Array(out.buffer)), before, after: Buffer.from(out.buffer) };
}
/** Every text a cell can decode out of a table, dictionary values included. */
const decodedStrings = (t) => {
    const out = [];
    for (let i = 0; i < t.numCols; i++) {
        for (const d of t.getChildAt(i).data) {
            if (d.dictionary) out.push(...[...makeVector(d.dictionary)].map(String));
            try { out.push(...[...makeVector(d)].map((v) => typeof v === "string" ? v : v instanceof Uint8Array ? new TextDecoder().decode(v) : String(v))); } catch { /* a type makeVector cannot walk: its own row asserts its cells */ }
        }
    }
    return out;
};
const holdsValue = (strings) => strings.some((s) => s.includes(VALUE) || s.includes(FRONT));

// --- one fixture per type id, and the decision each is written for ---

/** The `x` column of a one-column table holding, where the type can, VALUE at row 1. */
const col = (v) => tableFromArrays({ x: v });
const str = (T) => () => col(vectorFromArray(["filler", VALUE, "tail"], new T()));
const bytes = (T) => () => col(vectorFromArray([enc.encode("x"), enc.encode(VALUE), enc.encode("y")], new T()));
/** A flat Int32 payload (an interval's values), which no `vectorFromArray` can build. */
const flat = (T, data, n = 2) => () => {
    const type = new T();
    const d = makeData({ type, length: n, nullCount: 0, data: Int32Array.from(data) });
    const f = new Field("x", type, false);
    return new Table([new RecordBatch(new Schema([f]), makeData({ type: new Struct([f]), length: n, nullCount: 0, children: [d] }))]);
};
const fsb = () => {
    const width = enc.encode(VALUE).length;
    const values = new Uint8Array(width * 3);
    values.set(enc.encode("x".repeat(width)), 0);
    values.set(enc.encode(VALUE), width);
    values.set(enc.encode("y".repeat(width)), width * 2);
    const type = new FixedSizeBinary(width);
    const f = new Field("x", type, false);
    return new Table([new RecordBatch(new Schema([f]), makeData({ type: new Struct([f]), length: 3, nullCount: 0, children: [makeData({ type, length: 3, nullCount: 0, data: values })] }))]);
};
const listOf = (T) => () => {
    const item = new Field("item", new Utf8(), true);
    return col(vectorFromArray([["a"], [VALUE]], T === FixedSizeList ? new T(1, item) : new T(item)));
};
const dict = () => col(vectorFromArray([VALUE, "a"], new Dictionary(new Utf8(), new Int32())));
const mapType = () => new Map_(new Field("entries", new Struct([new Field("key", new Utf8(), false), new Field("value", new Utf8(), true)]), false), false);
const unionType = (T) => new T([new Field("a", new Utf8(), true)], [0]);

/** id → [what this module must do with a column of it, a table holding VALUE in it where it can]. */
const TYPE = {
    1: ["unsearched", () => col(vectorFromArray([null, null], new Null()))],
    2: ["unsearched", () => col(vectorFromArray([7n, 8n], new Int64()))],
    3: ["unsearched", () => col(vectorFromArray([1.5, 2.5], new Float64()))],
    4: ["bytes", bytes(Binary)],
    5: ["text", str(Utf8)],
    6: ["unsearched", () => col(vectorFromArray([true, false], new Bool()))],
    7: ["unsearched", () => col(vectorFromArray([Buffer.alloc(16, 1), Buffer.alloc(16, 2)], new Decimal(38, 10)))],
    8: ["unsearched", () => col(vectorFromArray([new Date(0), new Date(1)], new DateMillisecond()))],
    9: ["unsearched", () => col(vectorFromArray([1, 2], new TimeSecond()))],
    10: ["unsearched", () => col(vectorFromArray([1n, 2n], new TimestampMillisecond()))],
    11: ["unsearched", () => col(vectorFromArray([[1], [2]], new IntervalYearMonth()))],
    12: ["containers", listOf(List)],
    13: ["containers", () => col(vectorFromArray([{ name: "a" }, { name: VALUE }]))],
    14: ["containers", null],        // a Union: its type is here, its IPC writer is not (see the enumeration row)
    15: ["bytes", fsb],
    16: ["containers", listOf(FixedSizeList)],
    17: ["containers", () => col(vectorFromArray([new Map([["k", "a"]]), new Map([["k", VALUE]])], mapType()))],
    18: ["unsearched", () => col(vectorFromArray([1n, 2n], new DurationMillisecond()))],
    19: ["bytes", bytes(LargeBinary)],
    20: ["text", str(LargeUtf8)],
    21: ["containers", listOf(LargeList)],
    23: ["views", bytes(BinaryView)],
    24: ["views", str(Utf8View)],
    "-1": ["containers", dict],
};

// --- the enumeration: every type the library exposes, and the id it reports ---

test("concrete types: every class in the library reports one of the base ids this table decides", () => {
    // Every concrete type apache-arrow 21 exposes, with the base id its column reports.
    const item = () => new Field("item", new Utf8(), true);
    const families = [
        [new Null(), 1], [new A.Int8(), 2], [new A.Int16(), 2], [new A.Int32(), 2], [new A.Int64(), 2],
        [new A.Uint8(), 2], [new A.Uint16(), 2], [new A.Uint32(), 2], [new A.Uint64(), 2],
        [new A.Float16(), 3], [new A.Float32(), 3], [new Float64(), 3], [new Binary(), 4], [new Utf8(), 5], [new Bool(), 6],
        [new A.Decimal(38, 10), 7], [new A.DateDay(), 8], [new DateMillisecond(), 8],
        [new TimeSecond(), 9], [new A.TimeMillisecond(), 9], [new A.TimeMicrosecond(), 9], [new A.TimeNanosecond(), 9],
        [new A.TimestampSecond(), 10], [new TimestampMillisecond(), 10], [new A.TimestampMicrosecond(), 10], [new A.TimestampNanosecond(), 10],
        [new IntervalYearMonth(), 11], [new IntervalDayTime(), 11], [new IntervalMonthDayNano(), 11],
        [new List(item()), 12], [new Struct([]), 13],
        [new DenseUnion([item()], [0]), 14], [new SparseUnion([item()], [0]), 14], [new A.FixedSizeBinary(4), 15],
        [new FixedSizeList(1, item()), 16], [new Map_(new Field("entries", new Struct([])), false), 17],
        [new A.DurationSecond(), 18], [new DurationMillisecond(), 18], [new A.DurationMicrosecond(), 18], [new A.DurationNanosecond(), 18],
        [new LargeBinary(), 19], [new LargeUtf8(), 20], [new LargeList(item()), 21], [new BinaryView(), 23], [new Utf8View(), 24],
        [new Dictionary(new Utf8(), new A.Int32()), -1],
    ];
    const seen = new Set();
    for (const [t, id] of families) {
        assert.equal(t.typeId, id, `${t.constructor.name} reports base id ${id}`);
        seen.add(id);
    }
    for (const id of seen) assert.ok(String(id) in TYPE, `base id ${id} has a row in this file`);
    assert.deepEqual([...seen].sort((a, b) => a - b), [-1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 23, 24],
        "a base id this library has and the table does not decide is a gap, and one more is the group's own audit");
    // The ids in no list: 22 (RunEndEncoded) does not exist here; a Union (14) is a container but cannot be written.
    assert.equal(A.Type.RunEndEncoded, undefined, "a run-end-encoded column cannot be constructed here, so its refusal cannot be driven");
    for (const T of [DenseUnion, SparseUnion]) assert.equal(unionType(T).typeId, 14);
});

test("each fixture reports the type id it stands for, and the ids this library can write are exactly the decided ones", () => {
    const written = {};
    for (const [id, [, make]] of Object.entries(TYPE)) {
        if (!make) continue;
        const d = make().getChildAt(0).data[0];
        assert.ok(d, `type ${id}'s fixture produced a column`);
        assert.equal(String(d.type.typeId), id, `the fixture for ${id} is of that type`);
        written[id] = true;
    }
    assert.deepEqual(Object.keys(written).sort((a, b) => Number(a) - Number(b)),
        ["-1", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "15", "16", "17", "18", "19", "20", "21", "23", "24"],
        "the ids this library writes are exactly the ids this file decides, a Union (14) aside");
    for (const T of [DenseUnion, SparseUnion]) {
        const type = unionType(T);
        assert.equal(type.typeId, 14, `a ${T.name} is a container by id`);
        // The type exists, and the library cannot put a column of it into a Schema (its `children` are type ids where
        // fields belong), so no table — and no cell — can ever hold one; the container branch would visit its children.
        assert.throws(() => new Schema([new Field("x", type, true)]), (e) => /children/.test(e.message),
            `apache-arrow 21 cannot hold a ${T.name} column in a table, so no cell can receive one`);
    }
});

// --- text and bytes are faked where they lie ---

test("text types (Utf8, LargeUtf8): the cell is the fake, its neighbours and the buffer's length untouched, the value's bytes gone", async () => {
    for (const id of [5, 20]) {
        const { after, before, back } = await faked(TYPE[id][1]());
        assert.equal(back.getChild("x").get(1), FAKE, `type ${id}: the cell holding the value reads as its fake`);
        assert.deepEqual([back.getChild("x").get(0), back.getChild("x").get(2)], ["filler", "tail"], `type ${id}: neighbours untouched`);
        assert.equal(after.length, before.length, `type ${id}: the bytes are faked where they lie`);
        assert.ok(!after.includes(Buffer.from(VALUE)), `type ${id}: the value's bytes are gone from the buffer`);
        assert.ok(!holdsValue(decodedStrings(back)), `type ${id}: no cell decodes to the value`);
    }
});

test("bytes types (Binary, LargeBinary, FixedSizeBinary): each value faked value by value, at its own length", async () => {
    for (const id of [4, 19, 15]) {
        const { after, before, back } = await faked(TYPE[id][1]());
        const cell = back.getChild("x").get(1);
        assert.equal(new TextDecoder().decode(cell), FAKE, `type ${id}: the value's bytes read as its fake`);
        assert.equal(cell.length, enc.encode(VALUE).length, `type ${id}: the fake keeps the value's length`);
        assert.equal(after.length, before.length, `type ${id}: the bytes are faked where they lie`);
        assert.ok(!after.includes(Buffer.from(VALUE)), `type ${id}: the value's bytes are gone from the buffer`);
    }
});

// --- a view type holding a value refuses; a clean one is served ---

test("view types (Utf8View, BinaryView): a value in one refuses the read, naming the column and the type, never the value", async () => {
    for (const [id, name] of [[23, "BinaryView"], [24, "Utf8View"]]) {
        await assert.rejects(() => fakeStoredTable("arrow-file", ipc(TYPE[id][1]()), FORMS), (e) => {
            assert.ok(e instanceof TableNotFaked, `type ${id}: refused as a table that cannot be faked`);
            assert.ok(e.message.includes(name) && e.message.includes("x"), `type ${id}: the message names the column and the type — ${e.message}`);
            assert.ok(!e.message.includes(VALUE) && !e.message.includes(FRONT), `type ${id}: the message never carries the value`);
            return true;
        });
    }
});

test("a clean view type is served as it is: there is nothing in it to fake", async () => {
    for (const [id, T] of [[23, BinaryView], [24, Utf8View]]) {
        const cells = T === Utf8View ? ["a", "b"] : [enc.encode("a"), enc.encode("b")];
        const { after, before } = await faked(col(vectorFromArray(cells, new T())));
        assert.ok(after.equals(before), `type ${id}: the bytes are handed over unchanged`);
    }
});

// --- containers are searched through their children ---

test("containers (List, LargeList, FixedSizeList, Struct, Map): a value nested in one is faked, at any depth", async () => {
    const shapes = {
        List: listOf(List),
        LargeList: listOf(LargeList),
        FixedSizeList: listOf(FixedSizeList),
        Struct: () => col(vectorFromArray([{ name: "a" }, { name: VALUE }])),
        "Map value": () => col(vectorFromArray([new Map([["k", "a"]]), new Map([["k", VALUE]])], mapType())),
        "Map key": () => col(vectorFromArray([new Map([["k", "a"]]), new Map([[VALUE, "v"]])], mapType())),
        "List<Struct>": () => col(vectorFromArray([[{ name: "a" }], [{ name: VALUE }]], new List(new Field("item", new Struct([new Field("name", new Utf8(), true)]), true)))),
        "Struct<List>": () => col(vectorFromArray([{ tags: ["a"] }, { tags: [VALUE] }], new Struct([new Field("tags", new List(new Field("item", new Utf8(), true)), true)]))),
    };
    for (const [label, make] of Object.entries(shapes)) {
        const { back, after } = await faked(make());
        const strings = decodedStrings(back);
        assert.ok(strings.some((x) => x.includes(FAKE)), `${label}: the nested value reads as its fake — ${JSON.stringify(strings)}`);
        assert.ok(!holdsValue(strings), `${label}: nothing decodes to the value`);
        assert.ok(!after.includes(Buffer.from(VALUE)), `${label}: the value's bytes are gone from the buffer`);
    }
});

test("a Dictionary is faked through its dictionary: every entry, and the rows that use them", async () => {
    const { back, after } = await faked(dict());
    const strings = decodedStrings(back);
    assert.ok(strings.some((x) => x.includes(FAKE)), `the dictionary entry reads as its fake — ${JSON.stringify(strings)}`);
    assert.ok(!holdsValue(strings), "no dictionary entry holds the value");
    assert.equal(back.getChild("x").get(0), FAKE, "the row that uses the entry reads its fake");
    assert.equal(back.getChild("x").get(1), "a", "a row on a clean entry is untouched");
    assert.ok(!after.includes(Buffer.from(VALUE)), "the value's bytes are gone from the buffer");
});

// --- the unsearched types: served byte-identical (stated limit) ---

test("unsearched types (Null, ints, floats, Bool, Decimal, dates, times, timestamps, durations, intervals): bytes identical", async () => {
    const extra = {
        "IntervalDayTime": flat(IntervalDayTime, [1, 2, 3, 4, 5, 6]),
        "IntervalMonthDayNano": flat(IntervalMonthDayNano, [1, 2, 3, 4, 5, 6, 7, 8]),
        "Decimal holding the value's own bytes": () => col(vectorFromArray([Buffer.alloc(16, 1), Buffer.from(VALUE).subarray(0, 16)], new Decimal(38, 10))),
    };
    const shapes = { ...Object.fromEntries(Object.entries(TYPE).filter(([, [kind]]) => kind === "unsearched").map(([id, [, make]]) => [`type ${id}`, make])), ...extra };
    for (const [label, make] of Object.entries(shapes)) {
        const { after, before } = await faked(make());
        assert.ok(after.equals(before), `${label}: the column is not searched, so its bytes are handed over as they are (a stated limit)`);
    }
});
