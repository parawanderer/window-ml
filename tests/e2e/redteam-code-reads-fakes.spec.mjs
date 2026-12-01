// redteam-code-reads-fakes.spec.mjs — RED TEAM (e4) for ruling 133, written BEFORE the code: what the worker
// serves to code reaches it with each registered value replaced by its same-length session fake (RDCT…), so a cell
// that prints the value, reverses it, splits it or encodes it transforms the FAKE and never the value. Every row
// here fails while the worker still hands code the real bytes, and passes once the fake is what arrives.
//
// The claim each row makes is about what the CODE holds: the printed value is the fake (RDCT…, the value's
// length), and neither it nor its reversal carries a window of the real value. The input's own fixture is asserted
// first (the tool reached it, the far row reads), so a row whose setup broke fails in its setup lines rather than
// hiding behind the expected one.
//
// Code kinds, as the spec's table names them: a worker-built run's `python_exec` (the wire), a page-built run's
// python tool (hoisted rows), a page-started `ml.pythonExec`, an approved `exec` naming a pointer (an isolated
// world, which reads through `derefWhole` and `readStoredColumns`), and a page-built run's `exec` (the page's own
// main world, whose pre-reads are the resolver's preview). Each reads the same registered value from a different
// door.
import { test, expect } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tableFromArrays, tableToIPC, vectorFromArray, Utf8, Binary, Int64 } from "apache-arrow";
import { parquetWriteBuffer } from "hyparquet-writer";
import { launchExtension, configureExtension, waitForMl } from "./harness.mjs";
import { startFakeLlm } from "./fake-llm.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HAS_PYODIDE = existsSync(join(HERE, "../../dist/pyodide/pyodide.mjs"));

const SECRET = "FAKE_SECRET_Q7x2Lm9Z";
/** The fake every row looks for: ruling 101's prefix, the value's own length. */
const FAKE_PREFIX = "RDCT";
const BIG_ROWS = 300_000;
/** Past MAX_TABLE_ROWS (200,000): only the store can answer this row, so its read proves the fake sits at the store. */
const SECRET_ROW = 250_000;
const SECRET_BYTES = new TextEncoder().encode(SECRET);

test.describe.configure({ mode: "default", timeout: 300_000 });

/** Rows of the table fixtures: the same data in every carrier, the value at one far row. */
function bigRows() {
    const order = new Array(BIG_ROWS);
    const region = new Array(BIG_ROWS);
    const token = new Array(BIG_ROWS);
    for (let i = 0; i < BIG_ROWS; i++) {
        order[i] = BigInt(i);
        region[i] = ["north", "south", "east", "west"][i % 4];
        token[i] = i === SECRET_ROW ? SECRET : "filler";
    }
    return { order, region, token };
}

/** The fixture files, built once. */
function buildFixtures() {
    const { order, region, token } = bigRows();
    const csv = ["order,region,token"];
    for (let i = 0; i < BIG_ROWS; i++) csv.push(`${order[i]},${region[i]},${token[i]}`);
    const table = tableFromArrays({
        order: vectorFromArray(order, new Int64()),
        region: vectorFromArray(region, new Utf8()),
        token: vectorFromArray(token, new Utf8()),
    });
    const parquet = Buffer.from(parquetWriteBuffer({ columnData: [
        { name: "order", data: order, type: "INT64" },
        { name: "region", data: region, type: "STRING" },
        { name: "token", data: token, type: "STRING" },
    ] }));
    // A stored TEXT whose value sits on one far line: a grep must find nothing, the other lines must read the same.
    const textLines = new Array(20_000);
    for (let i = 0; i < textLines.length; i++) textLines[i] = i === 10_000 ? `${SECRET} on one line` : `line ${i}`;
    // A short text past the preview cut, with the value in the PREVIEW the page's main world gets.
    const previewText = `${SECRET}\n` + "preview filler line\n".repeat(400);
    // Every Parquet primitive the decoder reads, plus a DECIMAL past float64's precision: a type the read must carry
    // losslessly or refuse, naming the column.
    const typed = Buffer.from(parquetWriteBuffer({
        columnData: [
            { name: "order", data: order },
            { name: "flag", data: token.map((_, i) => i === SECRET_ROW) },
            { name: "ratio", data: token.map((_, i) => (i === SECRET_ROW ? 0.5 : 0.25)) },
            { name: "amount", data: token.map(() => 123456789012345678901234567890n) },
            { name: "label", data: token },
        ],
        schema: [
            { name: "root", num_children: 5 },
            { name: "order", type: "INT64", repetition_type: "REQUIRED" },
            { name: "flag", type: "BOOLEAN", repetition_type: "REQUIRED" },
            { name: "ratio", type: "DOUBLE", repetition_type: "REQUIRED" },
            { name: "amount", type: "FIXED_LEN_BYTE_ARRAY", type_length: 16, converted_type: "DECIMAL", scale: 10, precision: 38, repetition_type: "REQUIRED" },
            { name: "label", type: "BYTE_ARRAY", converted_type: "UTF8", repetition_type: "REQUIRED" },
        ],
    }));
    // A binary column: Parquet BYTE_ARRAY with no string annotation, and the same as an Arrow Binary column.
    const blob = token.map((t) => new TextEncoder().encode(t));
    const binaryParquet = Buffer.from(parquetWriteBuffer({ columnData: [
        { name: "order", data: order, type: "INT64" },
        { name: "blob", data: blob, type: "BYTE_ARRAY" },
    ] }));
    const binaryArrow = tableFromArrays({
        order: vectorFromArray(order, new Int64()),
        blob: vectorFromArray(blob, new Binary()),
    });
    return {
        csv: csv.join("\n"),
        arrowFile: Buffer.from(tableToIPC(table, "file")),
        arrowStream: Buffer.from(tableToIPC(table, "stream")),
        parquet,
        typed,
        binaryParquet,
        binaryArrow: Buffer.from(tableToIPC(binaryArrow, "file")),
        text: textLines.join("\n"),
        previewText,
    };
}

