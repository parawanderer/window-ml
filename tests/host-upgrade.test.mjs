// host-upgrade.test.mjs — a person who has the process host from before 0.12 installed (its manifest under the old name,
// `com.parawanderer.window_ml_host`) and gets this build of the extension, which asks only for `dev.wander.window_ml_host`.
// The old host never answers the new name, so what they see is the worker's stored memory of it (seen, its version)
// meeting a hello that fails: Settings and the attention list must tell them to UPDATE, never that no host exists.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";
const require_ = createRequire(import.meta.url);
const { jsonResponse, loadBackground } = require_("./helpers");

const OLD_NAME = "com.parawanderer.window_ml_host";
const SETTINGS = { url: "chrome-extension://test/sidebar.html" };
const PAGE = { url: "chrome-extension://test/chat.html" };
const config = { chatUrl: "http://host/api/chat/completions", apiKey: "sk-test", model: "default-model", apiFormat: "openai", ocrModel: "", shellEnabled: true, shellRoots: ["/Users/me/src/proj"] };
/** What the worker before the rename stored after a 0.11.0 host said hello: the fixture of the old state. */
const OLD_LOCAL = { shellHostSeen: true, shellHostVersion: "0.11.0" };
const T = { timeout: 10000 };

let h, render, doc, ShellSectionBody;
before(async () => {
    const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://extension.test/" });
    doc = dom.window.document;
    globalThis.window = dom.window; globalThis.document = doc; globalThis.Node = dom.window.Node;
    // The section reads this install's id for the line; nothing here sends a message (the status is given).
    globalThis.chrome = { runtime: { id: "abcdefghijklmnopabcdefghijklmnop" } };
    ({ h, render } = require_("preact"));
    ({ ShellSectionBody } = await import("../src/sidebar/settings/shell-section.tsx"));
});

/** The worker with the old install's stored state, and a machine where only the OLD name is registered. */
function upgraded() {
    const asked = [];
    const bg = loadBackground({
        config, local: { ...OLD_LOCAL },
        // The old host's manifest is the only one on disk: the browser finds nothing under any other name.
        onNative: (name) => { asked.push(name); return name === OLD_NAME ? () => { throw new Error("the old name was asked for"); } : null; },
        onFetch: () => jsonResponse({ data: [{ id: "default-model" }] }),
    });
    return { bg, asked };
}

// --- the upgrade: an old host installed, this build of the extension ---
test("the worker asks only for the new name, and reports the old host as outdated and not answering", T, async () => {
    const { bg, asked } = upgraded();
    const { data } = await bg.send({ type: "SHELL_STATUS", payload: { probe: true } }, SETTINGS);
    assert.deepEqual([...new Set(asked)], ["dev.wander.window_ml_host"], "the old name is never asked for");
    assert.equal(data.ready, false);
    assert.equal(data.hostAnswers, false);
    assert.equal(data.hostVersion, "0.11.0", "the version the old host last reported, from storage");
    assert.equal(data.hostOutdated, true);
});

test("the attention list offers the update, and not 'connect window-ml-host' beside it", T, async () => {
    const { bg } = upgraded();
    const port = bg.connect("ml-sessions", PAGE);
    port.send({ type: "sessions" }); // subscribed to the index, so the test can see the session arrive
    const attention = () => port.messages.filter((m) => m.type === "runtime").at(-1)?.runtime.capabilities.attention ?? [];
    await bg.send({ type: "SHELL_STATUS", payload: { probe: true } }, SETTINGS);
    // A first session, so the "connect" suggestion would be offered to someone who never had a host.
    const event = { kind: "agent", id: "ffff0009", ts: 1, save: false, session: { hash: "ffff0009", turn: 0 }, task: "look it up", model: "m", maxSteps: 5, config: null };
    void bg.send({ type: "ML_DEBUG_EVENT", event }, { tab: { id: 7, url: "https://site7.example/", title: "Site 7" }, url: "https://site7.example/" });
    // Wait for the session to be INDEXED (the worker only suggests connecting once one exists), then for the list to
    // stop changing: asserting before the index has the session would pass with or without the rule under test.
    const indexed = () => port.messages.some((m) => m.type === "index" && m.update.type === "upsert" && m.update.session.id.hash === "ffff0009");
    for (let i = 0; i < 100 && !indexed(); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(indexed(), "the session reached the index");
    for (let seen = -1, i = 0; i < 50 && seen !== port.messages.length; i++) { seen = port.messages.length; await new Promise((r) => setTimeout(r, 50)); }
    assert.ok(attention().includes("host-outdated"), JSON.stringify(attention()));
    assert.ok(!attention().includes("host-not-connected"), JSON.stringify(attention()));
});

test("Settings shows the update line with both versions, never 'No process host answers yet'", T, async () => {
    const { bg } = upgraded();
    const { data } = await bg.send({ type: "SHELL_STATUS", payload: { probe: true } }, SETTINGS);
    const root = doc.getElementById("root");
    render(h(ShellSectionBody, { c: config, setField: () => {}, initial: data, platform: { os: "mac", arch: "arm64" } }), root);
    const text = root.textContent;
    assert.match(text, new RegExp(`window-ml-host 0\\.11\\.0 was installed here and no longer answers\\. This version of window\\.ml needs ${data.pinnedHostVersion.replace(/\./g, "\\.")}\\.`));
    assert.match(text, /Paste this in a terminal to update it, then reload the extension\./);
    assert.ok(!text.includes("No process host answers yet"), text);
    assert.ok(!text.includes("No host answered."), text);
    assert.ok(root.querySelector(".shell-install"), "the install line is drawn");
    render(null, root);
});

// --- the same section for someone who never had a host: unchanged ---
test("a profile where no host ever answered still sees 'No process host answers yet'", T, async () => {
    const bg = loadBackground({ config, onFetch: () => jsonResponse({ data: [{ id: "default-model" }] }) });
    const { data } = await bg.send({ type: "SHELL_STATUS", payload: { probe: true } }, SETTINGS);
    assert.equal(data.hostOutdated, undefined);
    const root = doc.getElementById("root");
    render(h(ShellSectionBody, { c: config, setField: () => {}, initial: data, platform: { os: "mac", arch: "arm64" } }), root);
    assert.match(root.textContent, /No process host answers yet\./);
    assert.ok(!/no longer answers/.test(root.textContent));
    render(null, root);
});
