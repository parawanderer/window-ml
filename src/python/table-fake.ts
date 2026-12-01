// table-fake.ts — a stored table's bytes made ready for a Python cell with each registered value replaced by the session's fake (ruling 133, "Where the mask sits", 6).

// The offscreen document reads a stored table's bytes from the store and hands them to the cell, which reads them with
// pyarrow or pandas. A fake keeps its value's byte length, so the bytes are faked where they lie, never rebuilt, except
// for a Parquet table that holds a value: its pages may be compressed, so it is decoded and handed over as Arrow IPC.
// Faking inside the cell's interpreter is not an option: an approved cell runs any Python and could replace the masker
// first. Each decoder is imported when a table is read, so the offscreen bundle loads neither until then.

import { fakeSecretBytes, fakeSecretText, fakeStrings, type FakedForm } from "../secret-fake";

/** A table that holds a registered value in a place a fake cannot be put: the column, and why. */
export class TableNotFaked extends Error {
    constructor(column: string, what: string) { super(`column ${column} is ${what}, which cannot be served with registered values replaced, so this table is not read.`); this.name = "TableNotFaked"; }
}

/** Arrow's type ids (apache-arrow's `Type` enum, the base id a concrete type reports) by what this module does with
 *  a column of that type. Every id is in exactly one list; an id in none (a run-end-encoded column, a type added
 *  later) refuses the read. */
const ARROW = {
    /** Text, faked in place over the values joined: Utf8, LargeUtf8. */
    text: new Set([5, 20]),
    /** Bytes, faked in place value by value: Binary, LargeBinary, FixedSizeBinary. */
    bytes: new Set([4, 19, 15]),
    /** View types, whose short values sit inside the views: searched, and a value in one refuses the read. */
    views: new Set([23, 24]),
    /** Containers, whose children are visited: List, Struct, Union, FixedSizeList, Map, LargeList; a Dictionary (-1)
     *  is visited through its dictionary. */
    containers: new Set([12, 13, 14, 16, 17, 21, -1]),
    /** Not searched (a stated limit: the scrub matches text, and a printed number still crosses the output scrub):
     *  Null, Int, Float, Bool, Decimal, Date, Time, Timestamp, Interval, Duration. */
    unsearched: new Set([1, 2, 3, 6, 7, 8, 9, 10, 11, 18]),
} as const;

/**
 * Fake the values of a variable-width column in place: each value's bytes, `offsets[i]` to `offsets[i + 1]`. Text is
 * faked over the values joined by NUL bytes, in one call, unless a form holds NUL; bytes value by value, since any
 * byte may occur in them (ruling 133, "Binary cells"). A fake keeps its value's length, so no offset moves.
 * @param values the column's value bytes, changed in place
 * @param offsets the value offsets
 * @param from the first value's index
 * @param to one past the last value's index
 * @param forms the session's forms with their fakes
 * @param text whether the values are text
 * @returns how many matches were faked
 */
export function fakeSpans(values: Uint8Array, offsets: ArrayLike<number | bigint>, from: number, to: number, forms: readonly FakedForm[], text: boolean): number {
    const at = (i: number) => Number(offsets[i]);
    if (to <= from) return 0;
    if (!text || forms.some((f) => f.find.includes("\u0000"))) {
        let n = 0;
        for (let i = from; i < to; i++) n += fakeSecretBytes(values.subarray(at(i), at(i + 1)), forms);
        return n;
    }
    const base = at(from), count = to - from;
    const joined = new Uint8Array(at(to) - base + count - 1);
    for (let i = from, w = 0; i < to; i++) {
        joined.set(values.subarray(at(i), at(i + 1)), w);
        w += at(i + 1) - at(i) + 1;
    }
    const n = fakeSecretBytes(joined, forms);
    if (!n) return 0;
    for (let i = from, w = 0; i < to; i++) {
        const len = at(i + 1) - at(i);
        values.set(joined.subarray(w, w + len), at(i));
        w += len + 1;
    }
    return n;
}

/** Whether faking changes any of `strings`. */
const anyFaked = (strings: readonly string[], forms: readonly FakedForm[]): boolean => {
    const out = fakeStrings(strings, forms);
    return out.some((s, i) => s !== strings[i]);
};

/** One node of a decoded Arrow column, as apache-arrow's `Data` holds it. */
interface ArrowData {
    type: { typeId: number; byteWidth?: number; toString(): string };
    offset: number; length: number;
    values?: Uint8Array; valueOffsets?: ArrayLike<number | bigint>;
    children?: ArrowData[];
    dictionary?: { data: ArrowData[] };
}

