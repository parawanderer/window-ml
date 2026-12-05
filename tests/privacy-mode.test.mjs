// privacy-mode.test.mjs — privacy mode (docs/spec/PRIVACY_MODE.md): the switch's state in sw-privacy.ts (parsing, the cold read, tab events,
// the restart's URL matching, no URL in the clear) and the choke points loadable under a mocked chrome (gates 1, 2, 3, 6, 9).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

// --- a scripted chrome: two storage areas that keep every write, tab events the tests fire, spies on the gated calls ---
let L, S, writes, getGate, getFails, sessionFails, openTabs, calls;
const listeners = { changed: [], removed: [], replaced: [], created: [], updated: [] };
const pick = (m, k) => (k == null ? { ...m } : Object.fromEntries((Array.isArray(k) ? k : typeof k === "string" ? [k] : Object.keys(k)).filter((x) => x in m).map((x) => [x, structuredClone(m[x])])));
const area = (name, get) => ({
    get: async (k) => get(k, () => pick(name === "local" ? L : S, k)),
    set: async (o) => { writes.push(JSON.stringify(o)); Object.assign(name === "local" ? L : S, structuredClone(o)); },
    remove: async (k) => { for (const x of [].concat(k)) delete (name === "local" ? L : S)[x]; },
});
const ev = (list) => ({ addListener: (f) => list.push(f) });
globalThis.chrome = {
    storage: {
        local: area("local", async (k, read) => { if (getGate) await getGate; if (getFails) throw new Error("storage unavailable"); return read(); }),
        session: area("session", async (k, read) => { if (sessionFails) throw new Error("session storage unavailable"); return read(); }),
        sync: area("sync", async (k, read) => ({})),
        onChanged: ev(listeners.changed),
    },
    runtime: { getManifest: () => ({ version: "0" }), onMessage: { addListener() {} }, id: "x", getURL: (p) => `chrome-extension://x/${p}` },
    permissions: { contains: async () => true },
    debugger: { attach: async (...a) => { calls.attach.push(a); }, detach: async (...a) => { calls.detach.push(a); }, onDetach: ev([]), onEvent: ev([]) },
    windows: { getLastFocused: async () => ({ focused: true, incognito: false, tabs: openTabs.map((t) => ({ active: true, ...t })) }) },
    tabs: {
        query: async () => openTabs.map((t) => ({ ...t })),
        get: async (id) => { calls.tabsGet.push(id); const t = openTabs.find((x) => x.id === id); if (!t) throw new Error("No tab with id"); return { status: "complete", ...t }; },
        sendMessage: async (...a) => { calls.send.push(a); return calls.onSend ? calls.onSend(...a) : { ok: true }; },
        reload: async () => {},
        captureVisibleTab: async () => "data:image/png;base64,AAAA",
        onRemoved: ev(listeners.removed), onReplaced: ev(listeners.replaced), onCreated: ev(listeners.created), onUpdated: ev(listeners.updated),
    },
};

// sw-privacy -> sw-runs -> ... -> sw-cdp -> sw-privacy is an import cycle; sw-cdp registers its listener at its first attach,
// not at load, so either may be entered first (the last test loads sw-privacy.ts first in a child process).
const { ensureDebuggerAttached, cdpEval } = await import("../src/sw/sw-cdp.ts");
const P = await import("../src/sw/sw-privacy.ts");
const { delegateSend } = await import("../src/sw/delegate-send.ts");
const { captureOwnTab, NOT_SHOWING } = await import("../src/sw/sw-capture.ts");
const { pageRefusal } = await import("../src/sw/sw-site-access.ts");
const { readFocus } = await import("../src/sw/sw-focus.ts");
const { PAGE_STARTED_TYPES } = await import("../src/page-relay.ts");

const KEY = P.PRIVACY_KEY, MARK = P.PRIVACY_SESSION_KEY;
/** Wait for the worker's queued writes (privacyState waits for them), then let storage.onChanged's listeners run. */
/** A few turns of the event loop, for a test that holds the storage read open (flush would wait on it forever). */
const turns = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
const flush = async () => { await P.privacyState(); for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); await P.privacyState(); };
const fire = (name, ...a) => { for (const f of listeners[name]) f(...a); };
/** The person turns the switch to `v`: stored, and told to the worker as the browser does. */
const setSwitch = async (v) => {
    const old = L[KEY];
    L[KEY] = structuredClone(v);
    fire("changed", { [KEY]: { oldValue: old, newValue: v } }, "local");
    await flush();
};
const on = (tabs, extra = {}) => ({ all: false, tabs, urls: {}, pending: [], ...extra });
const stored = () => P.parsePrivacy(L[KEY]);
const BANK = "https://bank.example/account?id=123";

