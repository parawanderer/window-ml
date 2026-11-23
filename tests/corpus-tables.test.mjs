// corpus-tables.test.mjs — the table-work corpus's tables and tasks (examples/corpus/tables.mjs): the bytes each seed
// builds, pinned by hash so the bench and the cell replay build the same tables; which tables a run is sent whole (by
// the runtime's own rule, `sentWhole`); and that every task has one answer, which the reply check finds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { CORPUS_VERSION, FORM_TASKS, INLINE_TABLES, TABLES, TASKS, corpusRight, prices, readings } from "../examples/corpus/tables.mjs";
import { FILE_INLINE_MAX, sentWhole } from "../src/attached-files.ts";

const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const sent = (names) => names.map((name) => ({ name, type: "text/csv", text: TABLES[name]() }));

// --- the bytes ---

test("corpus tables: each table's bytes are pinned, so the bench and the replay build the same file from the same seed", () => {
    // A change here changes every recorded run's replay: bump CORPUS_VERSION with it, and say so to the replay's owner.
    assert.equal(CORPUS_VERSION, 1);
    assert.deepEqual(Object.fromEntries(Object.entries(TABLES).map(([n, f]) => [n, sha(f())])), {
        "orders.csv": "4fdb029b8e97529f",
        "customers.csv": "8feffdd38e61fcdb",
        "products.csv": "093b60618b4772c2",
        "targets.csv": "3d90beb171eb0168",
        "survey.csv": "0d6923e9537c5e00",
        "readings.csv": "d88218b1eadbcc35",
        "roster.csv": "3cd1ab4f95043963",
        "orders-2026-q1.csv": "0d4e2a37fac4357b",
        "orders-2026-q2.csv": "5cb9ebef853feceb",
        "points.csv": "42bb36a4956c78f9",
        "prices.csv": "fe713469b10867d5",
        "orders-sample.csv": "4912f22fe22af6e0",
        "survey-sample.csv": "32e2e409bbc101da",
        "roster-sample.csv": "44a613a1e3747a45",
        "org.csv": "f2795ec26b0f90d6",
    });
});

test("corpus tables: building a table twice gives the same bytes", () => {
    for (const [name, f] of Object.entries(TABLES)) assert.equal(f(), f(), name);
});

// --- what a run is sent whole ---

test("corpus tables: every table outside the inline stratum is over FILE_INLINE_MAX, and every sample under it", () => {
    for (const [name, f] of Object.entries(TABLES)) {
        const n = f().length;
        if (INLINE_TABLES.includes(name)) assert.ok(n <= FILE_INLINE_MAX, `${name} is ${n}`);
        else assert.ok(n > FILE_INLINE_MAX, `${name} is ${n}, so a run would be sent it whole`);
    }
});

test("corpus tasks: by the runtime's own rule, an inline task's files are all sent whole and every other task's none", () => {
    const inline = TASKS.filter((t) => t.stratum === "inline");
    assert.equal(inline.length, 4, "the inline stratum is 4 of the 32");
    for (const t of TASKS) {
        const whole = sentWhole(sent(t.files));
        assert.deepEqual(whole, t.files.map(() => t.stratum === "inline"), t.id);
    }
});

// --- the tasks and their answers ---

test("corpus tasks: 32 tasks with distinct ids, each naming tables that exist, each with one answer", () => {
    assert.equal(TASKS.length, 32);
    assert.equal(new Set(TASKS.map((t) => t.id)).size, 32);
    for (const t of TASKS) {
        for (const f of t.files) assert.ok(TABLES[f], `${t.id}: ${f}`);
        for (const f of t.files) assert.ok(t.prompt.includes(f), `${t.id} names ${f} in its prompt`);
        assert.doesNotMatch(t.prompt, /pandas|python|dataframe/i, `${t.id} leaves the tool to the model`);
        const facts = t.answer(); // throws on a tie for the place asked about
        assert.ok(facts.length > 0, t.id);
    }
});

