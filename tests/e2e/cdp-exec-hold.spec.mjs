// cdp-exec-hold.spec.mjs — a CDP-routed exec keeps the debugger while it runs (sw-cdp.ts, the idle detach).
//
// The debugger's idle timer (DEBUGGER_IDLE_MS, 20 s) detaches a tab with no CDP use, and a detach rejects a pending
// Runtime.evaluate at once while the script runs on in the page. An exec routed through CDP (an isolated world made by
// Page.createIsolatedWorld, or the main-world fallback on a strict page) is one long pending evaluate, so it must hold
// the attachment until it settles. Only a real browser shows a detach under a pending evaluate.

import { test, expect } from "@playwright/test";
import { launchExtension, configureExtension, waitInShell } from "./harness.mjs";
import { startFakeLlm } from "./fake-llm.mjs";
import { startHostileSite, HOSTILE_RESOLVER_ARGS } from "./fixtures/hostile/server.mjs";

test.describe.configure({ mode: "default" });

/** One browser, one fake backend and a site the person never approved (so an approved exec runs isolated, over CDP:
 *  the e2e browser has no "Allow User Scripts"). */
async function setup() {
    const fake = await startFakeLlm({ model: "fake-model" });
    const site = await startHostileSite();
    const ext = await launchExtension({ args: HOSTILE_RESOLVER_ARGS, sidePanel: true });
    await configureExtension(ext.sw, { chatUrl: fake.url, apiKey: "", apiFormat: "openai", model: "fake-model", modelFilter: "", debugMode: "off", cdp: true });
    const close = async () => { await ext.context.close(); await fake.stop(); await site.stop(); };
    return { fake, site, ext, close };
}

/** Open `url` on the unapproved site and wait until the page gate is decided. */
async function open(ext, url) {
    const page = await ext.context.newPage();
    await page.goto(url);
    await waitInShell(page, () => { const s = globalThis.__mlPageGate?.state; return s && s !== "pending" ? s : null; });
    return page;
}

/** Start a person's run on `page` whose model calls exec once per script (each with expect_ms 40 s, so the 25 s one is
 *  held attached past the debugger's idle timer instead of detaching at the 15 s lease, ASYNC_CALLS.md "Mode 1 on `exec`"), approve each exec's gate as it comes up, and
 *  resolve with the tool results the model was sent. */
async function runExecs({ fake, ext }, page, scripts) {
    fake.setScript([...scripts.map((js) => ({ tool: "exec", args: { js, expect_ms: 40000 } })), { content: "done" }]);
    const tabId = await ext.sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, page.url());
    await ext.sw.evaluate((t) => { void globalThis.__mlStartUserRunForTest(t, { task: "wait", surface: "hud" }, { approvalRouting: "both" }); }, tabId);
    for (let i = 0; i < scripts.length; i++) {
        await expect.poll(async () => (await ext.sw.evaluate(() => globalThis.__mlApprovals.list())).length, { timeout: 20000 }).toBe(1);
        const [gate] = await ext.sw.evaluate(() => globalThis.__mlApprovals.list());
        expect(gate.tool).toBe("exec");
        expect(await ext.sw.evaluate((k) => globalThis.__mlApprovals.resolve(k, true), gate.key)).toBe(true);
        await expect.poll(() => fake.calls().length, { timeout: 60000 }).toBe(i + 2);
    }
    return fake.calls().at(-1).messages.filter((m) => m.role === "tool").map((m) => String(m.content ?? ""));
}

// --- a pending CDP exec holds the attachment ---
test.describe("a CDP-routed exec keeps the debugger while it runs", () => {
    test("an isolated exec pending 25 s with no other CDP use returns its value, after an earlier exec armed the idle timer", async () => {
        test.setTimeout(120_000);
        const env = await setup();
        try {
            const page = await open(env.ext, env.site.url("evil.test", "/"));
            // The first exec's end starts the 20 s idle timer (touchDebugger); the second starts within it and outlives it.
            const [, result] = await runExecs(env, page, [`document.body.dataset.w = "0"; return "first"`, `document.body.dataset.w = "1"; await new Promise((r) => setTimeout(r, 25000)); return "<<<late " + (6 * 7) + ">>>"`]);
            // Positive control: it ran isolated, over CDP.
            expect(result).toContain("Ran in an isolated world");
            expect(result).toContain("<<<late 42>>>");
            expect(result).not.toContain("Detached");
        } finally { await env.close(); }
    });
});
