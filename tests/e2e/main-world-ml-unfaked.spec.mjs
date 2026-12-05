// main-world-ml-unfaked.spec.mjs — a stated limit of ruling 133 (SECRET_HANDLES.md, "What the worker serves to code is
// faked", Known limits): an approved exec of a worker-built run that runs in the page's MAIN world holds the page's own
// `window.ml`, and the router answers it as it answers the page, unfaked. So code there that fetches a text holding a
// registered value reads the value, and a transform of it (here its reversal) reaches the model unmarked, past the
// output scrub, which matches the value and not a value changed. The row pins the limit as stated, and pins that the
// spec states it, naming the six message types.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { launchExtension, configureExtension, waitForMl } from "./harness.mjs";
import { startFakeLlm } from "./fake-llm.mjs";

const SECRET = "MAINWORLD_Secret_k4Rz8Qp";
const REVERSED = [...SECRET].reverse().join("");

test.describe.configure({ mode: "default", timeout: 120_000 });

let ext, fake, data, page, tabId;

test.beforeAll(async () => {
    fake = await startFakeLlm({ model: "fake-model" });
    const routes = {
        "/probe.html": [`<!doctype html><meta charset="utf-8"><title>main world probe</title><p>probe</p>`, "text/html"],
        "/secret.txt": [`token=${SECRET}\n`, "text/plain"],
    };
    const srv = createServer((req, res) => {
        const hit = routes[(req.url || "/").split("?")[0]];
        if (!hit) { res.writeHead(404); return res.end("no"); }
        res.writeHead(200, { "content-type": hit[1], "cache-control": "no-store" });
        res.end(hit[0]);
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    data = { url: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) };
    ext = await launchExtension();
    await configureExtension(ext.sw, {
        chatUrl: fake.url, apiKey: "", apiFormat: "openai", model: "fake-model",
        modelFilter: "", debugMode: "off", autoApprovePython: true, autoApproveReadonly: true,
        pageApprovalDomains: [new URL(data.url).origin],
    });
    await ext.sw.evaluate((v) => chrome.storage.local.set({ ml_secret_registry: [{ name: "MAIN_WORLD_PROBE", value: v }] }), SECRET);
    await new Promise((r) => setTimeout(r, 500));
    page = await ext.context.newPage();
    await page.goto(`${data.url}/probe.html`);
    await waitForMl(page);
    tabId = await ext.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(u))?.id, data.url);
});

test.afterAll(async () => {
    await ext?.close();
    await fake?.stop();
    await data?.stop();
});

/** Drive one run the WORKER built, resolving every approval it raises, and return the tool messages the model got. */
async function workerRun(steps, timeout = 90_000) {
    const before = fake.calls().length;
    fake.setScript([...steps, { content: "done" }]);
    await ext.sw.evaluate((tab) => globalThis.__mlStartUserRunForTest(tab, { task: "main world probe", hud: "quiet", surface: "overlay" }, { approvalRouting: "both" }), tabId);
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline && fake.calls().length - before < steps.length + 1) {
        for (const g of await ext.sw.evaluate(() => globalThis.__mlApprovals.list())) await ext.sw.evaluate((key) => globalThis.__mlApprovals.resolve(key, true), g.key);
        await new Promise((r) => setTimeout(r, 200));
    }
    const msgs = fake.calls().at(-1)?.messages ?? [];
    return msgs.filter((m) => m.role === "tool" && typeof m.content === "string").map((m) => m.content).slice(-steps.length);
}

// --- the page's own window.ml in a main-world exec of a worker-built run ---

test("(stated limit) a main-world exec's window.ml.fetch reads a registered value unfaked, and its reversal reaches the model", async () => {
    const url = `${data.url}/secret.txt`;
    // Not read-only (it writes the title), names no pointer and the page is approved: the exec runs in the main world.
    const js = `document.title = "probed"; const t = (await window.ml.fetch(${JSON.stringify(url)})).text;\n` +
        `const v = t.trim().slice("token=".length);\n` +
        `return "LEN:" + v.length + " FAKE:" + v.startsWith("RDCT") + " REV:" + [...v].reverse().join("")`;
    const [exec] = await workerRun([{ tool: "exec", args: { js } }]);
    const text = String(exec).replace(/\\"/g, '"');
    expect(text, `setup: the exec answered: ${text.slice(0, 300)}`).toContain(`LEN:${SECRET.length}`);
    expect(text, "the main world's window.ml answer is not the fake").toContain("FAKE:false");
    expect(text, "the stated limit: a transform of the raw value reaches the model unmarked").toContain(`REV:${REVERSED}`);
    expect(text, "the value itself still crosses the output scrub").not.toContain(SECRET);

    // And the spec states it, naming the page's window.ml and the six message types the router answers unfaked.
    const spec = readFileSync(new URL("../../docs/spec/SECRET_HANDLES.md", import.meta.url), "utf8");
    const paragraphs = spec.split(/\n\s*\n/).filter((p) => /main world/i.test(p) && /window\.ml/.test(p));
    const stated = paragraphs.find((p) => ["FETCH_URL", "FETCH_SHEET", "GET_CONFIG", "OLLAMA_PS", "OLLAMA_INFO", "LIST_SERVER_TOOLS"].every((t) => p.includes(t)));
    expect(stated, "one paragraph names the main world's window.ml and all six types").toBeTruthy();
});