beforeEach(async () => {
    // A write the last test queued (a cover's hash) must land before the reset, or it re-fills the copy under this one.
    getGate = null;
    await P.privacyState().catch(() => undefined);
    L = {}; S = { [MARK]: true }; writes = []; getGate = null; getFails = false; sessionFails = false; openTabs = [];
    calls = { attach: [], detach: [], tabsGet: [], send: [], onSend: null };
    P.__resetPrivacyCopy();
});

// --- parsePrivacy: absent is off, anything unreadable is on for every tab ---

test("parsePrivacy: an absent value is off", () => {
    assert.deepEqual(P.parsePrivacy(undefined), { all: false, tabs: [], urls: {}, pending: [] });
});

test("parsePrivacy: every malformed shape fails closed (all tabs on)", () => {
    const H = "a".repeat(64);
    const bad = {
        null: null, string: "on", number: 1, true: true, array: [], "empty object": {},
        "all not boolean": { all: "yes", tabs: [] }, "tabs missing": { all: false },
        "tabs not an array": { all: false, tabs: "3" }, "non-integer tab": { all: false, tabs: [3, 1.5] },
        "string tab": { all: false, tabs: ["3"] }, "null tab": { all: false, tabs: [null] },
        "urls array": { all: false, tabs: [], urls: [H] },
        "urls not a hash": { all: false, tabs: [3], urls: { 3: "https://bank.example/" } },
        "urls short hash": { all: false, tabs: [3], urls: { 3: "abc" } },
        "urls uppercase hash": { all: false, tabs: [3], urls: { 3: "A".repeat(64) } },
        "urls number": { all: false, tabs: [3], urls: { 3: 5 } },
        "pending not an array": { all: false, tabs: [], pending: H },
        "pending a URL": { all: false, tabs: [], pending: ["https://bank.example/"] },
        "urls null": { all: false, tabs: [3], urls: null }, "pending null": { all: false, tabs: [], pending: null },
    };
    for (const [name, v] of Object.entries(bad)) assert.deepEqual(P.parsePrivacy(v), { all: true, tabs: [], urls: {}, pending: [] }, name);
});

test("parsePrivacy: a readable value is kept, de-duplicated, and its restart fields are optional", () => {
    const H = "b".repeat(64);
    assert.deepEqual(P.parsePrivacy({ all: false, tabs: [3, 3, 4] }), { all: false, tabs: [3, 4], urls: {}, pending: [] });
    assert.deepEqual(P.parsePrivacy({ all: false, tabs: [3], urls: { 3: H, 9: H }, pending: [H, H] }), { all: false, tabs: [3], urls: { 3: H }, pending: [H] });
});

// --- a cold worker waits for storage; a failed read is covered ---

test("a cold worker's first tabCovered waits for the storage read and answers true", async () => {
    L[KEY] = on([7]);
    let release; getGate = new Promise((r) => { release = r; });
    let answered;
    const p = P.tabCovered(7).then((v) => { answered = v; return v; });
    await turns();
    assert.equal(answered, undefined, "still waiting for the read");
    release();
    assert.equal(await p, true);
    assert.equal(await P.tabCovered(8), false);
});

test("a storage.local.get that rejects covers every tab", async () => {
    getFails = true;
    assert.equal(await P.tabCovered(7), true);
    assert.equal(await P.tabCovered(null), true);
    assert.equal(await P.sessionCovered(), true);
});

// --- storage.onChanged keeps the copy current and tells the listeners ---

test("storage.onChanged updates the copy and calls the onPrivacyChange listeners", async () => {
    assert.equal(await P.tabCovered(3), false);
    const seen = [];
    const off = P.onPrivacyChange((s) => seen.push(s));
    await setSwitch(on([3]));
    assert.equal(await P.tabCovered(3), true);
    assert.deepEqual(seen.at(-1).tabs, [3]);
    await setSwitch({ all: true, tabs: [], urls: {}, pending: [] });
    assert.equal(await P.tabCovered(99), true);
    assert.equal(seen.at(-1).all, true);
    off();
    const n = seen.length;
    L[KEY] = undefined; delete L[KEY];
    fire("changed", { [KEY]: { newValue: undefined } }, "local");
    assert.equal(await P.tabCovered(3), false, "key removed means off");
    assert.equal(seen.length, n, "a removed listener is not called");
});

