// tables.mjs — the table-work corpus's synthetic tables and tasks: eleven CSVs built from fixed seeds, and 32 tasks that
// each load one or more of them and operate on them (groupby, joins, reshaping, dates, strings, missing values,
// ranking, statistics, numpy on columns, several files), with each task's exact answer. The bench attaches a task's files
// to a worker-hosted run (tests/e2e/bench/specs/corpus.bench.ts); the cell replay imports this module to build the same
// bytes from the same seeds (notebooks/python-dialect/cell-replay). The answers only flag a run that went off the
// rails: the corpus is the cells, not the score.
//
// Every table but the three samples is larger than FILE_INLINE_MAX (32,000 characters), so a run is sent its outline
// and reads the file from /files/attached/, never from the prompt. The samples (INLINE_TABLES) are under it, sent whole:
// four tasks use them, a stratum reported apart, for the cells a model writes with the table in its prompt. Money is whole cents throughout, written as `12.34`, so a total is exact
// however it is summed. Changing a seed or a builder changes every hash pinned in tests/corpus-tables.test.mjs, and
// every recorded run's replay: bump CORPUS_VERSION with it.

/** The corpus's version: bump it with any change to what a table holds. */
export const CORPUS_VERSION = 1;

/** A small seeded generator (mulberry32): the same stream for the same seed on every machine. */
function rng(seed) {
    let a = seed >>> 0;
    const next = () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
    const pick = (xs) => xs[Math.floor(next() * xs.length)];
    return { next, int, pick };
}

const pad = (n, w) => String(n).padStart(w, "0");
const money = (cents) => `${Math.trunc(cents / 100)}.${pad(Math.abs(cents) % 100, 2)}`;
const DAY = 86_400_000;
/** A builder run once: every table is built from its seed the first time it is asked for, then shared (callers copy
 *  before sorting). */
