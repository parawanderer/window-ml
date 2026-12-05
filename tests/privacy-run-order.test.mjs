// privacy-run-order.test.mjs — what privacy mode's write queue does to the order of a run's start and end (PRIVACY_MODE.md, "State").

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { jsonResponse, loadBackground } = require("./helpers");

const T = { timeout: 10000 };
const config = { chatUrl: "http://host/api/chat/completions", apiKey: "sk-test", model: "default-model", apiFormat: "openai", ocrModel: "", debugMode: "off" };
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const SITE = { id: 7, url: "https://site.example/page", title: "Site" };
const fromTab = { tab: { id: 7, url: SITE.url }, url: SITE.url };

/**
 * The run-start row's world ("a message that is not delivered … takes back what it attached"): a turn whose end holds
 * while the person sends one more message, which must answer "busy". `beforeSend` runs inside the turn's end, just
 * before that message.
 */
async function endOfTurnSend(beforeSend, more = {}) {
    const { IDBFactory } = require("fake-indexeddb");
    let busy, release;
    const held = new Promise((r) => { release = r; });
    const bg = loadBackground({
        config, openTabs: [SITE], indexedDB: new IDBFactory(), ...more,
        onFetch: (call) => call.url.includes("/chat/completions") ? jsonResponse({ choices: [{ message: { content: "done" } }] }) : jsonResponse({}),
        onTabMessage: async (_t, msg) => {
            if (msg.type === "ADOPT_RUN_NOW") return { pageInfo: "" };
            if (msg.type === "RUN_TOOL_IN_PAGE" && msg.payload.finish) {
                if (busy === undefined) {
                    beforeSend(bg);
                    busy = await bg.send({ type: "USER_RUN_ACTION", payload: { hash: msg.payload.runId, action: "send", text: "one more" } }, fromTab);
                    await held;
                }
                return { result: "" };
            }
            return undefined;
        },
    });
    const chats = () => bg.calls.filter((c) => c.url.includes("/chat/completions")).length;
    await bg.context.__mlStartUserRunForTest(7, { task: "first", surface: "hud" });
    for (let i = 0; i < 200 && busy === undefined; i++) await flush(4);
    more.done?.();
    release();
    for (let i = 0; i < 300 && chats() < 1; i++) await flush(4);
    await flush(40);
    return { busy: busy?.data, calls: chats() };
}

// --- a write in the queue as a turn ends ---

test("control: with nothing queued, a message sent as the turn ends answers busy and starts no turn", T, async () => {
    assert.deepEqual(await endOfTurnSend(() => {}), { busy: "busy", calls: 1 });
});

test("a message sent as the turn ends, with a privacy write held in the queue (the person covers another tab just then), still answers busy and starts no turn: the send passes no privacy gate before its busy check", T, async () => {
    // Covering tab 99, which has no URL hash yet, queues its fill (privacyTabFill) on storage.onChanged. The fill's read of
    // the tab is held until the message has its answer (or the wait gives up), so the write is IN the queue throughout.
    // USER_RUN_ACTION is not page-started, so the message meets no gate before deliver()'s busy check; the gates that do
    // wait for the write are on the run's side (the end-of-turn call's check of its answer), which keeps the turn open
    // longer, never shorter.
    let let_go, entered = false, released = false;
    const write = new Promise((r) => { let_go = r; });
    const more = {
        openTabs: [SITE, { id: 99, url: "https://other.example/" }],
        onTabsGet: async (id) => { if (id === 99) { entered = true; await write; } },
        done: () => { released = entered; let_go(); },
    };
    const r = await endOfTurnSend((bg) => bg.setLocal({ privacyMode: { all: false, tabs: [99], urls: {}, pending: [] } }), more);
    assert.equal(released, true, "the write was in the queue, held, when the message had its answer");
    assert.deepEqual(r, { busy: "busy", calls: 1 });
});