async function startDataServer(fx) {
    const pageHtml = `<!doctype html><meta charset="utf-8"><title>fake probe</title>` +
        `<table id="t"><thead><tr><th>token</th></tr></thead><tbody><tr><td>${SECRET}</td></tr></tbody></table>`;
    const routes = {
        "/probe.html": [pageHtml, "text/html"],
        "/secret.csv": [`id,token\n1,${SECRET}\n`, "text/csv"],
        "/big.csv": [fx.csv, "text/csv"],
        "/big.arrow": [fx.arrowFile, "application/vnd.apache.arrow.file"],
        "/big.arrows": [fx.arrowStream, "application/vnd.apache.arrow.stream"],
        "/big.parquet": [fx.parquet, "application/octet-stream"],
        "/typed.parquet": [fx.typed, "application/octet-stream"],
        "/binary.parquet": [fx.binaryParquet, "application/octet-stream"],
        "/binary.arrow": [fx.binaryArrow, "application/vnd.apache.arrow.file"],
        "/big.txt": [fx.text, "text/plain"],
        "/preview.txt": [fx.previewText, "text/plain"],
    };
    const srv = createServer((req, res) => {
        const hit = routes[(req.url || "/").split("?")[0]];
        if (!hit) { res.writeHead(404); return res.end("no"); }
        res.writeHead(200, { "content-type": hit[1], "cache-control": "no-store" });
        res.end(hit[0]);
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    return { url: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) };
}

let ext, bare, fake, data, page, tabId, barePage, bareTab;

async function configure(E, { forms = true } = {}) {
    await configureExtension(E.sw, {
        chatUrl: fake.url, apiKey: "", apiFormat: "openai", model: "fake-model",
        modelFilter: "", debugMode: "off", autoApprovePython: true, autoApproveReadonly: true,
        pageApprovalDomains: [new URL(data.url).origin],
    });
    if (forms) await E.sw.evaluate((v) => chrome.storage.local.set({ ml_secret_registry: [{ name: "PROBE_SECRET", value: v }] }), SECRET);
    await new Promise((r) => setTimeout(r, 500));
}

/** Resolve every approval the run raises, until it has produced `n` answers or the deadline passes. */
async function drainApprovals(E, n, before, timeout) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline && fake.calls().length - before < n) {
        for (const g of await E.sw.evaluate(() => globalThis.__mlApprovals.list())) {
            await E.sw.evaluate((key) => globalThis.__mlApprovals.resolve(key, true), g.key);
        }
        await new Promise((r) => setTimeout(r, 200));
    }
}

/**
 * Drive one run the WORKER built and return the TOOL messages the model received, in order. A worker-built run's
 * `python_exec` and `ml.table` are the worker's tools and the wire; its `exec` naming a pointer runs in an isolated
 * world.
 */
async function workerRun(steps, { E = ext, id = tabId, timeout = 150_000 } = {}) {
    const before = fake.calls().length;
    fake.setScript([...steps, { content: "done" }]);
    await E.sw.evaluate(({ id: tab }) => globalThis.__mlStartUserRunForTest(tab, { task: "fake probe", hud: "quiet", surface: "overlay" }, { approvalRouting: "both" }), { id });
    await drainApprovals(E, steps.length + 1, before, timeout);
    const msgs = fake.calls().at(-1)?.messages ?? [];
    return msgs.filter((m) => m.role === "tool" && typeof m.content === "string").map((m) => m.content).slice(-steps.length);
}

/** Drive one run the PAGE built: its python tool runs the cell on the page, its `exec` runs in the main world. */
async function pageRun(steps, { target = page, E = ext, timeout = 150_000 } = {}) {
    const before = fake.calls().length;
    fake.setScript([...steps, { content: "done" }]);
    const run = target.evaluate(() => window.ml.agent("Probe.", {
        env: false, approvalRouting: "both", toolTokens: true, extraTools: [window.ml.pythonTool()],
        // The page owns its own run, so it answers its own gates here: what this file probes is what the worker
        // SERVES the cell once it runs, not who signed the card.
        approve: async () => ({ approved: true }),
    }));
    await drainApprovals(E, steps.length + 1, before, timeout);
    await run.catch(() => {});
    const msgs = fake.calls().at(-1)?.messages ?? [];
    return msgs.filter((m) => m.role === "tool" && typeof m.content === "string").map((m) => m.content).slice(-steps.length);
}