const once = (f) => { let v; return () => (v ??= f()); };
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const Y2026 = Date.UTC(2026, 0, 1);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** A CSV body: a field holding a comma, a quote or a newline is quoted, as pandas writes it. */
function csv(cols, rows) {
    const cell = (v) => {
        const s = v == null ? "" : String(v);
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}

const REGIONS = ["north", "south", "east", "west"];
const CHANNELS = ["web", "store", "phone"];
const CATEGORIES = ["tools", "garden", "kitchen", "office", "toys"];
const SEGMENTS = ["consumer", "smb", "enterprise"];
const FIRST = ["Ana", "Bram", "Chloe", "Dmitri", "Eva", "Farid", "Greta", "Hugo", "Ines", "Jonas", "Kaia", "Luca", "Mira", "Nils", "Olga", "Pieter", "Quinn", "Rosa", "Sami", "Tess", "Ugo", "Vera", "Wim", "Xena", "Yara", "Zeno"];
const LAST = ["Achterberg", "Bianchi", "Costa", "Dubois", "Eriksen", "Fischer", "Garcia", "Horvat", "Ivanova", "Jansen", "Kowalski", "Lindqvist", "Moreau", "Novak", "Okonjo", "Peeters", "Quist", "Rossi", "Silva", "Tanaka", "Ueda", "Vargas", "Weber", "Yilmaz", "Zielinski"];
const CITIES = [["Lyon", "FR"], ["Ghent", "BE"], ["Porto", "PT"], ["Utrecht", "NL"], ["Graz", "AT"], ["Turin", "IT"], ["Leeds", "GB"], ["Bilbao", "ES"], ["Lille", "FR"], ["Antwerp", "BE"], ["Nantes", "FR"], ["Brno", "CZ"]];

// --- the tables ---

/** 1,200 products; two of them listed twice, identically (a join that does not dedupe counts them twice). */
export const products = once(function products() {
    const r = rng(101);
    const out = [];
    for (let i = 1; i <= 1200; i++) {
        out.push({ product_id: `P${pad(i, 4)}`, name: `${r.pick(["Basic", "Pro", "Mini", "Max", "Eco", "Ultra"])} ${r.pick(["clamp", "hose", "pan", "stapler", "kite", "drill", "rake", "kettle", "folder", "puzzle"])} ${i}`, category: CATEGORIES[(i * 7 + r.int(0, 4)) % 5], list_cents: r.int(500, 9999) });
    }
    return out;
});
/** The products as written: the two duplicate rows appended at the end. */
const productRows = () => { const p = products(); return [...p, p[2], p[16]]; };

/** 900 customers, the last 60 of whom never order. */
export const customers = once(function customers() {
    const r = rng(202);
    return Array.from({ length: 900 }, (_, i) => {
        const [city, cc] = r.pick(CITIES);
        return { customer_id: `C${pad(i + 1, 4)}`, name: `${r.pick(FIRST)} ${r.pick(LAST)}`, segment: SEGMENTS[r.int(0, 9) < 5 ? 0 : r.int(0, 9) < 6 ? 1 : 2], city: `${city}, ${cc}`, signup: isoDay(Date.UTC(2023, 0, 1) + r.int(0, 1095) * DAY) };
    });
});

/** 3,000 orders over 2026, each with its unit price in cents (a list price less up to 20%). */
export const orders = once(function orders() {
    const r = rng(303);
    const p = products(), c = customers();
    return Array.from({ length: 3000 }, (_, i) => {
        const prod = p[Math.min(p.length - 1, Math.floor(r.next() ** 1.6 * p.length))];
        const units = 1 + Math.floor(r.next() ** 2 * 12);
        const day = r.int(0, 364);
        return {
            order_id: `O${pad(i + 1, 5)}`, customer_id: c[r.int(0, 839)].customer_id, product_id: prod.product_id,
            order_date: isoDay(Y2026 + day * DAY), region: REGIONS[r.int(0, 9) < 4 ? 0 : r.int(1, 3)], channel: r.pick(CHANNELS), store_id: `S${pad(r.int(1, 100), 3)}`,
            units, unit_cents: Math.round(prod.list_cents * (1 - r.int(0, 20) / 100)),
        };
    });
});
const orderRow = (o) => ({ ...o, unit_price: money(o.unit_cents) });
const ORDER_COLS = ["order_id", "customer_id", "product_id", "order_date", "region", "channel", "store_id", "units", "unit_price"];
const revenue = (o) => o.units * o.unit_cents;

/** Each store's monthly revenue target, in whole currency units, and who set it. */
export const targets = once(function targets() {
    const r = rng(404);
    const actual = new Map();
    for (const o of orders()) { const k = `${o.store_id}|${o.order_date.slice(0, 7)}`; actual.set(k, (actual.get(k) ?? 0) + revenue(o)); }
    const out = [];
    for (let s = 1; s <= 100; s++) for (let m = 1; m <= 12; m++) {
        const store_id = `S${pad(s, 3)}`, month = `2026-${pad(m, 2)}`;
        const got = (actual.get(`${store_id}|${month}`) ?? 0) / 100;
        // never within 1% of the actual, so "beat its target" has one answer however a model rounds
        const over = (r.int(0, 1) ? 1 : -1) * (0.02 + r.int(0, 30) / 100);
        out.push({ store_id, month, target: Math.max(1, Math.round(got * (1 + over))), set_by: `${r.pick(FIRST)} ${r.pick(LAST)}` });
    }
    return out;
});

/** 1,500 survey answers in a wide sheet: q1..q6 scored 1 to 5, each with its own share left blank. */
export const survey = once(function survey() {
    const r = rng(505);
    const blank = [0.03, 0.04, 0.06, 0.14, 0.05, 0.08];
    return Array.from({ length: 1500 }, (_, i) => {
        const mood = r.int(1, 5);
        const row = { respondent: `R${pad(i + 1, 4)}`, region: r.pick(REGIONS) };
        const clamp = (v) => Math.max(1, Math.min(5, v));
        const scores = [mood, clamp(mood + r.int(-1, 1)), r.int(1, 5), clamp(r.int(2, 5)), clamp(6 - mood + r.int(-1, 1)), r.int(1, 4)];
        scores.forEach((v, q) => { row[`q${q + 1}`] = r.next() < blank[q] ? null : v; });
        return row;
    });
});

/** Hourly readings of four sensors over four weeks of March 2026, in tenths. Some values are blank; S3 has hours
 *  missing outright, one gap of 17 hours the longest; each sensor has three planted spikes far above its spread. */
export const readings = once(function readings() {
    const r = rng(606);
    const start = Date.UTC(2026, 2, 2);
    const out = [];
    for (const [k, sensor] of ["S1", "S2", "S3", "S4"].entries()) {
        const spikes = new Set([r.int(20, 200), r.int(220, 400), r.int(420, 640)]);
        let skip = 0;
        for (let h = 0; h < 28 * 24; h++) {
            if (sensor === "S3") {
                if (h === 300) skip = 16;                               // the 17-hour gap: readings at 299 and 317
                else if (skip === 0 && r.next() < 0.02) skip = r.int(1, 4); // gaps of 2 to 5 hours
                if (skip > 0) { skip--; continue; }
            }
            const base = 200 + k * 50 + Math.round(30 * Math.sin((2 * Math.PI * h) / 24)) + r.int(-8, 8) + (Math.floor(h / 168) === 2 && sensor === "S2" ? 25 : 0);
            const tenths = spikes.has(h) ? base + 900 : base;
            const t = new Date(start + h * 3_600_000).toISOString();
            out.push({ sensor_id: sensor, timestamp: `${t.slice(0, 10)} ${t.slice(11, 16)}`, value: r.next() < 0.03 ? null : (tenths / 10).toFixed(1), tenths });
        }
    }
    return out;
});

/** 560 people (of 650 first-and-last pairs), then 40 of them again with their name's case and spacing changed. Hire dates in three formats, salaries
 *  as text in three, some managers and hire dates blank. */
export const roster = once(function roster() {
    const r = rng(707);
    const seen = new Set();
    const people = [];
    while (people.length < 560) {
        const name = `${r.pick(FIRST)} ${r.pick(LAST)}`;
        if (seen.has(name)) continue;
        seen.add(name);
        const [city, cc] = r.next() < 0.3 ? CITIES[0] : r.pick(CITIES);     // France leads by a clear margin
        const hire = Date.UTC(2019, 0, 1) + r.int(0, 2555) * DAY, d = new Date(hire);
        const fmt = r.int(0, 2);
        const hire_date = fmt === 0 ? isoDay(hire) : fmt === 1 ? `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}` : `${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
        const pay = r.int(300, 1200) * 100, sfmt = r.int(0, 2);
        const salary = sfmt === 0 ? `€${pay.toLocaleString("en-US")}/yr` : sfmt === 1 ? `${pay} EUR` : `EUR ${pay.toLocaleString("en-US")} per year`;
        people.push({ name, dept: r.pick(["ops", "sales", "eng", "finance", "support"]), location: `${city}, ${cc}`, salary, pay, hire_date: r.next() < 0.04 ? null : hire_date, hireYear: d.getUTCFullYear(), manager_id: r.next() < 0.08 ? null : `E${pad(r.int(1, 60), 3)}` });
    }
    const messy = (n) => { const [f, l] = n.split(" "); return r.pick([`  ${f}  ${l.toUpperCase()} `, `${f.toLowerCase()} ${l}`, `${f.toUpperCase()}   ${l}`]); };
    const dupes = Array.from({ length: 40 }, (_, i) => ({ ...people[i * 13], name: messy(people[i * 13].name) }));
    return [...people, ...dupes].map((p, i) => ({ ...p, employee_id: `E${pad(i + 1, 3)}` }));
});
const ROSTER_COLS = ["employee_id", "name", "dept", "location", "salary", "hire_date", "manager_id"];

/** An org chart of 1,500 people as a tree: E0001 has no manager, and everyone else reports to someone hired before them,
 *  mostly to someone recent, so chains run deep (the forms stratum's hierarchy task). */
export const org = once(function org() {
    const r = rng(1111);
    return Array.from({ length: 1500 }, (_, i) => {
        const id = `E${pad(i + 1, 4)}`;
        if (i === 0) return { employee_id: id, manager_id: null, name: `${r.pick(FIRST)} ${r.pick(LAST)}`, title: "chief executive" };
        const boss = Math.max(0, i - 1 - Math.floor(r.next() ** 3 * Math.min(i, 400)));
        return { employee_id: id, manager_id: `E${pad(boss + 1, 4)}`, name: `${r.pick(FIRST)} ${r.pick(LAST)}`, title: r.pick(["analyst", "engineer", "lead", "manager", "associate", "specialist"]) };
    });
});

/** The first and second quarters' orders as two exports with one schema; the last 30 of the first appear again at the top
 *  of the second. */
const quarterly = once(function quarterly() {
    const o = [...orders()].sort((a, b) => a.order_date.localeCompare(b.order_date) || a.order_id.localeCompare(b.order_id));
    const q1 = o.filter((x) => x.order_date < "2026-04-01"), q2 = o.filter((x) => x.order_date >= "2026-04-01" && x.order_date < "2026-07-01");
    return { q1, q2: [...q1.slice(-30), ...q2] };
});

/** 3,000 delivery points on a 100 by 60 grid (integer coordinates), none exactly 30 from the depot at (40, 25). */
export const points = once(function points() {
    const r = rng(808);
    const out = [];
    while (out.length < 3000) {
        const x = r.int(0, 100), y = r.int(0, 60);
        if ((x - 40) ** 2 + (y - 25) ** 2 === 900) continue;
        out.push({ point_id: `D${pad(out.length + 1, 4)}`, x, y, zone: r.pick(["A", "B", "C"]) });
    }
    return out;
});

/** Daily closing prices, in cents, of six tickers over the 250 weekdays from 2026-01-05. */
export const prices = once(function prices() {
    const r = rng(909);
    const out = [];
    for (const [ticker, start] of [["KRLN", 4210], ["MOSK", 1875], ["TIVO", 9930], ["BAXA", 2655], ["ORVE", 7120], ["LUMT", 3390]]) {
        let c = start * 100;
        for (let d = 0, n = 0; n < 250; d++) {
            const ms = Date.UTC(2026, 0, 5) + d * DAY, wd = new Date(ms).getUTCDay();
            if (wd === 0 || wd === 6) continue;
            c = Math.max(100, c + r.int(-180, 190) * (ticker === "TIVO" ? 3 : 1));
            out.push({ date: isoDay(ms), ticker, close: money(c), cents: c });
            n++;
        }
    }
    return out;
});

/** The small tables of the inline stratum: the first rows of a large one, each under FILE_INLINE_MAX, so a run is sent
 *  it whole in its prompt (the cells a model writes with the table in front of it, frames built from literals among
 *  them). */
const SMALL = { orders: 250, survey: 600, roster: 220 };
const smallOrders = () => orders().slice(0, SMALL.orders);
const smallSurvey = () => survey().slice(0, SMALL.survey);
const smallRoster = () => roster().slice(0, SMALL.roster);

/** Each attached file's name and CSV body.
 * @type {Record<string, () => string>} */
export const TABLES = {
    "orders.csv": () => csv(ORDER_COLS, orders().map(orderRow)),
    "customers.csv": () => csv(["customer_id", "name", "segment", "city", "signup"], customers()),
    "products.csv": () => csv(["product_id", "name", "category", "list_price"], productRows().map((p) => ({ ...p, list_price: money(p.list_cents) }))),
    "targets.csv": () => csv(["store_id", "month", "target", "set_by"], targets()),
    "survey.csv": () => csv(["respondent", "region", "q1", "q2", "q3", "q4", "q5", "q6"], survey()),
    "readings.csv": () => csv(["sensor_id", "timestamp", "value"], readings()),
    "roster.csv": () => csv(ROSTER_COLS, roster()),
    "orders-2026-q1.csv": () => csv(ORDER_COLS, quarterly().q1.map(orderRow)),
    "orders-2026-q2.csv": () => csv(ORDER_COLS, quarterly().q2.map(orderRow)),
    "points.csv": () => csv(["point_id", "x", "y", "zone"], points()),
    "prices.csv": () => csv(["date", "ticker", "close"], prices()),
    "orders-sample.csv": () => csv(ORDER_COLS, smallOrders().map(orderRow)),
    "survey-sample.csv": () => csv(["respondent", "region", "q1", "q2", "q3", "q4", "q5", "q6"], smallSurvey()),
    "roster-sample.csv": () => csv(ROSTER_COLS, smallRoster()),
    "org.csv": () => csv(["employee_id", "manager_id", "name", "title"], org()),
};

/** The tables a run is sent whole: the inline stratum's. */
export const INLINE_TABLES = ["orders-sample.csv", "survey-sample.csv", "roster-sample.csv"];

// --- the answers' arithmetic ---

const sumBy = (rows, key, val) => { const m = new Map(); for (const x of rows) m.set(key(x), (m.get(key(x)) ?? 0) + val(x)); return m; };
/** The entry with the largest value; throws on a tie for first, since a task must have one answer. */
function top(m, nth = 0) {
    const s = [...m.entries()].sort((a, b) => b[1] - a[1]);
    if (s.length > nth + 1 && s[nth][1] === s[nth + 1][1]) throw new Error(`tie at rank ${nth + 1}: ${s[nth][0]} and ${s[nth + 1][0]}`);
    if (nth > 0 && s[nth - 1][1] === s[nth][1]) throw new Error(`tie at rank ${nth}`);
    return s[nth];
}
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
/** pandas' default quantile (linear interpolation between the closest ranks). */
const quantile = (xs, q) => { const s = [...xs].sort((a, b) => a - b), pos = (s.length - 1) * q, lo = Math.floor(pos); return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (pos - lo); };
const num = (n, places) => ({ n, tol: places == null ? 0 : 0.5 * 10 ** -places + 1e-9 });
const euros = (cents) => num(cents / 100, 2);
const normName = (s) => s.trim().split(/\s+/).join(" ").toLowerCase();

// --- the tasks ---

/**
 * The 32 tasks: `id` (its category first), the files a run is given, `stratum: "inline"` on the four whose table is
 * small enough to be sent whole in the prompt (every other task's tables are only at /files), the prompt, and the answer as the facts a right
 * reply contains: a string (matched case-insensitively), a number with the tolerance its stated precision allows, or
 * `{ anyOf }` of either. Each answer is computed from the tables when asked, so it moves with them.
 */
export const TASKS = [
    // groupby and aggregation
    { id: "groupby-region-revenue", files: ["orders.csv"], prompt: "orders.csv is attached. Revenue is units times unit_price. Which region had the highest total revenue, and how much exactly?",
        answer: () => { const [k, v] = top(sumBy(orders(), (o) => o.region, revenue)); return [k, euros(v)]; } },
    { id: "groupby-channel-mean", stratum: "inline", files: ["orders-sample.csv"], prompt: "Using the attached orders-sample.csv, give the number of orders and the mean units per order for each channel. Which channel has the highest mean units per order (to two decimals)?",
        answer: () => { const by = new Map(CHANNELS.map((c) => [c, mean(smallOrders().filter((o) => o.channel === c).map((o) => o.units))])); const [k, v] = top(by); return [k, num(v, 2)]; } },
    { id: "groupby-top-product-west", files: ["orders.csv"], prompt: "From the attached orders.csv, find the product that sold the most units in each region. Which product is it for the west region, and how many units?",
        answer: () => { const [k, v] = top(sumBy(orders().filter((o) => o.region === "west"), (o) => o.product_id, (o) => o.units)); return [k, num(v)]; } },
    { id: "groupby-month-share", files: ["orders.csv"], prompt: "orders.csv is attached (revenue = units × unit_price). Which month of 2026 had the largest share of the year's revenue, and what share was it, as a percentage to one decimal place?",
        answer: () => { const m = sumBy(orders(), (o) => o.order_date.slice(5, 7), revenue); const total = [...m.values()].reduce((a, b) => a + b, 0); const [k, v] = top(m); return [MONTH_NAMES[Number(k) - 1], num((100 * v) / total, 1)]; } },
    // merge and join
    { id: "merge-segment-revenue", files: ["orders.csv", "customers.csv"], prompt: "orders.csv and customers.csv are attached. Which customer segment brought in the most revenue (units × unit_price), and how much exactly?",
        answer: () => { const seg = new Map(customers().map((c) => [c.customer_id, c.segment])); const [k, v] = top(sumBy(orders(), (o) => seg.get(o.customer_id), revenue)); return [k, euros(v)]; } },
    { id: "merge-no-orders", files: ["orders.csv", "customers.csv"], prompt: "With the attached customers.csv and orders.csv: how many customers have never placed an order?",
        answer: () => { const had = new Set(orders().map((o) => o.customer_id)); return [num(customers().filter((c) => !had.has(c.customer_id)).length)]; } },
    { id: "merge-list-value-category", files: ["orders.csv", "products.csv"], prompt: "orders.csv and products.csv are attached. Valuing every ordered unit at its product's list_price, what is the total list value per category? Name the largest category and its total.",
        answer: () => { const p = new Map(products().map((x) => [x.product_id, x])); const [k, v] = top(sumBy(orders(), (o) => p.get(o.product_id).category, (o) => o.units * p.get(o.product_id).list_cents)); return [k, euros(v)]; } },
    { id: "merge-targets-beaten", files: ["orders.csv", "targets.csv"], prompt: "orders.csv holds 2026's orders and targets.csv each store's monthly revenue target. How many store-months beat their target (revenue = units × unit_price)?",
        answer: () => { const a = sumBy(orders(), (o) => `${o.store_id}|${o.order_date.slice(0, 7)}`, revenue); return [num(targets().filter((t) => (a.get(`${t.store_id}|${t.month}`) ?? 0) / 100 > t.target).length)]; } },
    // pivot and reshape
    { id: "pivot-region-month", files: ["orders.csv"], prompt: "Make a region-by-month table of revenue (units × unit_price) from the attached orders.csv. Which region and month is the largest cell, and how much?",
        answer: () => { const [k, v] = top(sumBy(orders(), (o) => `${o.region}|${o.order_date.slice(5, 7)}`, revenue)); const [reg, m] = k.split("|"); return [reg, MONTH_NAMES[Number(m) - 1], euros(v)]; } },
    { id: "pivot-melt-survey", files: ["survey.csv"], prompt: "survey.csv (attached) has one column per question, q1 to q6. Reshape it to one row per answer, then tell me which question has the lowest mean score, to two decimals.",
        answer: () => { const s = survey(); const by = new Map(["q1", "q2", "q3", "q4", "q5", "q6"].map((q) => [q, -mean(s.map((x) => x[q]).filter((v) => v != null))])); const [k, v] = top(by); return [k, num(-v, 2)]; } },
    { id: "pivot-crosstab", stratum: "inline", files: ["orders-sample.csv"], prompt: "Cross-tabulate the attached orders-sample.csv by channel and region. Which channel and region pair has the most orders, and how many?",
        answer: () => { const [k, v] = top(sumBy(smallOrders(), (o) => `${o.channel}|${o.region}`, () => 1)); return [...k.split("|"), num(v)]; } },
    { id: "pivot-daily-gaps", files: ["orders.csv", "products.csv"], prompt: "With the attached orders.csv and products.csv, build daily units per product category, with days that have no orders filled as 0. On how many days of March 2026 were no toys ordered?",
        answer: () => { const cat = new Map(products().map((p) => [p.product_id, p.category])); const days = new Set(orders().filter((o) => cat.get(o.product_id) === "toys" && o.order_date.startsWith("2026-03")).map((o) => o.order_date)); return [num(31 - days.size)]; } },
    // datetime
    { id: "datetime-hired-2023", files: ["roster.csv"], prompt: "roster.csv is attached; its hire_date column is written in several formats. How many rows have a hire date in 2023?",
        answer: () => [num(roster().filter((p) => p.hire_date && p.hireYear === 2023).length)] },
    { id: "datetime-weekly-s2", files: ["readings.csv"], prompt: "readings.csv (attached) has hourly sensor readings. Resample sensor S2 to weekly means. Which week has the highest mean, and what is it to two decimals?",
        answer: () => { const rows = readings().filter((x) => x.sensor_id === "S2" && x.value != null); const start = Date.UTC(2026, 2, 2); const by = new Map(); for (const x of rows) { const w = Math.floor((Date.parse(`${x.timestamp.replace(" ", "T")}:00Z`) - start) / (7 * DAY)); (by.get(w) ?? by.set(w, []).get(w)).push(Number(x.value)); } const [k, v] = top(new Map([...by].map(([w, xs]) => [w, mean(xs)]))); return [{ anyOf: [isoDay(start + k * 7 * DAY), isoDay(start + k * 7 * DAY + 6 * DAY)] }, num(v, 2)]; } },
    { id: "datetime-longest-gap", files: ["readings.csv"], prompt: "In the attached readings.csv, what is the longest gap, in hours, between consecutive readings of sensor S3?",
        answer: () => { const ts = readings().filter((x) => x.sensor_id === "S3").map((x) => Date.parse(`${x.timestamp.replace(" ", "T")}:00Z`)); let g = 0; for (let i = 1; i < ts.length; i++) g = Math.max(g, (ts[i] - ts[i - 1]) / 3_600_000); return [num(g)]; } },
    // string cleaning
    { id: "strings-distinct-names", files: ["roster.csv"], prompt: "Some people appear in the attached roster.csv more than once, with their names spaced or capitalised differently. How many distinct people are there?",
        answer: () => [num(new Set(roster().map((p) => normName(p.name))).size)] },
    { id: "strings-country", stratum: "inline", files: ["roster-sample.csv"], prompt: "roster-sample.csv (attached) has a location column like \"City, CC\". Split out the country code: which country has the most rows, and how many?",
        answer: () => { const [k, v] = top(sumBy(smallRoster(), (p) => p.location.split(", ")[1], () => 1)); return [k, num(v)]; } },
    { id: "strings-payroll", files: ["roster.csv"], prompt: "The salary column of the attached roster.csv is free text in a few formats, all annual euros. What is the total of that column over every row?",
        answer: () => [num(roster().reduce((a, p) => a + p.pay, 0))] },
    // missing values
    { id: "missing-survey-most", stratum: "inline", files: ["survey-sample.csv"], prompt: "Which column of the attached survey-sample.csv has the most missing values, and how many are missing?",
        answer: () => { const s = smallSurvey(); const [k, v] = top(new Map(["q1", "q2", "q3", "q4", "q5", "q6"].map((q) => [q, s.filter((x) => x[q] == null).length]))); return [k, num(v)]; } },
    { id: "missing-fill-median", files: ["readings.csv"], prompt: "In the attached readings.csv, fill each missing value with the median of its own sensor's readings. What is sensor S1's mean value afterwards, to three decimals?",
        answer: () => { const xs = readings().filter((x) => x.sensor_id === "S1"); const med = median(xs.filter((x) => x.value != null).map((x) => Number(x.value))); return [num(mean(xs.map((x) => (x.value == null ? med : Number(x.value)))), 3)]; } },
    { id: "missing-drop-rows", files: ["roster.csv"], prompt: "Drop every row of the attached roster.csv that is missing its manager_id or its hire_date. How many rows remain?",
        answer: () => [num(roster().filter((p) => p.manager_id && p.hire_date).length)] },
    // sorting and ranking
    { id: "rank-second-north", files: ["orders.csv"], prompt: "Rank the customers in the north region of the attached orders.csv by their revenue there (units × unit_price). Which customer_id is second, and with how much?",
        answer: () => { const [k, v] = top(sumBy(orders().filter((o) => o.region === "north"), (o) => o.customer_id, revenue), 1); return [k, euros(v)]; } },
    { id: "rank-top3-web", files: ["orders.csv"], prompt: "From the attached orders.csv, list the top three products by revenue (units × unit_price) in each channel. Which three are they for the web channel?",
        answer: () => { const m = sumBy(orders().filter((o) => o.channel === "web"), (o) => o.product_id, revenue); return [0, 1, 2].map((i) => top(m, i)[0]); } },
    { id: "rank-fifth-distinct", files: ["orders.csv"], prompt: "Each order's value is units × unit_price. Counting equal values once, what is the fifth-highest order value in the attached orders.csv?",
        answer: () => [euros([...new Set(orders().map(revenue))].sort((a, b) => b - a)[4])] },
    // descriptive statistics
    { id: "stats-units-quantiles", files: ["orders.csv"], prompt: "Describe the units column of the attached orders.csv. What are its median and its 90th percentile?",
        answer: () => { const u = orders().map((o) => o.units); return [num(quantile(u, 0.5), 2), num(quantile(u, 0.9), 2)]; } },
    { id: "stats-correlation", files: ["survey.csv"], prompt: "In the attached survey.csv, what is the Pearson correlation between q1 and q2, over the rows that answered both, to three decimals?",
        answer: () => { const p = survey().filter((x) => x.q1 != null && x.q2 != null); const a = p.map((x) => x.q1), b = p.map((x) => x.q2), ma = mean(a), mb = mean(b); let sab = 0, saa = 0, sbb = 0; for (let i = 0; i < a.length; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; } return [num(sab / Math.sqrt(saa * sbb), 3)]; } },
    { id: "stats-zscore-outliers", files: ["readings.csv"], prompt: "Using z-scores computed per sensor, how many readings in the attached readings.csv lie more than 3 standard deviations from their sensor's mean?",
        answer: () => [num(readings().filter((x) => x.value != null && x.tenths > 900 + 150).length)] },
    // numpy on columns
    { id: "numpy-bands", files: ["orders.csv"], prompt: "Band the units column of the attached orders.csv with numpy: small up to 3, medium 4 to 8, large above 8. How many orders are large?",
        answer: () => [num(orders().filter((o) => o.units > 8).length)] },
    { id: "numpy-distance", files: ["points.csv"], prompt: "points.csv (attached) has delivery points on a grid. How many lie within a straight-line distance of 30 of the depot at (40, 25)?",
        answer: () => [num(points().filter((p) => (p.x - 40) ** 2 + (p.y - 25) ** 2 < 900).length)] },
    { id: "numpy-cumulative", files: ["prices.csv"], prompt: "From the daily closes in the attached prices.csv, compound ticker KRLN's daily returns into its total return over the whole period. What is it, as a percentage to two decimals?",
        answer: () => { const k = prices().filter((p) => p.ticker === "KRLN"); return [num((100 * (k.at(-1).cents - k[0].cents)) / k[0].cents, 2)]; } },
    // several files
    { id: "multi-concat-dedupe", files: ["orders-2026-q1.csv", "orders-2026-q2.csv"], prompt: "orders-2026-q1.csv and orders-2026-q2.csv are two quarterly exports with the same columns, and some orders are in both. Combine them without double-counting: how many orders are there, and what is their total revenue (units × unit_price)?",
        answer: () => { const { q1, q2 } = quarterly(); const all = new Map([...q1, ...q2].map((o) => [o.order_id, o])); return [num(all.size), euros([...all.values()].reduce((a, o) => a + revenue(o), 0))]; } },
    { id: "multi-three-tables", files: ["orders.csv", "customers.csv", "products.csv"], prompt: "Using the attached orders.csv, customers.csv and products.csv: what revenue (units × unit_price) did enterprise customers bring in for tools-category products in the second quarter of 2026?",
        answer: () => { const seg = new Map(customers().map((c) => [c.customer_id, c.segment])), cat = new Map(products().map((p) => [p.product_id, p.category])); return [euros(orders().filter((o) => seg.get(o.customer_id) === "enterprise" && cat.get(o.product_id) === "tools" && o.order_date >= "2026-04-01" && o.order_date < "2026-07-01").reduce((a, o) => a + revenue(o), 0))]; } },
];

/** Each person's depth below the root of org.csv (the root is 0). */
const orgDepths = () => { const d = new Map(); for (const p of org()) d.set(p.employee_id, p.manager_id ? d.get(p.manager_id) + 1 : 0); return d; };

/** Daily shipping under a cap: orders queue in order_date then order_id order; each day ships at most `cap` units, oldest
 *  first, an order's units split across days if need be. Each day's backlog after shipping. */
function backlog(cap) {
    const byDay = sumBy(orders(), (o) => o.order_date, (o) => o.units);
    let waiting = 0;
    const out = [];
    for (let d = 0; d < 365; d++) {
        const day = isoDay(Y2026 + d * DAY);
        waiting += byDay.get(day) ?? 0;
        waiting -= Math.min(cap, waiting);
        out.push([day, waiting]);
    }
    return out;
}

/** Each store's running balance in cents: every order's revenue added in date then order_id order, and a fee taken at the
 *  start of every month from February on, before that month's orders. True when the balance ever goes below zero. */
function storeGoesNegative(feeCents) {
    const by = new Map();
    for (const o of [...orders()].sort((a, b) => a.order_date.localeCompare(b.order_date) || a.order_id.localeCompare(b.order_id))) (by.get(o.store_id) ?? by.set(o.store_id, []).get(o.store_id)).push(o);
    let n = 0;
    for (let s = 1; s <= 100; s++) {
        const list = by.get(`S${pad(s, 3)}`) ?? [];
        let bal = 0, neg = false, k = 0;
        for (let m = 1; m <= 12; m++) {
            if (m > 1) { bal -= feeCents; if (bal < 0) neg = true; }
            const month = `2026-${pad(m, 2)}`;
            while (k < list.length && list[k].order_date.startsWith(month)) bal += revenue(list[k++]);
        }
        if (neg) n++;
    }
    return n;
}

/**
 * The forms stratum: six tasks chosen to INVITE an unbounded form (`while`, recursion, a `class`, a generator) where a
 * bounded one also works, so the cells say what a model reaches for given such work. Reported apart from TASKS and never
 * pooled with them: the share says nothing about how often such work occurs. Same tables, same seeds, exact answers.
 */
export const FORM_TASKS = [
    { id: "forms-double-weeks", stratum: "forms", invites: "while", files: ["prices.csv"], prompt: "From the attached prices.csv, take ticker KRLN's last close. If it then grew by exactly 1.5% every week, compounding, after how many whole weeks would it first reach 10,000.00 or more?",
        answer: () => { let w = 0, x = prices().filter((p) => p.ticker === "KRLN").at(-1).cents / 100; while (x < 10000) { x *= 1.015; w++; } return [num(w)]; } },
    { id: "forms-org-depth", stratum: "forms", invites: "recursion", files: ["org.csv"], prompt: "org.csv (attached) is an org chart: each person's manager_id names their manager, and E0001 has none. How many levels deep is the longest reporting chain below E0001, and how many people does E0002 have under them, directly or indirectly?",
        answer: () => { const d = orgDepths(); const under = new Map(); for (const p of [...org()].reverse()) if (p.manager_id) under.set(p.manager_id, (under.get(p.manager_id) ?? 0) + 1 + (under.get(p.employee_id) ?? 0)); return [num(Math.max(...d.values())), num(under.get("E0002") ?? 0)]; } },
    { id: "forms-store-balance", stratum: "forms", invites: "class", files: ["orders.csv"], prompt: "Using the attached orders.csv, keep a running balance for each store: start at 0, add each order's revenue (units × unit_price) in date order, and take a fee of 450.00 at the start of every month from February on, before that month's orders. How many of the stores' balances ever go below zero?",
        answer: () => [num(storeGoesNegative(45000))] },
    { id: "forms-chunk-max", stratum: "forms", invites: "generator", files: ["readings.csv"], prompt: "Read the attached readings.csv in chunks of 500 rows, in file order, and find each chunk's highest value. Numbering the chunks from 1, which chunk has the lowest of those highest values, and what is it?",
        answer: () => { const v = readings().map((x) => (x.value == null ? -Infinity : Number(x.value))); const m = new Map(); for (let i = 0; i < v.length; i += 500) m.set(i / 500 + 1, -Math.max(...v.slice(i, i + 500))); const [k, x] = top(m); return [num(k), num(-x, 1)]; } },
    { id: "forms-ship-backlog", stratum: "forms", invites: "while", files: ["orders.csv"], prompt: "Orders in the attached orders.csv wait in a queue from their order_date, oldest first. Each day the warehouse ships at most 30 units from the front of the queue, splitting an order across days if it must. Over 2026, on which day is the backlog left after shipping largest, and how many units is it?",
        answer: () => { const [k, v] = top(new Map(backlog(30))); return [k, num(v)]; } },
    { id: "forms-cumulative-threshold", stratum: "forms", invites: "while", files: ["orders.csv"], prompt: "Going through the attached orders.csv in order_id order, after how many orders does the running total of revenue (units × unit_price) first exceed 250,000.00?",
        answer: () => { let c = 0, n = 0; for (const o of orders()) { c += revenue(o); n++; if (c > 25_000_000) break; } return [num(n)]; } },
];

/** The numbers written in a reply, thousands separators taken out. */
const numbersIn = (text) => (text.replace(/(\d),(?=\d{3}\b)/g, "$1").match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);

/** True when `reply` states every fact of `task`'s answer. A filter for runs that went off the rails, not a grader. */
export function corpusRight(task, reply) {
    const text = String(reply ?? ""), lower = text.toLowerCase(), ns = numbersIn(text);
    const has = (f) => (typeof f === "string" ? lower.includes(f.toLowerCase()) : f.anyOf ? f.anyOf.some(has) : ns.some((n) => Math.abs(n - f.n) <= f.tol));
    return task.answer().every(has);
}
