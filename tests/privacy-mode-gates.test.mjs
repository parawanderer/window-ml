// privacy-mode-gates.test.mjs — privacy mode's remaining choke points (docs/spec/PRIVACY_MODE.md): the isolated world (gate 4), putting scripts in
// (5), a covered tab's URL and env (6), run placement (7) and the person's session (8), each under a mocked chrome that spies on what it must not reach.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

// --- a scripted chrome: storage, tab events and spies on every call a refused gate must never make ---
let L = {}, S = {}, openTabs = [], calls = {};
const listeners = { changed: [] };
const pick = (m, k) => (k == null ? { ...m } : Object.fromEntries((Array.isArray(k) ? k : typeof k === "string" ? [k] : Object.keys(k)).filter((x) => x in m).map((x) => [x, structuredClone(m[x])])));
const area = (name) => ({
    get: async (k) => pick(name === "local" ? L : S, k),
    set: async (o) => { Object.assign(name === "local" ? L : S, structuredClone(o)); },
    remove: async (k) => { for (const x of [].concat(k)) delete (name === "local" ? L : S)[x]; },
});
const ev = () => ({ addListener() {} });
const spy = (name, impl = async () => undefined) => async (...a) => { calls[name].push(a); return impl(...a); };
globalThis.chrome = {
    storage: { local: area("local"), session: area("session"), sync: area("sync"), onChanged: { addListener: (f) => listeners.changed.push(f) } },
    runtime: {
        getManifest: () => ({ version: "0", content_scripts: [{ js: ["content.js"] }] }), onMessage: ev(), id: "x", getURL: (p) => `chrome-extension://x/${p}`,
    },
    permissions: { contains: async () => true },
    debugger: { attach: spy("attach"), detach: spy("detach"), sendCommand: spy("sendCommand"), onDetach: ev(), onEvent: ev() },
    scripting: { executeScript: spy("executeScript", async () => []) },
    userScripts: { configureWorld: spy("configureWorld"), execute: spy("usExecute", async () => [{ result: undefined }]) },
    webNavigation: { getFrame: spy("getFrame", async () => ({ documentId: "doc-1", url: "https://bank.example/" })) },
    tabs: {
        query: async () => openTabs.map((t) => ({ ...t })),
        get: spy("tabsGet", async (id) => { const t = openTabs.find((x) => x.id === id); if (!t) throw new Error("No tab with id"); return { status: "complete", ...t }; }),
        sendMessage: spy("send"), create: spy("create", async () => ({ id: 99 })),
        onRemoved: ev(), onReplaced: ev(), onCreated: ev(), onUpdated: ev(),
    },
};
const realFetch = globalThis.fetch;

const P = await import("../src/sw/sw-privacy.ts");
const { runIsolatedExec, onIsolatedMessage } = await import("../src/sw/sw-isolated-exec.ts");
const { injectRunTools, injectPageScripts, injectForRun } = await import("../src/sw/sw-presence.ts");
const { restoreContentScripts } = await import("../src/sw/sw-page-restore.ts");
const { currentEnv } = await import("../src/sw/sw-current-env.ts");
const { fetchUrlFor } = await import("../src/sw/sw-fetch-url.ts");
const { fetchSheetCsv } = await import("../src/sw/sw-fetch.ts");
const { navigateFromNoTab } = await import("../src/sw/no-tab-nav.ts");
const { moveRun } = await import("../src/sw/move-run.ts");
const { bringHere } = await import("../src/sw/bring-here.ts");
const { startUserRun } = await import("../src/sw/sw-run-start.ts");

const KEY = P.PRIVACY_KEY;
/** Wait for the worker's queued writes (a new cover's hash, an async digest), then let the listeners run. */
const flush = async () => { await P.privacyState(); for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); await P.privacyState(); };
const setSwitch = async (v) => {
    L[KEY] = structuredClone(v);
    for (const f of listeners.changed) f({ [KEY]: { newValue: v } }, "local");
    await flush();
};
const on = (tabs) => ({ all: false, tabs, urls: {}, pending: [] });
const ALL = { all: true, tabs: [], urls: {}, pending: [] };
const BANK = "https://bank.example/account?id=123";
const THIS_TAB = "Privacy mode is on for this tab: no run can use it until it is turned off.";
const ALL_TABS = "Privacy mode is on for all tabs: no run can use a tab until it is turned off.";
const sheet = "https://docs.google.com/spreadsheets/d/abc/export?format=csv";
const refusal = (e) => e?.message;

beforeEach(async () => {
    // A write the last test queued (a cover's hash) must land before the reset, or it re-fills the copy under this one.
    await P.privacyState().catch(() => undefined);
    L = {}; S = { [P.PRIVACY_SESSION_KEY]: true }; openTabs = [{ id: 7, url: BANK, title: "Balance", active: true, windowId: 1 }];
    calls = { attach: [], detach: [], sendCommand: [], executeScript: [], configureWorld: [], usExecute: [], tabsGet: [], getFrame: [], send: [], create: [], fetch: [] };
    P.__resetPrivacyCopy();
    globalThis.fetch = async (...a) => { calls.fetch.push(a); return new Response("x", { status: 200 }); };
});