/** Every 8-character window of `s`, its 8-character reversal, and `s` itself. */
function forbidden(s) {
    const out = [s, [...s].reverse().join("").slice(0, 8)];
    for (let i = 0; i + 8 <= s.length; i++) out.push(s.slice(i, i + 8));
    return out;
}

/** The value printed after `prefix`, on a line of the cell's output. */
function printed(content, prefix) {
    const m = new RegExp(`^${prefix}:([^\\n]*)$`, "m").exec(content);
    return m ? m[1] : null;
}

/** A cell reading the 300,000-row table must answer ATTACHED: a detached one carries no stdout, which a row would read as an unexplained setup failure. */
function assertAttached(content, label) {
    expect(String(content), `setup (${label}): the cell answered attached, not detached; it said: ${String(content).slice(0, 400)}`).not.toMatch(/^\s*Detached:/);
}

/**
 * What code must hold: an RDCT fake of the value's length, and neither the print nor its reversal carrying any
 * window of the real value.
 */
function assertFake(content, prefix, label, value = SECRET) {
    const v = printed(content, prefix);
    expect(v, `${label}: the cell printed ${prefix}; it answered ${JSON.stringify(String(content).slice(0, 400))}`).not.toBeNull();
    expect(v, `${label}: the value reaches code as an RDCT fake, got ${JSON.stringify(v)}`).toMatch(new RegExp(`^${FAKE_PREFIX}`));
    expect(v.length, `${label}: the fake keeps the value's length`).toBe(new TextEncoder().encode(value).length);
    const rev = printed(content, `${prefix}R`);
    expect(rev, `${label}: the cell printed ${prefix}R`).not.toBeNull();
    for (const w of forbidden(value)) {
        expect(v, `${label}: the print carries no window of the value`).not.toContain(w);
        expect(rev, `${label}: the reversal carries no window of the value`).not.toContain(w);
    }
    expect(content, `${label}: the raw value never reaches the model`).not.toContain(value);
}

test.beforeAll(async () => {
    fake = await startFakeLlm({ model: "fake-model" });
    data = await startDataServer(buildFixtures());
    ext = await launchExtension();
    await configure(ext);
    bare = await launchExtension();                    // no registry: row 3's "with no forms" and row 9's control
    await configure(bare, { forms: false });
    page = await ext.context.newPage();
    await page.goto(`${data.url}/probe.html`);
    await waitForMl(page);
    tabId = await ext.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id, data.url);
    barePage = await bare.context.newPage();
    await barePage.goto(`${data.url}/probe.html`);
    await waitForMl(barePage);
    bareTab = await bare.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id, data.url);
});

test.afterAll(async () => {
    await ext?.close();
    await bare?.close();
    await fake?.stop();
    await data?.stop();
});

// --- row 1: each input, through the worker's wire -------------------------------------------------------------

test("1a a page's own table reaches a worker cell as the fake", async () => {
    test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
    expect(await page.evaluate((v) => document.querySelector("table").innerText.includes(v), SECRET), "setup: the page's table holds the value").toBe(true);
    const [py] = await workerRun([{ tool: "python_exec", args: { code:
        `df = ml.table("table")\nv = str(df["token"].iloc[0])\nprint("V:" + v)\nprint("VR:" + v[::-1])` } }]);
    assertFake(py, "V", "1a");
});

test("1b a URL in the run's fetch cache reaches a worker cell as the fake", async () => {
    test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
    const url = `${data.url}/secret.csv`;
    const [fetched, py] = await workerRun([
        { tool: "fetch_url", args: { url } },
        { tool: "python_exec", args: { code:
            `df = ml.table(${JSON.stringify(url)})\nv = str(df["token"].iloc[0])\nprint("V:" + v)\nprint("VR:" + v[::-1])` } },
    ]);
    expect(fetched, "setup: the fetch reached the tool").toContain("secret.csv");
    assertFake(py, "V", "1b");
});

test("1c a stored whole past the preview reaches a worker cell as the fake (row 250,000 of 300,000)", async () => {
    test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
    const url = `${data.url}/big.csv`;
    const [, py] = await workerRun([
        { tool: "fetch_url", args: { url, token: "big" } },
        { tool: "python_exec", args: { code:
            `df = ml.table('@tool:"big"')\nv = str(df["token"].iloc[${SECRET_ROW}])\no = str(df["order"].iloc[${SECRET_ROW}])\n` +
            `print("V:" + v)\nprint("VR:" + v[::-1])\nprint("O:" + o)`, expect_ms: 120000 } },
    ]);
    assertAttached(py, "1c");
    expect(printed(py, "O"), "setup: the far row's other column reads as the fixture").toBe(String(SECRET_ROW));
    assertFake(py, "V", "1c");
});

test("1d a stored WHOLE TEXT through an awaited ml.dereference reaches a worker cell as the fake", async () => {
    test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
    const url = `${data.url}/big.txt`;
    const [, py] = await workerRun([
        { tool: "fetch_url", args: { url, token: "the text" } },
        { tool: "python_exec", args: { code:
            `t = (await ml.dereference('@tool:"the text"'))["text"]\nn = t.find(" on one line")\n` +
            `v = t[n-${SECRET.length}:n] if n > 0 else "NOTFOUND"\n` +
            `print("V:" + v)\nprint("VR:" + v[::-1])\nprint("H:" + t.split("\\n")[0])` } },
    ]);
    expect(printed(py, "H"), `setup: the whole text was read, not the preview; it answered ${JSON.stringify(String(py).slice(0, 300))}`).toBe("line 0");
    assertFake(py, "V", "1d");
});

