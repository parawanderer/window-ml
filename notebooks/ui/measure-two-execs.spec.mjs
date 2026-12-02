// measure-two-execs.spec.mjs — the measuring run behind chat-restyle.ipynb: chat-two-execs' flow (a run that streams two
// cells, approved on the calm chat page), with no per-frame getAnimations or layout reads of its own. It records each
// drawn frame's rAF timestamp and the long-animation-frame entries, marks each approval (a1, a2), and writes them to
// `${E2E_DUMP}-<cpu>x-<ts>.json`. Not part of the e2e suite: it lives beside the notebook and runs with its own config.
//
//   E2E_CPU=4 E2E_DIST=<built dist> E2E_DUMP=<out prefix> npx playwright test -c notebooks/ui/playwright.measure.config.mjs
//
// E2E_CPU throttles the page's CPU by that factor (CDP); E2E_DIST loads a bundle built elsewhere (`node build.mjs --outdir
// <dir>`), so two builds can be measured alternately; E2E_TRACE=1 also records a devtools.timeline trace with
// invalidation tracking over the 1.5 s after a1 (`${E2E_DUMP}-trace-<ts>.json`); E2E_PROF=1 a CPU profile.

import { test } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { launchExtension, configureExtension, waitForMl } from "../../tests/e2e/harness.mjs";
import { startFakeLlm } from "../../tests/e2e/fake-llm.mjs";
import { startPageServer } from "../../examples/cross-page/serve.mjs";

const pack = (tag) => `let o=[];${Array.from({ length: 14 }, (_, i) => `o.push({k:${i},v:[${i},${i + 1}]});`).join("")}document.title="${tag}";({n:o.length,tag:"${tag}"})`;

test("measure: app-only frame gaps around two approvals", async () => {
    test.setTimeout(150_000);
    const fake = await startFakeLlm({ model: "fake-model", streamDelayMs: 110 });
    const site = await startPageServer({});
    const ext = await launchExtension();
    try {
        await configureExtension(ext.sw, { chatUrl: fake.url, apiKey: "", apiFormat: "openai", model: "fake-model", debugMode: "off", autoApproveReadonly: false });
        fake.setScript([
            { reasoning: "I will read the page title and then count the rows on it.", tools: [{ tool: "exec", args: { js: pack("one") } }, { tool: "exec", args: { js: pack("two") } }], emit: [{ kind: "think", text: "I will read the page title " }, { kind: "think", text: "and then count the rows on it." }, ...Array.from({ length: 12 }, () => ({ kind: "call" }))] },
            { content: "Both ran." }]);
        const chat = await ext.context.newPage();
        await chat.setViewportSize({ width: 1100, height: 760 });
        await chat.goto(`chrome-extension://${ext.extensionId}/chat.html`);
        await chat.locator(".chat").waitFor();
        const rate = Number(process.env.E2E_CPU || 1);
        if (rate > 1) { const cdp = await chat.context().newCDPSession(chat); await cdp.send("Emulation.setCPUThrottlingRate", { rate }); }
        await chat.evaluate(() => {
            window.__raf = []; window.__loaf = []; window.__marks = {};
            const tick = (t) => { window.__raf.push(t); requestAnimationFrame(tick); };
            requestAnimationFrame(tick);
            new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__loaf.push({ start: e.startTime, dur: e.duration, block: e.blockingDuration, render: e.renderStart, style: e.styleAndLayoutStart, scripts: e.scripts.map((s) => ({ dur: s.duration, fn: s.sourceFunctionName, url: (s.sourceURL || "").split("/").pop(), pos: s.sourceCharPosition, invoker: s.invoker, type: s.invokerType, layout: s.forcedStyleAndLayoutDuration })) }); }).observe({ type: "long-animation-frame", buffered: true });
        });
        const prof = process.env.E2E_PROF ? await chat.context().newCDPSession(chat) : null;
        const site1 = await ext.context.newPage();
        await site1.goto(site.url + "/");
        await waitForMl(site1);
        void site1.evaluate(() => window.ml.agent("do two things", { env: false, approvalRouting: "both", stream: true })).catch(() => {});
        await chat.bringToFront();
        await chat.locator(".chat-row", { hasText: "do two things" }).click();
        await chat.locator(".astep-approve").first().waitFor({ timeout: 30_000 });
        await chat.waitForTimeout(6000);
        if (prof) { await prof.send("Profiler.enable"); await prof.send("Profiler.setSamplingInterval", { interval: 100 }); await prof.send("Profiler.start"); }
        const tr = process.env.E2E_TRACE ? await chat.context().newCDPSession(chat) : null; const trEv = [];
        if (tr) { tr.on("Tracing.dataCollected", (m) => trEv.push(...m.value)); await tr.send("Tracing.start", { traceConfig: { includedCategories: ["devtools.timeline", "disabled-by-default-devtools.timeline", "disabled-by-default-devtools.timeline.invalidationTracking", "disabled-by-default-devtools.timeline.stack", "blink.user_timing"] } }); }
        await chat.evaluate(() => { window.__marks.a1 = performance.now(); });
        await chat.getByRole("button", { name: /^Approve/ }).first().click();
        await chat.waitForTimeout(1500);
        if (tr) { const done = new Promise((r) => tr.once("Tracing.tracingComplete", r)); await tr.send("Tracing.end"); await done; writeFileSync(`${process.env.E2E_DUMP}-trace-${Date.now()}.json`, JSON.stringify(trEv)); }
        if (prof) { const { profile } = await prof.send("Profiler.stop"); writeFileSync(`${process.env.E2E_DUMP}-prof-${Date.now()}.json`, JSON.stringify(profile)); }
        await chat.locator(".astep-approve").last().waitFor({ timeout: 30_000 });
        await chat.waitForTimeout(2500);
        await chat.evaluate(() => { window.__marks.a2 = performance.now(); });
        await chat.getByRole("button", { name: /^Approve/ }).last().click();
        await chat.waitForTimeout(4000);
        const out = await chat.evaluate(() => ({ raf: window.__raf, loaf: window.__loaf, marks: window.__marks }));
        writeFileSync(`${process.env.E2E_DUMP}-${rate}x-${Date.now()}.json`, JSON.stringify(out));
    } finally { await ext.context.close(); await fake.stop(); await site.stop(); }
});
