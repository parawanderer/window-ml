// exec-expect-note.test.mjs — a worker-built run's exec that ran in the page's world says an `expect_ms` it was given was ignored.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { jsonResponse, loadBackground } = require("./helpers");
const { EXEC_EXPECT_IGNORED_NOTE } = await import("../src/sw/sw-exec-task.ts");

const T = { timeout: 15000 };
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
const SITE = { id: 7, url: "https://site.example/page", title: "Site" };
const config = { chatUrl: "http://host/api/chat/completions", apiKey: "sk-test", model: "default-model", apiFormat: "openai", ocrModel: "", debugMode: "off" };

/**
 * A worker-built run on an approved page whose model calls exec with `args`, then answers; the person approves it.
 * `strict`: the page reports it blocks eval, so the worker re-runs the approved source through the debugger.
 * @returns the text of the last tool message the model was sent
 */
async function execRun(args, { strict = false, cfg = {}, world } = {}) {
    let turns = 0, bg, sent = null;
    bg = loadBackground({
        config: { ...config, autoApproveReadonly: false, ...cfg }, openTabs: [SITE], local: { ml_site_always: ["https://site.example"] },
        onDebuggerCommand: (method) => (method === "Runtime.evaluate" ? { result: { value: { __mlWrapped: true, v: "CDP-RAN", logs: [] } } } : undefined),
        onFetch: (call) => {
            if (!call.url.includes("/chat/completions")) return jsonResponse({});
            const msgs = call.body.messages;
            if (turns++ === 0) return jsonResponse({ choices: [{ message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "exec", arguments: JSON.stringify(world ? { ...args, world } : args) } }] } }] });
            const tr = [...msgs].reverse().find((m) => m.role === "tool");
            sent = tr ? (typeof tr.content === "string" ? tr.content : JSON.stringify(tr.content)) : null;
            return jsonResponse({ choices: [{ message: { content: "done" } }] });
        },
        onTabMessage: async (_t, msg) => {
            if (msg.type === "ADOPT_RUN_NOW") return { pageInfo: "" };
            if (msg.type === "ML_DEBUG_TO_PAGE" && msg.event?.awaitingApproval) void bg.send({ type: "SET_APPROVAL", payload: { runId: msg.event.id, seq: msg.event.seq, decision: true } });
            if (msg.type !== "RUN_TOOL_IN_PAGE") return undefined;
            if (msg.payload.finish) return { result: "" };
            if (msg.payload.renderOnly || msg.payload.precheck || msg.payload.readonlyTry) return {};
            return strict ? { result: "This page blocks main-world eval (CSP / Trusted Types).", cdpExec: { source: String(msg.payload.args?.js || "") } } : { result: "FROM THE PAGE" };
        },
    });
    await bg.context.__mlStartUserRunForTest(7, { task: "run it", hud: "quiet", surface: "hud" });
    for (let i = 0; i < 400 && sent === null; i++) await new Promise((r) => setTimeout(r, 0));
    await flush(20);
    assert.notEqual(sent, null, "the model was sent the exec's result");
    return sent;
}

// --- the expect_ms note on a page's-world exec ---

test("a main-world exec given expect_ms is told it was ignored; the same exec without it is not", T, async () => {
    // No isolation available (CDP off, no user scripts) and a plain script: the page's own world.
    const cfg = { cdp: false };
    const withMs = await execRun({ js: "window.a = 1; return 'x'", expect_ms: 5000 }, { cfg });
    assert.ok(withMs.includes("FROM THE PAGE"), `positive control: the page's answer reached the model: ${withMs}`);
    assert.ok(withMs.includes(EXEC_EXPECT_IGNORED_NOTE), `the note is missing: ${withMs}`);
    const without = await execRun({ js: "window.a = 1; return 'x'" }, { cfg });
    assert.ok(without.includes("FROM THE PAGE") && !without.includes(EXEC_EXPECT_IGNORED_NOTE), `a note without expect_ms: ${without}`);
});

test("a strict-page exec re-run through the debugger in the main world, given expect_ms, is told it was ignored; without it, not", T, async () => {
    const cfg = { cdp: true };
    const withMs = await execRun({ js: "window.a = 1; return 'x'", expect_ms: 5000 }, { strict: true, cfg, world: "page" });
    assert.ok(withMs.includes("CDP-RAN"), `positive control: the debugger ran it: ${withMs}`);
    assert.ok(withMs.includes(EXEC_EXPECT_IGNORED_NOTE), `the note is missing: ${withMs}`);
    const without = await execRun({ js: "window.a = 1; return 'x'" }, { strict: true, cfg, world: "page" });
    assert.ok(without.includes("CDP-RAN") && !without.includes(EXEC_EXPECT_IGNORED_NOTE), `a note without expect_ms: ${without}`);
});

test("an exec that went to the isolated world is not told expect_ms was ignored (the lease takes it)", T, async () => {
    // `ml.current` forces the isolated world (exec-routing.ts); CDP is the isolation offered. A short script settles
    // inside its lease, so it answers inline and carries no ignored-note.
    const r = await execRun({ js: "return ml.current ? 1 : 0", expect_ms: 5000 }, { cfg: { cdp: true } });
    assert.ok(!r.includes(EXEC_EXPECT_IGNORED_NOTE), `an isolated exec carried the page-world note: ${r}`);
});