/** An Arrow field as the schema holds it: its name, its metadata, and its children's. */
interface ArrowField { name: string; metadata?: Map<string, string>; type: { children?: readonly ArrowField[] } }

/**
 * Refuse a table whose column names or metadata hold a registered value: they reach the cell in the schema, where a
 * fake cannot be put without rewriting it.
 * @param names every column name, nested ones included
 * @param metadata every metadata key and value, the schema's and each field's
 * @param forms the session's forms with their fakes
 * @throws {TableNotFaked} naming the first such name, or saying the metadata holds one
 */
function refuseHeldNames(names: readonly string[], metadata: readonly string[], forms: readonly FakedForm[]): void {
    const faked = fakeStrings(names, forms);
    const named = names.findIndex((n, i) => faked[i] !== n);
    if (named >= 0) throw new TableNotFaked(JSON.stringify(faked[named]), "named with a registered value");
    if (anyFaked(metadata, forms)) throw new TableNotFaked("metadata", "a schema's or a field's metadata holding a registered value");
}

/**
 * Fake an Arrow IPC table (file or stream) in place. Every column is decided by its TYPE ({@link ARROW}): text and
 * bytes are faked where they lie, nested ones included; a view type that holds a value, a column of a type in no list,
 * and a column whose values the reader did not read where they lie (a compressed body) refuse the read, as does a
 * column name or a metadata string that holds a value. Numbers, decimals, dates and booleans are not searched.
 * @param buffer the IPC bytes, changed in place
 * @param forms the session's forms with their fakes
 * @throws {TableNotFaked} as above
 */
export async function fakeArrow(buffer: ArrayBuffer, forms: readonly FakedForm[]): Promise<void> {
    const { tableFromIPC, makeVector } = await import("apache-arrow");
    const table = tableFromIPC(new Uint8Array(buffer));
    const names: string[] = [], metadata: string[] = [];
    const meta = (m: Map<string, string> | undefined) => { for (const [k, v] of m ?? []) metadata.push(k, v); };
    const walk = (fields: readonly ArrowField[]) => { for (const f of fields) { names.push(f.name); meta(f.metadata); if (f.type.children) walk(f.type.children); } };
    meta(table.schema.metadata);
    walk(table.schema.fields as unknown as ArrowField[]);
    refuseHeldNames(names, metadata, forms);
    const seen = new Set<unknown>();
    const visit = (d: ArrowData, column: string): void => {
        if (seen.has(d)) return;
        seen.add(d);
        const id = d.type.typeId;
        if (ARROW.text.has(id) || ARROW.bytes.has(id)) {
            if (!d.values) return;
            if (d.values.buffer !== buffer) throw new TableNotFaked(column, `${d.type} stored compressed`);
            // A fixed-size binary has no offsets: value i is the `byteWidth` bytes at i × `byteWidth`.
            const width = d.type.byteWidth ?? 0;
            const offsets = id === 15 ? Float64Array.from({ length: d.offset + d.length + 1 }, (_, i) => i * width) : d.valueOffsets;
            if (offsets) fakeSpans(d.values, offsets, d.offset, d.offset + d.length, forms, ARROW.text.has(id));
        } else if (ARROW.views.has(id)) {
            const got = [...makeVector(d as never)].map((v) => v == null ? "" : typeof v === "string" ? v : new TextDecoder().decode(v as Uint8Array));
            if (anyFaked(got, forms)) throw new TableNotFaked(column, String(d.type));
        } else if (!ARROW.containers.has(id) && !ARROW.unsearched.has(id)) {
            throw new TableNotFaked(column, `${d.type}, a type this read does not search`);
        }
        for (const c of d.children ?? []) visit(c, column);
        for (const c of d.dictionary?.data ?? []) visit(c, column);
    };
    table.schema.fields.forEach((f, i) => {
        for (const d of table.getChildAt(i)?.data ?? []) visit(d as unknown as ArrowData, f.name);
    });
}

/** A Parquet leaf as this module reads it: its name, its Arrow kind, or why it has none. */
type ParquetColumn = { name: string; nullable: boolean } & ({ kind: "bool" | "int32" | "int64" | "float" | "double" | "utf8" | "binary" } | { kind: null; what: string });