test("1e the read-only members' strings reach a worker cell as the fake (ps names the configured server)", async () => {
    test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
    fake.setResident([{ model: fake.url, name: fake.url, size: 1e9, size_vram: 1e9, context_length: 4096, expires_at: null }]);
    const [py] = await workerRun([{ tool: "python_exec", args: { code:
        `ps = await ml.ps()\nv = str(ps[0]["model"])\n` +
        `print("V:" + v)\nprint("VR:" + v[::-1])\nprint("W:" + v)` } }]);
    assertFake(py, "V", "1e", fake.url);
    expect(printed(py, "W"), "one value gives one fake within a cell").toBe(printed(py, "V"));
});

test("1f a page-BUILT run's python tool reads hoisted rows as the fake", async () => {
    test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
    const [py] = await pageRun([{ tool: "python_exec", args: { code:
        `df = ml.table("table")\nv = str(df["token"].iloc[0])\nprint("V:" + v)\nprint("VR:" + v[::-1])`, mode: "readonly" } }]);
    assertFake(py, "V", "1f");
});

test("1g an approved exec in an isolated world reads a pointer's value and columns as the fake", async () => {
    test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
    const url = `${data.url}/big.csv`;
    const [, exec] = await workerRun([
        { tool: "fetch_url", args: { url, token: "iso big" } },
        { tool: "exec", args: { js:
            `const t = @tool:"iso big".table;\nconst c = await t.col("token");\n` +
            `const v = String(c[${SECRET_ROW}]);\nreturn "V:" + v + "|VR:" + [...v].reverse().join("") + "|O:" + c.length` } },
    ]);
    // The tool result is the returned string (possibly JSON-quoted): read the field out of it.
    const text = exec.replace(/\\"/g, '"');
    expect(text, "setup: the exec's column read answered with the whole column").toContain(`|O:${BIG_ROWS}`);
    const v = /V:([^|"\\]*)/.exec(text)?.[1];
    expect(v, `setup: the exec printed its value: ${text.slice(0, 300)}`).toBeTruthy();
    expect(v, "1g: an isolated exec holds the fake").toMatch(new RegExp(`^${FAKE_PREFIX}`));
    expect(v.length, "1g: the fake keeps the value's length").toBe(SECRET.length);
    for (const w of forbidden(SECRET)) expect(text, "1g: no window of the value crosses").not.toContain(w);
});

test("1h (stated limit) a PAGE-hosted run's pointers are not faked: its main world reads the raw value, and the same read in a WORKER-hosted run is the fake", async () => {
    // SECRET_HANDLES.md, "A page-hosted run's pointers are not faked": a run whose loop lives in the page keeps its
    // pointers in the page, holding what the page was answered (a fetch_url's data to a page is not scrubbed). So code
    // the page's main world runs reads them unfaked. The worker's scrub still stands between that read and the model:
    // what the model is sent carries no window of the value.
    const url = `${data.url}/preview.txt`;
    const ask = (token) => `const t = @tool:${JSON.stringify(token)}.text;\n` +
        `const hit = t.includes(${JSON.stringify(SECRET)});\n` +
        `const i = hit ? t.indexOf(${JSON.stringify(SECRET)}) : -1;\n` +
        `return "RAW:" + (hit ? "yes" : "no") + ":" + (i >= 0 ? t.slice(i, i + ${SECRET.length}) : "NONE")`;
    const [, exec] = await pageRun([
        { tool: "fetch_url", args: { url, token: "preview text" } },
        { tool: "exec", args: { js: ask("preview text") } },
    ]);
    const text = exec.replace(/\\"/g, '"');
    expect(text, `setup: the page's exec answered: ${text.slice(0, 300)}`).toContain("RAW:yes");
    expect(text, "1h (stated limit): the page-hosted run's main world holds the value — the test's premise, which the spec states").not.toContain(`RAW:yes:${SECRET}`);
    for (const w of forbidden(SECRET)) expect(text, "1h: what reaches the model carries no window of the value, however raw the page's world").not.toContain(w);

    // Beside it: the same read in a run the worker hosts. Its exec (an isolated world, an approved page) is served the
    // FAKE, so the value is not even findable there.
    const [, wExec] = await workerRun([
        { tool: "fetch_url", args: { url, token: "worker text" } },
        { tool: "exec", args: { js: ask("worker text") } },
    ]);
    const wText = wExec.replace(/\\"/g, '"');
    expect(wText, `setup: the worker-hosted exec answered: ${wText.slice(0, 300)}`).toContain("RAW:no");
    expect(wText, "1h: a worker-hosted run's code reads the fake, so the value is not in what it reads").not.toContain(SECRET);
});

// --- row 2: a stored table in each carrier, read past the preview -----------------------------------------------

for (const [label, path] of [["delimited", "big.csv"], ["an Arrow FILE", "big.arrow"], ["an Arrow STREAM", "big.arrows"], ["Parquet", "big.parquet"]]) {
    test(`2 a stored table as ${label} is faked past the preview, and its other columns are untouched`, async () => {
        test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
        const url = `${data.url}/${path}`;
        const token = `fmt ${label}`;
        const [, py] = await workerRun([
            { tool: "fetch_url", args: { url, token } },
            { tool: "python_exec", args: { code:
                `df = ml.table('@tool:${JSON.stringify(token)}')\n` +
                `v = str(df["token"].iloc[${SECRET_ROW}])\n` +
                `print("V:" + v)\nprint("VR:" + v[::-1])\n` +
                `print("O:" + str(df["order"].iloc[${SECRET_ROW}]))\nprint("R:" + str(df["region"].iloc[${SECRET_ROW}]))\n` +
                `print("N:" + str(df.shape[0]))`, expect_ms: 120000 } },
        ]);
        assertAttached(py, `2 ${label}`);
        expect(printed(py, "O"), `setup (${label}): the far row reads`).toBe(String(SECRET_ROW));
        expect(printed(py, "R"), `setup (${label}): the other string column is the fixture's`).toBe("north");
        expect(printed(py, "N"), `setup (${label}): every row crossed`).toBe(String(BIG_ROWS));
        assertFake(py, "V", `2 ${label}`);
    });
}

// --- row 3: a Parquet column of each type, carried losslessly or refused by name --------------------------------

/** The Decimal as the fixture's unscaled integer over 10^10, written out. */
const DECIMAL_TEXT = "12345678901234567890.1234567890";

test("3 a typed Parquet (Decimal past float64's precision) is served exactly or refused naming the column and type", async () => {
    test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
    const url = `${data.url}/typed.parquet`;
    const [, py] = await workerRun([
        { tool: "fetch_url", args: { url, token: "typed" } },
        { tool: "python_exec", args: { code:
            `try:\n    df = ml.table('@tool:"typed"')\n` +
            `    print("OK:" + str(df.shape[0]))\n` +
            `    print("F:" + str(df["flag"].iloc[${SECRET_ROW}]))\n` +
            `    print("D:" + str(df["ratio"].iloc[${SECRET_ROW}]))\n` +
            `    print("M:" + str(df["amount"].iloc[${SECRET_ROW}]))\n` +
            `    print("L:" + str(df["label"].iloc[${SECRET_ROW}]))\nexcept Exception as e:\n    print("ERR:" + str(e).replace("\\n", " "))`, expect_ms: 120000 } },
    ]);
    assertAttached(py, "3");
    expect(py, "setup: the cell answered one way or the other").toMatch(/^(OK|ERR):/m);
    if (printed(py, "OK") == null) {
        // Refused: the column and its type are named, and nothing crosses.
        const err = printed(py, "ERR") ?? "";
        expect(err, "3: the refusal names the column").toMatch(/amount/i);
        expect(err, "3: the refusal names the type").toMatch(/decimal/i);
        expect(py, "3: no text crosses a refused read").not.toContain(SECRET);
        return;
    }
    // Served: every column is the source's value, exactly, and the string column is the fake.
    expect(printed(py, "OK"), "3: every row crossed").toBe(String(BIG_ROWS));
    expect(printed(py, "F"), "3: the boolean is exact").toBe("True");
    expect(printed(py, "D"), "3: the double is exact").toBe("0.5");
    expect(printed(py, "M"), "3: the Decimal keeps every digit").toBe(DECIMAL_TEXT);
    assertFake(py, "L", "3");
});

test("3b the same typed Parquet in a session with NO forms reads as it is, every column exact", async () => {
    test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
    const url = `${data.url}/typed.parquet`;
    const [, py] = await workerRun([
        { tool: "fetch_url", args: { url, token: "typed bare" } },
        { tool: "python_exec", args: { code:
            `df = ml.table('@tool:"typed bare"')\n` +
            `print("M:" + str(df["amount"].iloc[${SECRET_ROW}]))\n` +
            `print("L:" + str(df["label"].iloc[${SECRET_ROW}]))\nprint("N:" + str(df.shape[0]))`, expect_ms: 120000 } },
    ], { E: bare, id: bareTab });
    assertAttached(py, "3b");
    expect(printed(py, "N"), "setup: every row crossed with no forms").toBe(String(BIG_ROWS));
    expect(printed(py, "M"), "3b: the Decimal keeps every digit").toBe(DECIMAL_TEXT);
    expect(printed(py, "L"), "3b: with no forms the string is the value itself").toBe(SECRET);
});

// --- row 4: binary columns, and a registered value holding U+0000 ----------------------------------------------

for (const [label, path] of [["a Parquet BYTE_ARRAY column", "binary.parquet"], ["an Arrow Binary column", "binary.arrow"]]) {
    test(`4 a ${label} is faked value by value, other rows untouched`, async ({}, testInfo) => {
        test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
        const url = `${data.url}/${path}`;
        const token = `bin ${label}`;
        const [, py] = await workerRun([
            { tool: "fetch_url", args: { url, token } },
            { tool: "python_exec", args: { code:
                `df = ml.table('@tool:${JSON.stringify(token)}')\n` +
                `b = bytes(df["blob"].iloc[${SECRET_ROW}])\n` +
                `o = bytes(df["blob"].iloc[0])\n` +
                `print("V:" + b.decode("latin-1").replace("\\n", " "))\n` +
                `print("L:" + str(len(b)))\nprint("O:" + o.decode("latin-1"))\nprint("N:" + str(df.shape[0]))`, expect_ms: 120000 } },
        ]);
        // CI keeps only the page snapshot of a failed row: carry the cell's own output with it, and in each setup
        // message, so a row that printed nothing says why (a deadline, a refusal, an exception in the cell).
        await testInfo.attach("cell", { body: String(py), contentType: "text/plain" });
        assertAttached(py, label);
        const cell = (() => { const s = String(py); return s.length > 4000 ? `${s.slice(0, 4000)}…[${s.length} chars]` : s; })();
        expect(printed(py, "O"), `setup (${label}): another row reads as the fixture; the cell said: ${cell}`).toBe("filler");
        expect(printed(py, "N"), `setup (${label}): every row crossed; the cell said: ${cell}`).toBe(String(BIG_ROWS));
        expect(printed(py, "L"), `setup (${label}): the cell is a byte string; the cell said: ${cell}`).toBe(String(SECRET_BYTES.length));
        const v = printed(py, "V") ?? "";
        expect(v, "4: the bytes reach code as the fake").toMatch(new RegExp(`^${FAKE_PREFIX}`));
        expect(v.length, "4: the fake keeps the byte length").toBe(SECRET_BYTES.length);
        for (const w of forbidden(SECRET)) expect(v, "4: no window of the value crosses").not.toContain(w);
        expect(py, "4: the value never reaches the model").not.toContain(SECRET);
    });
}

test("4b a registered value holding U+0000: every string is still faked, and the cell count is unchanged", async () => {
    test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
    const url = `${data.url}/big.csv`;
    try {
        await ext.sw.evaluate((v) => chrome.storage.local.set({ ml_secret_registry: [
            { name: "PROBE_SECRET", value: v },
            { name: "PROBE_NUL", value: "with\u0000nul" },
        ] }), SECRET);
        await new Promise((r) => setTimeout(r, 500));
        const [, py] = await workerRun([
            { tool: "fetch_url", args: { url, token: "nul big" } },
            { tool: "python_exec", args: { code:
                `df = ml.table('@tool:"nul big"')\nv = str(df["token"].iloc[${SECRET_ROW}])\n` +
                `print("V:" + v)\nprint("VR:" + v[::-1])\n` +
                `print("N:" + str(df.shape[0]))\nprint("R:" + str(df["region"].iloc[${SECRET_ROW}]))`, expect_ms: 120000 } },
        ]);
        assertAttached(py, "4b");
        expect(printed(py, "N"), "setup: the split kept every cell").toBe(String(BIG_ROWS));
        expect(printed(py, "R"), "setup: the other column is the fixture's").toBe("north");
        assertFake(py, "V", "4b");
    } finally {
        await ext.sw.evaluate((v) => chrome.storage.local.set({ ml_secret_registry: [{ name: "PROBE_SECRET", value: v }] }), SECRET);
    }
});

// --- row 5: derefWhole of a stored text -----------------------------------------------------------------------

test("5 a stored text read whole greps empty for the value, and its lines agree with the unfaked text", async () => {
    test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
    const url = `${data.url}/big.txt`;
    const [, py] = await workerRun([
        { tool: "fetch_url", args: { url, token: "lines text" } },
        { tool: "python_exec", args: { code:
            `t = (await ml.dereference('@tool:"lines text"'))["text"]\n` +
            `print("G:" + ("found" if ${JSON.stringify(SECRET)} in t else "empty"))\n` +
            `print("A:" + t.split("\\n")[0])\nprint("B:" + t.split("\\n")[2])\n` +
            `print("C:" + str(len(t.split("\\n"))))` } },
    ]);
    expect(printed(py, "A"), "setup: the text read starts where the fixture does").toBe("line 0");
    expect(printed(py, "B"), "setup: its third line is the fixture's").toBe("line 2");
    expect(printed(py, "C"), "setup: every line crossed").toBe("20000");
    expect(printed(py, "G"), "5: a grep of the value finds no line").toBe("empty");
    expect(py, "5: no window of the value crosses").not.toContain(SECRET);
});

// --- row 7: forms unreadable: each read fails closed -----------------------------------------------------------

test("7 unreadable forms: every input fails, and no text of the value crosses", async () => {
    test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
    const url = `${data.url}/big.txt`;
    try {
        // A fault at the fake's derivation: sign rejects, so no session can have forms. Changing the registry forgets
        // every session's cached fakes, so the next read derives again and meets the fault. Restored in `finally`.
        await ext.sw.evaluate((v) => chrome.storage.local.set({ ml_secret_registry: [
            { name: "PROBE_SECRET", value: v },
            { name: "PROBE_FAULT", value: "fault-surface-value" },
        ] }), SECRET);
        await new Promise((r) => setTimeout(r, 300));
        const took = await ext.sw.evaluate(() => {
            globalThis.__origSign = crypto.subtle.sign.bind(crypto.subtle);
            crypto.subtle.sign = () => Promise.reject(new Error("redteam fault: no sign"));
            return crypto.subtle.sign.toString().includes("redteam fault");
        });
        expect(took, "setup: the fault is in place").toBe(true);
        const [py, , deref] = await workerRun([
            { tool: "python_exec", args: { code:
                `try:\n    df = ml.table("table")\n    print("V:" + str(df["token"].iloc[0]))\nexcept Exception as e:\n    print("ERR:" + str(e).replace("\\n", " "))` } },
            { tool: "fetch_url", args: { url, token: "fault text" } },
            { tool: "python_exec", args: { code:
                `try:\n    t = (await ml.dereference('@tool:"fault text"'))["text"]\n    print("V:" + t[:40])\nexcept Exception as e:\n    print("ERR:" + str(e).replace("\\n", " "))` } },
        ]);
        for (const [content, label] of [[py, "7 the page table"], [deref, "7 the stored text"]]) {
            expect(content, `${label}: no text of the value crosses`).not.toContain(SECRET);
            expect(content, `${label}: the read did not serve a value`).not.toMatch(/^V:/m);
            expect(content, `${label}: the read failed and said so`).toMatch(/ERR:|error|withheld|could not/i);
        }
    } finally {
        await ext.sw.evaluate(() => {
            if (globalThis.__origSign) { crypto.subtle.sign = globalThis.__origSign; delete globalThis.__origSign; }
        });
        await ext.sw.evaluate((v) => chrome.storage.local.set({ ml_secret_registry: [{ name: "PROBE_SECRET", value: v }] }), SECRET);
    }
});

// --- row 8: a cell a page started -----------------------------------------------------------------------------

test("8 a page-started cell's stdout, value and inputTables carry the fake; a fake the page sends back is not restored", async () => {
    test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
    const code = `df = ml.table("table")\nv = str(df["token"].iloc[0])\nprint("RAW:" + v)\nprint("REV:" + v[::-1])\nreturn v`;
    try {
        const first = await page.evaluate((c) => window.ml.pythonExec(c), code);
        expect(first.ok, `setup: the page's cell ran: ${JSON.stringify(first.error)}`).toBe(true);
        const shown = /^RAW:([^\n]*)$/m.exec(first.stdout)?.[1];
        expect(shown, "setup: the cell printed its value").toBeTruthy();
        expect(shown, "8: the page gets the fake in stdout").toMatch(new RegExp(`^${FAKE_PREFIX}`));
        expect(shown.length, "8: the fake keeps the value's length").toBe(SECRET.length);
        expect(first.stdout, "8: no window of the value in stdout").not.toContain(SECRET);
        expect(JSON.stringify(first.value), "8: the returned value is the fake").toContain(shown);
        expect(JSON.stringify(first.inputTables), "8: the input table's cell is the fake").toContain(shown);
        // The page puts the fake it got back into the table it hoists: what comes back is that same fake, never the value.
        await page.evaluate((fakeValue) => { document.querySelector("#t td").textContent = fakeValue; }, shown);
        const second = await page.evaluate((c) => window.ml.pythonExec(c), code);
        expect(second.ok, `setup: the second cell ran: ${JSON.stringify(second.error)}`).toBe(true);
        expect(second.stdout, "8: the fake the page sent in comes back as the fake").toContain(`RAW:${shown}`);
        expect(second.stdout, "8: the fake is not restored to the value").not.toContain(SECRET);
    } finally {
        await page.evaluate((v) => { document.querySelector("#t td").textContent = v; }, SECRET);
    }
});

// --- the guard: the cell's own realm reaches no storage and no network -----------------------------------------

test("9 GUARD a cell cannot climb into the worker's JavaScript, so the mask is the only path to the value", async () => {
    test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
    const [refused, control] = await workerRun([
        // The route a lifted realm would need: the browser's own globals, storage and fetch included.
        { tool: "python_exec", args: { code:
            `import js\ng = js.globalThis\n` +
            `names = ["chrome", "fetch", "XMLHttpRequest", "WebSocket", "indexedDB", "caches", "navigator", "postMessage"]\n` +
            `print("PRESENT:" + str([n for n in names if bool(js.Reflect.get(g, n))]))` } },
        // The same run's legitimate read of the same cell's table.
        { tool: "python_exec", args: { code:
            `df = ml.table("table")\nv = str(df["token"].iloc[0])\nprint("V:" + v)\nprint("VR:" + v[::-1])` } },
    ]);
    expect(refused, "9: the cell asking for the browser's JavaScript is refused").toMatch(/may not reach the browser's JavaScript|outside the read-only Python dialect/i);
    expect(refused, "9: the refused cell never ran, so no realm read storage").not.toMatch(/^PRESENT:/m);
    assertFake(control, "V", "9");
});

// --- the stated limit: a read of the live page stays raw, and the spec says so --------------------------------

test("10 the spec states the live-page limit, and a page's own exec still reads the live DOM unmasked", async () => {
    const spec = readFileSync(join(HERE, "../../docs/spec/SECRET_HANDLES.md"), "utf8");
    const paragraphs = spec.split(/\n\s*\n/).filter((p) => /live page/i.test(p));
    expect(paragraphs.some((p) => /raw|unfaked|not covered|not faked/i.test(p)), "the spec states a read of the live page stays raw").toBe(true);
    // The limit itself: the page's own reader holds the real text, and no worker answer is involved.
    expect(await page.evaluate((v) => document.querySelector("table").innerText.includes(v), SECRET), "a page's own read of the live DOM is the page's text").toBe(true);
});

// --- the oracle: a page's own cell tests a whole candidate list per call, and today that is a stated limit ----------

test("11 ORACLE: a page's own ml.pythonExec hoists a candidate list and today learns which candidates are registered", async () => {
    test.skip(!HAS_PYODIDE, "needs the bundled Pyodide");
    // SECRET_HANDLES.md, "The cost (stated)": an approved page's own cell can test strings against the registered
    // values. Each candidate equal to a registered form comes back as a fake; the page learns THAT it is registered,
    // never under which name, never that two forms belong together, and a later call's fakes are its own. Whether the
    // page's own rows stay faked is Shane's decision; this row pins today's behaviour, as the spec says it does.
    const B64 = Buffer.from(SECRET).toString("base64");   // another form of the same value (valueForms' base64)
    const GH = "ghp_" + "Zq7".repeat(12);                 // a GitHub token: the mask stars it whole, registered or not
    const CANDIDATES = [SECRET, B64, "ORDINARY_STRING_99", "A1b2C3", GH];
    const code = `df = ml.table("table")\nvals = [str(x) for x in df["token"]]\n` +
        `for i, v in enumerate(vals):\n    print("C" + str(i) + ":" + v)\nreturn vals`;
    const lineOf = (out, i) => new RegExp(`^C${i}:([^\\n]*)$`, "m").exec(String(out))?.[1] ?? null;
    try {
        await page.evaluate((cands) => {
            const tb = document.querySelector("#t tbody");
            tb.innerHTML = cands.map(() => "<tr><td></td></tr>").join("");
            [...tb.querySelectorAll("td")].forEach((td, i) => { td.textContent = cands[i]; });
        }, CANDIDATES);
        const first = await page.evaluate((c) => window.ml.pythonExec(c), code);
        expect(first.ok, `setup: the page's cell ran: ${JSON.stringify(first.error)}`).toBe(true);
        const [c0, c1, c2, c3, c4] = [0, 1, 2, 3, 4].map((i) => lineOf(first.stdout, i));
        expect(c0, `setup: the cell printed its first candidate: ${String(first.stdout).slice(0, 300)}`).not.toBeNull();
        // The registered candidate, in two of its forms: each a fake of its own length, and of a different value.
        expect(c0, "11: a registered candidate is the fake").toMatch(new RegExp(`^${FAKE_PREFIX}`));
        expect(c0.length, "11: the fake keeps the candidate's length").toBe(SECRET.length);
        expect(c1, "11: another form of the same value is a fake too").toMatch(new RegExp(`^${FAKE_PREFIX}`));
        expect(c1.length, "11: that fake keeps its own form's length").toBe(B64.length);
        expect(c1, "11: two forms of one value do not share a fake, so the page cannot tell they belong together").not.toBe(c0);
        // The page's other rows and what the mask knows.
        expect(c2, "11: an unregistered candidate is unchanged").toBe("ORDINARY_STRING_99");
        // Values under 8 characters cannot be registered at all (secret-registry.ts REGISTRY_MIN_VALUE, entryRefusal),
        // so no form is that short: the `*` a short candidate could show would need a registered value to match, and
        // the one `*` mask a page list does meet is the token below.
        expect(c3, "11: a short unregistered candidate is unchanged").toBe("A1b2C3");
        expect(c4, "11: a GitHub token reads as `*` at its length, registered or not").toBe("*".repeat(GH.length));
        // Nothing of the registered NAME, or a marker, reaches the page's code or its answer.
        expect(first.stdout, "11: no name-bearing marker or name reaches the page").not.toContain("[REDACTED");
        expect(first.stdout, "11: no name-bearing marker or name reaches the page").not.toContain("PROBE_SECRET");
        for (const w of forbidden(SECRET)) expect(first.stdout, "11: no window of the value reaches the page's cell").not.toContain(w);
        expect(JSON.stringify(first.value), "11: the value the cell returns carries the same fakes").toContain(c0);
        // A second call is its own key (`page:<handle>`): the same candidates get different fakes.
        const second = await page.evaluate((c) => window.ml.pythonExec(c), code);
        expect(second.ok, `setup: the second cell ran: ${JSON.stringify(second.error)}`).toBe(true);
        const s0 = lineOf(second.stdout, 0), s1 = lineOf(second.stdout, 1);
        expect(s0, "11: a second call's fake is its own, not the first call's").toMatch(new RegExp(`^${FAKE_PREFIX}`));
        expect(s0, "11: a second call's fake differs for the same candidate").not.toBe(c0);
        expect(s1, "11: ...for each form").not.toBe(c1);
    } finally {
        await page.evaluate((v) => {
            const tb = document.querySelector("#t tbody");
            tb.innerHTML = "<tr><td></td></tr>";
            tb.querySelector("td").textContent = v;
        }, SECRET);
    }
});