test("corpus tasks: the z-score count is the same whether the spread is taken with ddof 0 or 1", () => {
    const rows = readings().filter((x) => x.value != null);
    const count = (ddof) => {
        let n = 0;
        for (const s of new Set(rows.map((x) => x.sensor_id))) {
            const v = rows.filter((x) => x.sensor_id === s).map((x) => Number(x.value));
            const m = v.reduce((a, b) => a + b, 0) / v.length;
            const sd = Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - ddof));
            n += v.filter((x) => Math.abs(x - m) / sd > 3).length;
        }
        return n;
    };
    const [want] = TASKS.find((t) => t.id === "stats-zscore-outliers").answer();
    assert.equal(count(0), want.n);
    assert.equal(count(1), want.n);
});

test("corpus tasks: the region revenue answer is what the CSV's own text sums to", () => {
    const [head, ...lines] = TABLES["orders.csv"]().trim().split("\n");
    const cols = head.split(",");
    const at = (c) => cols.indexOf(c);
    const cents = new Map();
    for (const l of lines) {
        const f = l.split(",");
        const [whole, frac] = f[at("unit_price")].split(".");
        cents.set(f[at("region")], (cents.get(f[at("region")]) ?? 0) + Number(f[at("units")]) * (Number(whole) * 100 + Number(frac)));
    }
    const [region, amount] = TASKS.find((t) => t.id === "groupby-region-revenue").answer();
    assert.equal(Math.max(...cents.values()), Math.round(amount.n * 100));
    assert.equal([...cents].find(([, v]) => v === Math.max(...cents.values()))[0], region);
});

test("forms stratum: six tasks apart from the 32, each inviting one unbounded form, tables only at /files, one answer each", () => {
    assert.equal(FORM_TASKS.length, 6);
    assert.equal(new Set([...TASKS, ...FORM_TASKS].map((t) => t.id)).size, 38, "no id shared with the 32");
    for (const t of FORM_TASKS) {
        assert.equal(t.stratum, "forms", t.id);
        assert.ok(["while", "recursion", "class", "generator"].includes(t.invites), t.id);
        for (const f of t.files) assert.ok(TABLES[f] && t.prompt.includes(f), `${t.id}: ${f}`);
        assert.deepEqual(sentWhole(sent(t.files)), t.files.map(() => false), `${t.id}'s tables are read from /files`);
        assert.doesNotMatch(t.prompt, /pandas|python|dataframe|while|recurs|class|generator|yield/i, `${t.id} names no form`);
        assert.ok(t.answer().length > 0, t.id);
    }
});

test("forms stratum: the doubling count is far from its boundary, so float order cannot move it", () => {
    const [weeks] = FORM_TASKS.find((t) => t.id === "forms-double-weeks").answer();
    const close = prices().filter((p) => p.ticker === "KRLN").at(-1).cents / 100;
    assert.ok(close * 1.015 ** (weeks.n - 1) < 10000 * (1 - 1e-6));
    assert.ok(close * 1.015 ** weeks.n > 10000 * (1 + 1e-6));
});

test("corpusRight: a reply stating the facts in its own format is right; a near miss or a missing fact is not", () => {
    const t = TASKS.find((x) => x.id === "groupby-region-revenue");
    const [region, amount] = t.answer();
    const grouped = amount.n.toLocaleString("en-US", { minimumFractionDigits: 2 });
    assert.equal(corpusRight(t, `The **${region.toUpperCase()}** region leads with ${grouped} in revenue.`), true);
    assert.equal(corpusRight(t, `${region}: ${(amount.n + 0.01).toFixed(2)}`), false, "a cent off");
    assert.equal(corpusRight(t, `${amount.n.toFixed(2)}`), false, "no region named");
    const week = TASKS.find((x) => x.id === "datetime-weekly-s2");
    const [w, v] = week.answer();
    assert.equal(corpusRight(week, `Week ending ${w.anyOf[1]}: mean ${v.n.toFixed(2)}`), true, "pandas' W label, the week's Sunday");
    assert.equal(corpusRight(week, `Week of ${w.anyOf[0]}: mean ${v.n.toFixed(2)}`), true, "the week's Monday");
});