test("storage.onChanged ignores another area and another key", async () => {
    assert.equal(await P.tabCovered(3), false);
    fire("changed", { [KEY]: { newValue: on([3]) } }, "session");
    fire("changed", { other: { newValue: 1 } }, "local");
    assert.equal(await P.tabCovered(3), false);
});

// --- the worker keeps the choice attached to the same tabs ---

test("tabs.onRemoved drops the id and its URL hash", async () => {
    openTabs = [{ id: 3, url: BANK }];
    await setSwitch(on([3, 4]));
    assert.ok(stored().urls[3], "the hash was taken at once");
    fire("removed", 3);
    await flush();
    assert.deepEqual(stored().tabs, [4]);
    assert.equal(stored().urls[3], undefined);
    assert.equal(await P.tabCovered(3), false);
});

test("tabs.onReplaced moves the entry and its hash to the new id", async () => {
    openTabs = [{ id: 3, url: BANK }];
    await setSwitch(on([3]));
    const h = stored().urls[3];
    assert.match(h, /^[0-9a-f]{64}$/);
    fire("replaced", 30, 3);
    await flush();
    assert.deepEqual(stored().tabs, [30]);
    assert.deepEqual(stored().urls, { 30: h });
    assert.equal(await P.tabCovered(3), false);
    assert.equal(await P.tabCovered(30), true);
});

test("a tab created with the openerTabId of a covered tab is covered; one opened from an uncovered tab is not", async () => {
    await setSwitch(on([3]));
    fire("created", { id: 40, openerTabId: 3 });
    fire("created", { id: 41, openerTabId: 5 });
    await flush();
    assert.equal(await P.tabCovered(40), true);
    assert.equal(await P.tabCovered(41), false);
});

// --- a restart: ids are new, the URL hash finds the tab again ---

/** A stored switch for tab 5 on `url`, as a prior session left it, with the marker cleared (a new browser session). */
const stage = async (url, extra = {}) => {
    const h = await P.urlHash(url);
    L[KEY] = on([5], { urls: { 5: h }, ...extra });
    delete S[MARK];
    P.__resetPrivacyCopy();
    return h;
};

test("restart: an entry whose tab id is gone is covered under the open tab whose URL hash matches", async () => {
    const h = await stage(BANK);
    openTabs = [{ id: 9, url: BANK }, { id: 10, url: "https://other.example/" }];
    assert.equal(await P.tabCovered(9), true);
    assert.equal(await P.tabCovered(10), false);
    assert.equal(await P.tabCovered(5), false, "the old id is gone");
    assert.deepEqual(stored().urls, { 9: h });
    assert.deepEqual(stored().pending, [h]);
    assert.equal(S[MARK], true, "the session is marked seen");
});

test("restart: two open tabs on the URL are both covered", async () => {
    await stage(BANK);
    openTabs = [{ id: 9, url: BANK }, { id: 12, url: BANK }, { id: 13, url: "https://other.example/" }];
    assert.equal(await P.tabCovered(9), true);
    assert.equal(await P.tabCovered(12), true);
    assert.equal(await P.tabCovered(13), false);
});

test("restart: a restored tab still loading is matched by its pendingUrl", async () => {
    await stage(BANK);
    openTabs = [{ id: 9, url: "", pendingUrl: BANK }];
    assert.equal(await P.tabCovered(9), true);
});

test("restart: an unmatched entry stays pending, and a tab created later (pendingUrl) or updated (url) on that URL is covered", async () => {
    const h = await stage(BANK);
    openTabs = [];
    assert.equal(await P.tabCovered(5), false);
    assert.deepEqual(stored().tabs, []);
    assert.deepEqual(stored().pending, [h]);
    fire("created", { id: 11, pendingUrl: BANK });
    await flush();
    assert.equal(await P.tabCovered(11), true, "onCreated with pendingUrl");
    fire("updated", 12, { url: BANK });
    await flush();
    assert.equal(await P.tabCovered(12), true, "onUpdated with url");
    fire("updated", 13, { url: "https://other.example/" });
    await flush();
    assert.equal(await P.tabCovered(13), false);
});