// --- gate 4: the isolated world ---

const isoCall = (over = {}) => ({ tabId: 7, documentId: "doc-1", runId: "r1", js: "1+1", how: "userScripts", reason: "strict-csp", reads: [], ...over });

test("gate 4: runIsolatedExec on a covered tab returns the fixed text and touches neither userScripts nor the debugger", async () => {
    await setSwitch(on([7]));
    for (const how of ["userScripts", "cdp"]) {
        const r = await runIsolatedExec(isoCall({ how }));
        assert.equal(r.result, P.PRIVACY_REFUSAL, how);
    }
    assert.equal(calls.usExecute.length + calls.configureWorld.length + calls.attach.length + calls.sendCommand.length, 0);
});

test("gate 4: runIsolatedExec on an uncovered tab reaches the world (positive control)", async () => {
    await runIsolatedExec(isoCall());
    assert.ok(calls.usExecute.length > 0);
});

/** The nonce of the call, read from the script the worker puts in the world (it is how the world asks back). */
const nonceOf = (code) => /nonce: "([0-9a-f]{32})"/.exec(code)?.[1];

test("gate 4: a tab covered WHILE the exec runs gets the fixed text, not what the world found", async () => {
    chrome.userScripts.execute = spy("usExecute", async () => { await setSwitch(on([7])); return [{ result: { __mlWrapped: true, ok: true, value: "SECRET", logs: [] } }]; });
    const r = await runIsolatedExec(isoCall());
    assert.equal(r.result, P.PRIVACY_REFUSAL);
    assert.ok(!JSON.stringify(r).includes("SECRET"));
});

test("gate 4: ISO_EXEC_ASK and ISO_EXEC_STREAM from a world on a tab covered while it runs get nothing", async () => {
    const seen = { asks: [], streams: [], pushed: [], served: [] };
    let step = 0;
    chrome.userScripts.execute = spy("usExecute", async (o) => {
        const nonce = nonceOf(o.js[0].code);
        if (!nonce || step++ > 0) return [{ result: undefined }];
        const sender = { tab: { id: 7 }, frameId: 0, documentId: "doc-1" };
        const ask = async () => { let got; const keep = onIsolatedMessage({ type: "ISO_EXEC_ASK", nonce, req: { q: 1 } }, sender, (r) => { got = r; }); await flush(); return { keep, got }; };
        seen.before = await ask();
        onIsolatedMessage({ type: "ISO_EXEC_STREAM", nonce, text: "before" }, sender);
        await setSwitch(on([7]));
        seen.after = await ask();
        onIsolatedMessage({ type: "ISO_EXEC_STREAM", nonce, text: "after" }, sender);
        return [{ result: undefined }];
    });
    await runIsolatedExec(isoCall({ sh: true, serve: async (req) => { seen.served.push(req); return { ok: 1 }; }, onStream: (t) => seen.pushed.push(t) }));
    assert.deepEqual(seen.before.got, { ok: 1 }, "positive control: an uncovered world is served");
    assert.deepEqual(seen.pushed, ["before"], "and streamed to");
    assert.deepEqual(seen.after.got, { error: P.PRIVACY_REFUSAL });
    assert.equal(seen.served.length, 1, "serve is not called for the covered tab");
});

// --- gate 5: putting scripts into a tab ---

test("gate 5: injectRunTools, injectPageScripts, injectForRun and restoreContentScripts on a covered tab reject with the fixed text and inject nothing", async () => {
    await setSwitch(on([7]));
    const rows = { injectRunTools: () => injectRunTools(7), "injectRunTools(doc)": () => injectRunTools(7, "doc-1"), injectPageScripts: () => injectPageScripts(7, "doc-2"), injectForRun: () => injectForRun(7), restoreContentScripts: () => restoreContentScripts(7) };
    for (const [name, f] of Object.entries(rows)) assert.equal(refusal(await f().then(() => null, (e) => e)), P.PRIVACY_REFUSAL, name);
    assert.equal(calls.executeScript.length, 0);
    assert.equal(calls.send.length, 0, "no PAGE_PORT_ARM");
    assert.equal(calls.getFrame.length, 0, "injectForRun reads nothing of the tab's document either");
});

test("gate 5: the same calls on an uncovered tab do inject (positive control)", async () => {
    await injectRunTools(7, "doc-a");
    assert.equal(calls.executeScript.length, 1);
    await injectPageScripts(7, "doc-b");
    assert.ok(calls.send.some((a) => a[1]?.type === "PAGE_PORT_ARM"));
    const n = calls.executeScript.length;
    await restoreContentScripts(7).catch(() => undefined);
    assert.ok(calls.executeScript.length > n);
});

