// chat-code-morph.spec.mjs — the calm chat's reformat of a streamed script, over the REAL runtime: a page's `ml.agent` run
// held at its exec gate, watched from chat.html. The morph (code-morph.ts) draws flying characters only when the live block
// was watched being written; a provider that sends the call as ONE block however the prose streams, and a run that does
// not stream at all, show the step with nothing to fly from, and an animation there is noise. The gallery flow
// (tests/gallery-flows/CodeMorphDemo.mjs) checks the motion frame by frame; this checks WHEN it happens.

import { test, expect } from "@playwright/test";
import { launchExtension, configureExtension, waitForMl } from "./harness.mjs";
import { startFakeLlm } from "./fake-llm.mjs";
import { startPageServer } from "../../examples/cross-page/serve.mjs";

// Packed on purpose (one line, no indentation) and mutating, so the exec gate always opens.
const PACKED = `let o=[];${Array.from({ length: 14 }, (_, i) => `o.push({k:${i},v:[${i},${i + 1}]});`).join("")}document.title="held";o.length`;

/**
 * Run one agent that writes PACKED, held at its approval card, with the chat page watching, and say whether characters flew.
 * `call` is how the fake model delivers the call; `stream` is the run's own option.
 */
async function flew({ call, stream, delay = 200, emit }) {
    const fake = await startFakeLlm({ model: "fake-model", streamDelayMs: delay });
    const site = await startPageServer({});
    const ext = await launchExtension();
    try {
        await configureExtension(ext.sw, { chatUrl: fake.url, apiKey: "", apiFormat: "openai", model: "fake-model", debugMode: "off", autoApproveReadonly: false });
        fake.setScript([{ tool: "exec", args: { js: PACKED }, ...(emit ? { emit } : call === "fragments" ? { emit: Array.from({ length: 14 }, () => ({ kind: "call" })) } : call === "two" ? { emit: [{ kind: "call" }, { kind: "call" }] } : {}) }, { content: "done" }]);
        const chat = await ext.context.newPage();
        const errors = [];
        chat.on("pageerror", (e) => errors.push(e.message));
        await chat.goto(`chrome-extension://${ext.extensionId}/chat.html`);
        await chat.locator(".chat").waitFor();
        // The calm view is the one that morphs, and the page opens in it.
        await expect(chat.locator("html[data-calm]")).toHaveCount(1);
        // Record whether the flying layer EVER exists: it lives for a quarter of a second, too short to poll for.
        await chat.evaluate(() => {
            window.__flew = 0;
            new MutationObserver(() => { if (document.querySelector(".code-morph")) window.__flew++; }).observe(document.body, { childList: true, subtree: true });
        });
        const site1 = await ext.context.newPage();
        await site1.goto(site.url + "/");
        await waitForMl(site1);
        void site1.evaluate((s) => window.ml.agent("rename the page", { env: false, approvalRouting: "both", stream: s }), stream).catch(() => {});
        await chat.bringToFront();   // the site's tab opened after it; the chat is the one being sampled (see chat-transitions.spec.mjs)
        await chat.locator(".chat-row", { hasText: "rename the page" }).click();
        await expect(chat.locator(".astep-approve")).toBeVisible({ timeout: 30_000 });
        await chat.waitForTimeout(600);   // past the beat: a layer that is going to draw has drawn
        expect(errors).toEqual([]);
        return await chat.evaluate(() => window.__flew > 0);
    } finally { await ext.context.close(); await fake.stop(); await site.stop(); }
}

test.describe.configure({ mode: "default" });

test("a call the model wrote in fragments, watched live, flies into its reformatted layout", async () => {
    test.setTimeout(120_000);
    expect(await flew({ call: "fragments", stream: true }), "the characters flew").toBe(true);
});

test("a call written QUICKLY (inside the minimum a live call stays up) is held, then still flies", async () => {
    test.setTimeout(120_000);
    // 14 fragments 40 ms apart: written in about half a second, well inside the 1.2 s the reading view keeps a live call. The step waits for
    // the live block to go, and the flight starts from it; a step that mounted first left the flight nothing to start from.
    expect(await flew({ call: "fragments", stream: true, delay: 40 }), "the characters flew after the hold").toBe(true);
});

test("a call written in fragments FASTER than the live view is drawn still flies: the runtime counts the pieces, not the page's renders", async () => {
    test.setTimeout(120_000);
    // 13 fragments 5 ms apart arrive inside one 90 ms throttle window of the live stream (sw-run-host.ts STREAM_EMIT_MS), then the
    // writer stalls and sends the last one, then stalls again: the page draws the live call twice, the second time with all 14
    // pieces counted and 400 ms to draw it before the step lands. Counted by renders, that read as a call sent whole and nothing
    // flew. The stalls keep the count off the race between the stream's final flush and the step: with no gap, a loaded runner
    // drew both in one frame and the page only ever saw the first piece's count.
    const emit = [...Array.from({ length: 13 }, () => ({ kind: "call" })), { kind: "pause", ms: 400 }, { kind: "call" }, { kind: "pause", ms: 400 }];
    expect(await flew({ call: "fragments", stream: true, delay: 5, emit }), "the characters flew though the page drew the call only twice").toBe(true);
});

test("a call a provider sends as ONE block never flies, though the run streams", async () => {
    test.setTimeout(120_000);
    expect(await flew({ call: "whole", stream: true }), "nothing was watched being written").toBe(false);
});

test("a call written in two quick pieces stands too briefly to be watched, so it never flies", async () => {
    test.setTimeout(120_000);
    expect(await flew({ call: "two", stream: true }), "a live block that grew twice").toBe(false);
});

test("a run that does not stream never flies", async () => {
    test.setTimeout(120_000);
    expect(await flew({ call: "fragments", stream: false }), "there is no live block at all").toBe(false);
});