test("restart: at the NEXT new session an entry still pending is dropped", async () => {
    await stage(BANK);
    openTabs = [];
    await P.tabCovered(1);
    assert.equal(stored().pending.length, 1);
    delete S[MARK];
    P.__resetPrivacyCopy();
    await P.tabCovered(1);
    assert.deepEqual(stored().pending, []);
    openTabs = [{ id: 9, url: BANK }];
    fire("created", { id: 9, url: BANK });
    await flush();
    assert.equal(await P.tabCovered(9), false, "nothing is left to match");
});

test("restart: a listed tab whose id is still open is kept (an extension reload), whatever its URL", async () => {
    await stage(BANK);
    const moved = "https://bank.example/elsewhere";
    openTabs = [{ id: 5, url: moved }, { id: 9, url: BANK }];
    assert.equal(await P.tabCovered(5), true);
    assert.equal(await P.tabCovered(9), false, "the entry is the live tab, not a URL match");
    assert.deepEqual(stored().urls, { 5: await P.urlHash(moved) });
    assert.deepEqual(stored().pending, []);
});

test("restart: an entry kept on its id takes no part in the match, so a reload covers exactly what was covered", async () => {
    const h = await stage(BANK);
    // An extension reload: the marker is gone, tab 5 is still open on the bank, and tab 9 is an uncovered tab on the same URL.
    openTabs = [{ id: 5, url: BANK }, { id: 9, url: BANK }];
    assert.equal(await P.tabCovered(5), true);
    assert.equal(await P.tabCovered(9), false, "a clone of a kept tab is not newly covered by the reload");
    assert.deepEqual(stored(), on([5], { urls: { 5: h } }), "nothing is left pending for a later tab on that URL to match");
    openTabs.push({ id: 11, url: BANK });
    fire("created", { id: 11, url: BANK });
    await flush();
    assert.equal(await P.tabCovered(11), false);
});

test("restart: a session marker that cannot be read counts as a new session; entries already pending are kept", async () => {
    const h = await stage(BANK, { pending: ["f".repeat(64)] });
    S[MARK] = true;
    sessionFails = true;
    openTabs = [{ id: 9, url: BANK }];
    assert.equal(await P.tabCovered(9), true, "the restored tab is matched");
    assert.deepEqual(stored().pending.sort(), [h, "f".repeat(64)].sort(), "the old pending entry is not dropped");
});

test("restart: with the session marker present nothing is re-matched", async () => {
    const h = await stage(BANK);
    S[MARK] = true;
    openTabs = [{ id: 9, url: BANK }];
    assert.equal(await P.tabCovered(5), true);
    assert.equal(await P.tabCovered(9), false);
    assert.deepEqual(stored(), on([5], { urls: { 5: h } }));
});

// --- a gate asked while a tab event's write is in flight waits for it ---

test("a gate asked right after a tab opens from a covered tab answers covered, with no wait in between", async () => {
    openTabs = [{ id: 3, url: BANK }];
    await setSwitch(on([3]));
    fire("created", { id: 7, openerTabId: 3, pendingUrl: "https://bank.example/popup" });
    assert.equal(await P.tabCovered(7), true);
});

/** How many microtask turns `p` takes to settle, up to 200: past that it waits on a macrotask (storage), which a microtask
 *  loop would starve forever. */
const hops = async (p) => { let done = false, n = 0; p.then(() => { done = true; }, () => { done = true; }); while (!done && n < 200) { n++; await null; } return n; };
/** The read alone, in the gate's shape: what a gate cost before the write queue existed. */
const readAlone = () => (async () => (await Promise.resolve({ all: false, tabs: [] })).all)();

test("with no write queued a gate settles in the turns of the read alone, switch off or covering another tab: turning the gates on reorders nothing on a run's path", async () => {
    // The ordering a run's start and end rely on (a busy steer judged busy, run-start.test.mjs) is decided in microtasks:
    // a gate that waited on an empty queue moved that send past the turn's end.
    await P.privacyState();
    assert.equal(await hops(P.tabCovered(5)), await hops(readAlone()), "switch off");
    await setSwitch(on([3]));
    assert.equal(await hops(P.tabCovered(5)), await hops(readAlone()), "on for another tab");
    // Control: a write queued (a tab opened from the covered one) is waited for, so the same gate takes longer.
    openTabs = [{ id: 3, url: BANK }];
    fire("created", { id: 7, openerTabId: 3, pendingUrl: "https://bank.example/popup" });
    assert.ok(await hops(P.tabCovered(5)) > await hops(readAlone()), "a queued write is waited for");
});