/**
 * What a top-level Parquet column becomes in Arrow: only the types that carry losslessly here. Anything else (a
 * decimal, a date or time, an INT96, a fixed-length array, a nested or repeated column) has no kind, and its Parquet
 * type is what a refusal names.
 */
function parquetKind(e: import("hyparquet").SchemaElement, leaf: boolean): ParquetColumn {
    const base = { name: e.name, nullable: e.repetition_type !== "REQUIRED" };
    const logical = e.logical_type?.type, converted = e.converted_type;
    const what = logical ?? converted ?? e.type ?? "a nested group";
    if (!leaf || e.repetition_type === "REPEATED") return { ...base, kind: null, what: logical ?? converted ?? "a nested or repeated column" };
    const plainInt = (bits: number) => !logical && !converted || logical === "INTEGER" && (e.logical_type as { bitWidth: number; isSigned: boolean }).bitWidth === bits && (e.logical_type as { isSigned: boolean }).isSigned || converted === `INT_${bits}`;
    switch (e.type) {
        case "BOOLEAN": return { ...base, kind: "bool" };
        case "INT32": return plainInt(32) ? { ...base, kind: "int32" } : { ...base, kind: null, what };
        case "INT64": return plainInt(64) ? { ...base, kind: "int64" } : { ...base, kind: null, what };
        case "FLOAT": return logical || converted ? { ...base, kind: null, what } : { ...base, kind: "float" };
        case "DOUBLE": return logical || converted ? { ...base, kind: null, what } : { ...base, kind: "double" };
        case "BYTE_ARRAY":
            if (converted === "UTF8" || logical === "STRING") return { ...base, kind: "utf8" };
            return logical || converted ? { ...base, kind: null, what } : { ...base, kind: "binary" };
        default: return { ...base, kind: null, what };
    }
}

/**
 * A Parquet table faked: the bytes as they are when no string or binary cell holds a registered value (the common
 * case, whatever the forms), and otherwise the table decoded, faked, and written as an Arrow IPC stream, with every
 * column carried exactly (ruling 133, "Where the mask sits", 6). Built from the decoded columns directly: apache-arrow's
 * builders compile code, which an extension page may not.
 * @param buffer the Parquet bytes
 * @param forms the session's forms with their fakes
 * @returns the bytes to hand over, and their format
 * @throws {TableNotFaked} when a value is held and a column has no lossless Arrow form here, or a name holds a value
 */
export async function fakeParquet(buffer: ArrayBuffer, forms: readonly FakedForm[]): Promise<{ format: "parquet" | "arrow-stream"; buffer: ArrayBuffer }> {
    const { parquetMetadata, parquetSchema, parquetReadObjects } = await import("hyparquet");
    const meta = parquetMetadata(buffer);
    const tree = parquetSchema(meta);
    const columns = tree.children.map((c) => parquetKind(c.element, !c.children.length));
    const names = columns.map((c) => c.name);
    // Every name in the schema, nested ones included, and the file's key-value metadata (pandas' own among it).
    const everyName: string[] = [];
    const walk = (n: typeof tree) => { for (const c of n.children) { everyName.push(c.element.name); walk(c); } };
    walk(tree);
    refuseHeldNames(everyName, (meta.key_value_metadata ?? []).flatMap((kv) => [kv.key, kv.value ?? ""]), forms);
    const texty = columns.filter((c) => c.kind === "utf8" || c.kind === "binary" || c.kind === null);
    if (!texty.length) return { format: "parquet", buffer };
    const read = async (cols: string[]) => (await parquetReadObjects({ file: buffer, columns: cols, utf8: false })) as Record<string, unknown>[];
    // First the columns that can hold a value: when none does, the file is handed over as it is.
    const rows = await read(texty.map((c) => c.name));
    const holds = (c: ParquetColumn): boolean => {
        const cells = rows.map((r) => r[c.name]);
        if (c.kind === "utf8") return anyFaked(cells.map((v) => typeof v === "string" ? v : ""), forms);
        if (c.kind === "binary") return cells.some((v) => v instanceof Uint8Array && fakeSecretBytes(v.slice(), forms) > 0);
        // A column with no Arrow form here, read as text: a value in it refuses the read below.
        const text = JSON.stringify(cells, (_k, v) => typeof v === "bigint" ? String(v) : v instanceof Uint8Array ? new TextDecoder().decode(v) : v);
        return fakeSecretText(text, forms) !== text;
    };
    if (!texty.some(holds)) return { format: "parquet", buffer };
    const odd = columns.find((c) => c.kind === null) as (ParquetColumn & { kind: null }) | undefined;
    if (odd) throw new TableNotFaked(odd.name, odd.what);
    const all = await read(names);
    return { format: "arrow-stream", buffer: await arrowStreamOf(columns as (ParquetColumn & { kind: string })[], all, forms) };
}