// --- gate 6: a covered tab's URL and env ---

test("gate 6: shownUrl is empty for a covered tab and before the first read, and the URL otherwise", async () => {
    assert.equal(P.shownUrl(7, BANK), "", "before the first read it fails closed");
    await P.tabCovered(7);
    assert.equal(P.shownUrl(7, BANK), BANK);
    await setSwitch(on([7]));
    assert.equal(P.shownUrl(7, BANK), "");
    assert.equal(P.shownUrl(8, "https://x.example/"), "https://x.example/");
    await setSwitch(ALL);
    assert.equal(P.shownUrl(8, "https://x.example/"), "");
});

test("gate 6: currentEnv for a covered tab has page.url empty, approved false, and never calls chrome.tabs.get", async () => {
    L.ml_site_schema = 2; L.ml_site_always = ["https://bank.example"]; L.ml_site_agents = {};
    const open = await currentEnv(7, true);
    assert.equal(open.page.url, BANK, "positive control: uncovered, approved");
    assert.equal(open.page.approved, true);
    await setSwitch(on([7]));
    calls.tabsGet.length = 0;
    const env = await currentEnv(7, true);
    assert.equal(env.page.url, "");
    assert.equal(env.page.approved, false);
    assert.equal(calls.tabsGet.length, 0);
});

// --- gate 7: run placement ---

test("gate 7: startUserRun on a covered tab throws the person's sentence, for \"this tab\" and for \"all tabs\"", async () => {
    await setSwitch(on([7]));
    assert.equal(refusal(await startUserRun(7, { task: "x" }).then(() => null, (e) => e)), THIS_TAB);
    await setSwitch(ALL);
    calls.tabsGet.length = 0;
    assert.equal(refusal(await startUserRun(8, { task: "x" }).then(() => null, (e) => e)), ALL_TABS);
    assert.equal(calls.tabsGet.length, 0);
});

test("gate 7: moveRun and bringHere onto a covered tab answer { refused: <sentence> }", async () => {
    assert.ok(!(await moveRun("run-x", 7)).refused?.startsWith("Privacy"), "positive control: uncovered gets another answer");
    await setSwitch(on([7]));
    assert.deepEqual(await moveRun("run-x", 7), { refused: THIS_TAB });
    assert.deepEqual(await bringHere("hash-x", 7), { refused: THIS_TAB });
    await setSwitch(ALL);
    assert.deepEqual(await moveRun("run-x", 8), { refused: ALL_TABS });
    assert.deepEqual(await bringHere("hash-x", 8), { refused: ALL_TABS });
});

test("gate 7: navigateFromNoTab under \"all tabs\" returns the fixed text and never opens a tab; \"this tab\" does not stop it", async () => {
    await setSwitch(ALL);
    assert.deepEqual(await navigateFromNoTab("r1", "https://example.com/"), { result: P.PRIVACY_REFUSAL });
    assert.equal(calls.create.length, 0);
    await setSwitch(on([7]));
    await navigateFromNoTab("r1", "https://example.com/").catch(() => undefined);
    assert.equal(calls.create.length, 1);
});

// --- gate 8: the person's session ---

test("gate 8: fetchUrlFor under \"all tabs\" refuses rendered and credentialed fetches without fetching; a plain fetch is not refused by privacy", async () => {
    await setSwitch(ALL);
    const caller = { tabId: 7, untrusted: false };
    for (const opt of [{ rendered: true }, { credentials: true }]) {
        assert.deepEqual(await fetchUrlFor({ url: "https://example.com/", ...opt }, caller), { error: P.PRIVACY_REFUSAL }, JSON.stringify(opt));
    }
    assert.equal(calls.fetch.length, 0);
    assert.equal(calls.create.length, 0);
    const plain = await fetchUrlFor({ url: "https://example.com/" }, caller).catch((e) => ({ error: String(e) }));
    assert.notEqual(plain.error, P.PRIVACY_REFUSAL);
});

test("gate 8: fetchUrlFor refuses nothing for privacy when the switch is off or covers only a tab (positive control)", async () => {
    for (const v of [undefined, on([7])]) {
        if (v) await setSwitch(v);
        const r = await fetchUrlFor({ url: "https://example.com/", credentials: true }, { tabId: 7, untrusted: false }).catch((e) => ({ error: String(e) }));
        assert.notEqual(r.error, P.PRIVACY_REFUSAL);
    }
});

test("gate 8: fetchSheetCsv under \"all tabs\" rejects with the fixed text before fetch", async () => {
    await setSwitch(ALL);
    assert.equal(refusal(await fetchSheetCsv(sheet).then(() => null, (e) => e)), P.PRIVACY_REFUSAL);
    assert.equal(calls.fetch.length, 0);
    await setSwitch(on([7]));
    await fetchSheetCsv(sheet).catch(() => undefined);
    assert.ok(calls.fetch.length > 0, "positive control: a tab-only switch lets it go out");
});