test("restart: a tab event before any gate on a cold worker does not stand in for the restart match", async () => {
    await stage(BANK);
    openTabs = [{ id: 9, url: BANK }];
    // An event that WRITES (one for the stored entry's id): without the match first, it would fill the copy from storage.
    fire("updated", 5, { url: "https://other.example/" });
    assert.equal(await P.tabCovered(9), true, "the restored tab is matched");
    assert.equal(S[MARK], true);
});

// --- no URL in the clear ---

test("nothing written to chrome.storage names a URL or its host", async () => {
    openTabs = [{ id: 3, url: BANK }, { id: 4, url: "https://bank.example/other?secret=1" }];
    await setSwitch(on([3]));
    fire("updated", 3, { url: "https://bank.example/statement?id=999" });
    fire("created", { id: 6, openerTabId: 3, pendingUrl: "https://bank.example/popup?token=abc" });
    await flush();
    assert.equal(await P.tabCovered(6), true);
    assert.match(stored().urls[3], /^[0-9a-f]{64}$/, "positive control: a hash was stored");
    const all = JSON.stringify({ L, S, writes });
    for (const needle of ["bank.example", "account", "id=123", "statement", "secret", "token=abc", "https://"]) assert.ok(!all.includes(needle), needle);
});

test("a covered tab's URL refresh updates its hash, so a restart matches the latest URL", async () => {
    const first = "https://bank.example/first", latest = "https://bank.example/latest";
    openTabs = [{ id: 3, url: first }];
    await setSwitch(on([3]));
    const h1 = stored().urls[3];
    fire("updated", 3, { url: latest });
    await flush();
    const h2 = stored().urls[3];
    assert.notEqual(h2, h1);
    assert.equal(h2, await P.urlHash(latest));
    delete S[MARK];
    P.__resetPrivacyCopy();
    openTabs = [{ id: 20, url: first }, { id: 21, url: latest }];
    assert.equal(await P.tabCovered(21), true);
    assert.equal(await P.tabCovered(20), false);
});

// --- what the model reads ---

test("PRIVACY_REFUSAL names no tab, URL or gate; privacyRefusal returns it; refuseIfCovered throws PrivacyRefused with exactly it", async () => {
    assert.doesNotMatch(P.PRIVACY_REFUSAL, /\d|https?:|tab \d|delegate|cdp|capture/i);
    assert.equal(P.privacyRefusal("cdp", { tabId: 7 }), P.PRIVACY_REFUSAL);
    await setSwitch(on([7]));
    const e = await P.refuseIfCovered("capture", 7).then(() => null, (x) => x);
    assert.ok(e instanceof P.PrivacyRefused);
    assert.equal(e.message, P.PRIVACY_REFUSAL);
    assert.equal(await P.refuseIfCovered("capture", 8), undefined, "an uncovered tab passes");
});

// --- gate 1: delegateSend ---

test("gate 1: delegateSend to a covered tab rejects with PRIVACY_REFUSAL and never sends", async () => {
    openTabs = [{ id: 7, url: BANK }];
    await setSwitch(on([7]));
    const e = await delegateSend(7, { type: "X" }).then(() => null, (x) => x);
    assert.equal(e?.message, P.PRIVACY_REFUSAL);
    assert.equal(calls.send.length, 0);
});

test("gate 1: an answer that arrives after the switch covers the tab is dropped", async () => {
    openTabs = [{ id: 8, url: BANK }];
    assert.equal(await delegateSend(8, { type: "X" }).then((a) => a.ok), true, "positive control: an uncovered tab answers");
    calls.send.length = 0;
    calls.onSend = async () => { await setSwitch(on([8])); return { secret: "page text" }; };
    const e = await delegateSend(8, { type: "X" }).then((a) => a, (x) => x);
    assert.equal(calls.send.length, 1, "it was sent while uncovered");
    assert.equal(e?.message, P.PRIVACY_REFUSAL);
});

// --- gate 2: the debugger ---

test("gate 2: ensureDebuggerAttached on a covered tab answers PRIVACY_REFUSAL and never attaches", async () => {
    assert.deepEqual(await ensureDebuggerAttached(19), { ok: true }, "positive control");
    await setSwitch(on([20]));
    assert.deepEqual(await ensureDebuggerAttached(20), { error: P.PRIVACY_REFUSAL });
    assert.deepEqual(calls.attach.map((a) => a[0].tabId), [19]);
});