/**
 * Decoded Parquet rows as an Arrow IPC stream, with every string faked: each column's `Data` made from typed arrays
 * (`makeData`), never through a builder.
 */
async function arrowStreamOf(columns: (ParquetColumn & { kind: string })[], rows: Record<string, unknown>[], forms: readonly FakedForm[]): Promise<ArrayBuffer> {
    const A = await import("apache-arrow");
    const n = rows.length;
    const enc = new TextEncoder();
    const fields: InstanceType<typeof A.Field>[] = [];
    const children: unknown[] = [];
    for (const c of columns) {
        const cells = rows.map((r) => r[c.name]);
        const valid = new Uint8Array(Math.ceil(n / 8));
        let nulls = 0;
        cells.forEach((v, i) => { if (v == null) nulls++; else valid[i >> 3] |= 1 << (i & 7); });
        const common = { length: n, nullCount: nulls, nullBitmap: nulls ? valid : undefined };
        let type: InstanceType<typeof A.DataType>, data: unknown;
        if (c.kind === "utf8" || c.kind === "binary") {
            const parts = c.kind === "utf8"
                ? fakeStrings(cells.map((v) => typeof v === "string" ? v : ""), forms).map((s) => enc.encode(s))
                : cells.map((v) => { const b = v instanceof Uint8Array ? v.slice() : new Uint8Array(0); fakeSecretBytes(b, forms); return b; });
            const offsets = new Int32Array(n + 1);
            parts.forEach((p, i) => { offsets[i + 1] = offsets[i] + p.length; });
            const bytes = new Uint8Array(offsets[n]);
            parts.forEach((p, i) => bytes.set(p, offsets[i]));
            type = c.kind === "utf8" ? new A.Utf8() : new A.Binary();
            data = A.makeData({ type: type as never, ...common, valueOffsets: offsets, data: bytes });
        } else if (c.kind === "bool") {
            const bits = new Uint8Array(Math.ceil(n / 8));
            cells.forEach((v, i) => { if (v === true) bits[i >> 3] |= 1 << (i & 7); });
            type = new A.Bool();
            data = A.makeData({ type: type as never, ...common, data: bits });
        } else {
            const [T, Arr] = c.kind === "int32" ? [new A.Int32(), Int32Array] : c.kind === "int64" ? [new A.Int64(), BigInt64Array] : c.kind === "float" ? [new A.Float32(), Float32Array] : [new A.Float64(), Float64Array];
            const out = new (Arr as Int32ArrayConstructor)(n) as unknown as { [i: number]: number | bigint };
            cells.forEach((v, i) => { if (v != null) out[i] = c.kind === "int64" ? BigInt(v as bigint) : Number(v); });
            type = T;
            data = A.makeData({ type: type as never, ...common, data: out as never });
        }
        fields.push(new A.Field(c.name, type, c.nullable));
        children.push(data);
    }
    const schema = new A.Schema(fields);
    const struct = A.makeData({ type: new A.Struct(fields), length: n, nullCount: 0, children: children as never });
    const bytes = A.tableToIPC(new A.Table([new A.RecordBatch(schema, struct)]), "stream");
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/**
 * A stored table's bytes made ready for a cell, faked (ruling 133): delimited text in place, Arrow in place, Parquet
 * as it is or as Arrow (see {@link fakeParquet}). Any other format passes as it is: the cell refuses to read it.
 * @param format the stored row's format
 * @param buffer its bytes, which may be changed in place
 * @param forms the session's forms with their fakes
 * @returns what to hand over
 * @throws {TableNotFaked} when a value cannot be faked where it is
 */
export async function fakeStoredTable(format: string, buffer: ArrayBuffer, forms: readonly FakedForm[]): Promise<{ format: string; buffer: ArrayBuffer }> {
    if (format === "csv" || format === "tsv") { fakeSecretBytes(new Uint8Array(buffer), forms); return { format, buffer }; }
    if (format === "arrow-file" || format === "arrow-stream") { await fakeArrow(buffer, forms); return { format, buffer }; }
    if (format === "parquet") return fakeParquet(buffer, forms);
    return { format, buffer };
}