test("gate 2: a CDP exec on a covered tab answers the fixed text alone, never wrapped as a debugger conflict", async () => {
    await setSwitch(on([21]));
    assert.deepEqual(await cdpEval(21, "doc-21", "1"), { error: P.PRIVACY_REFUSAL });
    assert.ok(!calls.attach.some((a) => a[0].tabId === 21), "never attached");
});

test("gate 2: turning the switch on releases an attached covered tab only", async () => {
    assert.deepEqual(await ensureDebuggerAttached(21), { ok: true });
    assert.deepEqual(await ensureDebuggerAttached(22), { ok: true });
    await setSwitch(on([21]));
    assert.deepEqual(calls.detach.map((a) => a[0].tabId), [21]);
});

// --- gate 3: the screenshot ---

test("gate 3: captureOwnTab on a covered tab rejects with the fixed text before chrome.tabs.get", async () => {
    openTabs = [{ id: 30, active: false, windowId: 1, url: BANK }];
    await setSwitch(on([30]));
    calls.tabsGet.length = 0;
    const e = await captureOwnTab(30).then(() => null, (x) => x);
    assert.equal(e?.message, P.PRIVACY_REFUSAL);
    assert.notEqual(e?.message, NOT_SHOWING);
    assert.equal(calls.tabsGet.length, 0);
    // positive control: an uncovered, hidden tab reaches tabs.get and is told it is not showing
    openTabs.push({ id: 31, active: false, windowId: 1, url: "https://x.example/" });
    const e2 = await captureOwnTab(31).then(() => null, (x) => x);
    assert.equal(e2?.message, NOT_SHOWING);
    assert.deepEqual(calls.tabsGet, [31]);
});

// --- gate 9: the router's origin gate ---

test("gate 9: pageRefusal for a covered tab on an APPROVED origin is byte-equal to an unapproved origin's refusal", async () => {
    const type = [...PAGE_STARTED_TYPES][0];
    const origin = "https://bank.example";
    const sender = (tabId, o = origin) => ({ tab: { id: tabId, url: `${o}/p` }, url: `${o}/p`, origin: o, frameId: 0 });
    L.ml_site_schema = 2; L.ml_site_always = [origin]; L.ml_site_agents = {};
    assert.equal(await pageRefusal(type, sender(50)), null, "positive control: approved and uncovered passes");
    await setSwitch(on([50], { ...L }));   // keep the lists beside it
    L.ml_site_always = [origin];
    const covered = await pageRefusal(type, sender(50));
    const unapproved = await pageRefusal(type, sender(51, "https://other.example"));
    assert.equal(typeof covered, "string");
    assert.equal(covered, `Refused: ${origin} is not approved to use window.ml. Allow it from the extension's toolbar button.`);
    assert.equal(unapproved, `Refused: https://other.example is not approved to use window.ml. Allow it from the extension's toolbar button.`);
    assert.equal(covered.replace(origin, "ORIGIN"), unapproved.replace("https://other.example", "ORIGIN"));
    assert.ok(!covered.includes(P.PRIVACY_REFUSAL));
    assert.equal(await pageRefusal(type, sender(52)), null, "another tab on the approved origin still passes");
});

// --- gate 6: the user-focus line ---

test("gate 6: readFocus with a covered tab in front answers as unknown focus (null), so the line cannot tell it from no information", async () => {
    openTabs = [{ id: 60, url: BANK, title: "Balance 12,345" }];
    assert.match(JSON.stringify(await readFocus()), /bank\.example/, "positive control: an uncovered tab is reported");
    await setSwitch(on([60]));
    const out = JSON.stringify(await readFocus());
    assert.equal(out, "null", out);
});

// --- the import cycle sw-privacy -> sw-runs -> ... -> sw-cdp -> sw-privacy ---

test("sw-privacy.ts can be the first module loaded (sw-cdp's top-level onPrivacyChange must not hit a TDZ)", () => {
    const code = `globalThis.chrome = { storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {} } }, runtime: { getManifest: () => ({ version: "0" }), onMessage: { addListener() {} }, id: "x", getURL: (p) => p }, tabs: {} };
        await import("./src/sw/sw-privacy.ts"); await import("./src/sw/sw-cdp.ts");`;
    const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { encoding: "utf8", cwd: new URL("..", import.meta.url) });
    assert.equal(r.status, 0, r.stderr.split("\n").slice(0, 6).join("\n"));
});
