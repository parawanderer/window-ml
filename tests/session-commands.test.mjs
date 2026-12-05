// The local runtime's commands (src/session-commands.ts) against a real SessionIndex and recorded dependencies: which
// existing path each command takes, and which contract error it answers with when it cannot (docs/spec/SESSION_CONTRACT.md
// §Commands).
import test from "node:test";
import assert from "node:assert/strict";
import { SessionIndex } from "../src/session/session-index.ts";
import { createCommandHandler, imageSize, dataUrlBytes, MAX_PINNED, SIDE_CALL_MAX_TOKENS } from "../src/session/session-commands.ts";
import { SESSION_CONTRACT_VERSION } from "../src/session/session-host.ts";

const TAB = 7;
const ev = (hash, kind, over = {}) => ({ kind, id: hash, ts: 1, save: false, session: { hash, turn: 0 }, ...over });
const start = (hash) => ev(hash, "agent", { task: "t", model: "m", maxSteps: 3, config: null });
const sid = (hash, runtime = "local") => ({ runtime, hash });

const b64 = (bytes) => Buffer.from(bytes).toString("base64");
/** A PNG header with a given size (enough bytes for the size to be read). */
const png = (w, h, pad = 0) => "data:image/png;base64," + b64([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, w >>> 24, (w >> 16) & 255, (w >> 8) & 255, w & 255, h >>> 24, (h >> 16) & 255, (h >> 8) & 255, h & 255, 8, 6, 0, 0, 0, ...new Array(pad).fill(0)]);
/** A JPEG with an APP0 segment before its frame header. */
const jpeg = (w, h) => "data:image/jpeg;base64," + b64([0xff, 0xd8, 0xff, 0xe0, 0, 16, ...new Array(14).fill(0), 0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);

/** What the store holds for a session saved only once its ring had been trimmed: the tail, not the whole history. */
const TAIL = Array.from({ length: 4 }, (_, i) => ev("aaaa0002", "agent-step", { step: i + 6, seq: i + 6, tool: "exec", result: String(i + 6) }));

/** A saved session's whole history, as the store holds it: oldest first. */
const STORED = Array.from({ length: 95 }, (_, i) => ev("aaaa0001", "agent-step", { step: i + 1, seq: i + 1, tool: "exec", result: String(i) }));

/** What a saved run would be continued from: its messages and the payload it was started with. */
const AGENT_HISTORY = {
    kind: "agent",
    messages: [{ role: "user", content: "read the headline" }, { role: "assistant", content: "done" }],
    payload: { runId: "aaaa0001", task: "read the headline", systemPrompt: "S", tools: [], model: "m", think: null, maxSteps: 5, rebuild: { toolNames: ["click"], model: "m", driverSees: false, visionModel: null, groundingModel: null, groundingRange: 0, pierceClosed: false, cdp: false, crossOrigin: false } },
};

/** A handler over a fresh index, with every dependency recorded and scriptable. */
function world(over = {}, indexOpts = {}) {
    const index = new SessionIndex({ runtime: "local", spawn: "w1", ...indexOpts });
    const calls = [];
    const rec = (name, ret) => (...args) => { calls.push([name, ...args]); return typeof ret === "function" ? ret(...args) : ret; };
    const deps = {
        runtime: "local", index,
        describe: rec("describe", () => ({ kind: "browser", contractVersion: SESSION_CONTRACT_VERSION, capabilities: { chat: true, agent: true, tabs: true } })),
        removeFromIndex: rec("remove", (id) => index.remove(id.hash)),
        listTabs: rec("listTabs", async () => [{ tabId: TAB, url: "https://a.example/", title: "A", active: true, windowId: 1 }]),
        getTab: rec("getTab", async (id) => (id === TAB ? { tabId: TAB, url: "https://a.example/", title: "A", active: true, windowId: 1 } : null)),
        focusTab: rec("focusTab", async () => true),
        toPage: rec("toPage", async () => "turn"),
        highlight: rec("highlight"),
        steer: rec("steer", false),
        cancelRun: rec("cancelRun", false),
        resolveApproval: rec("resolveApproval", true),
        forgetStored: rec("forgetStored", async () => {}),
        startChat: rec("startChat", async () => "beef0001"),
        sendChat: rec("sendChat", async () => "turn"),
        cancelChat: rec("cancelChat", true),
        setChatModel: rec("setChatModel", async () => true),
        setRunModel: rec("setRunModel", null),
        checkModel: rec("checkModel", async (m) => (m === "m2" || m === "m3" ? null : `this runtime does not offer "${m}"`)),
        remodel: rec("remodel", (hash, model) => { index.setModel(hash, model); }),
        hostsChat: rec("hostsChat", false),
        keepSession: rec("keepSession"),
        listModels: rec("listModels", async () => [{ id: "m", default: true }]),
        pinSession: rec("pinSession", (hash, pinned) => { index.setPinned(hash, pinned); }),
        renameSession: rec("renameSession", (hash, title) => { index.setTitle(hash, title, !!title); }),
        startAgent: rec("startAgent", async () => ({ outcome: "started", hash: "ab120001" })),
        history: rec("history", async () => AGENT_HISTORY),
        storedEvents: rec("storedEvents", async () => STORED),
        adoptSession: rec("adoptSession", async () => "adopted"),
        noteResumed: rec("noteResumed"),
        openTab: rec("openTab", async () => 99),
        startPage: () => "https://start.example/",
        utilityConfigured: () => true,
        sideCall: rec("sideCall", async () => ({ content: "a title", usage: { totalTokens: 5 } })),
        captureTab: rec("captureTab", async () => png(1280, 720)),
        now: () => 42,
        ...over,
    };
    const run = createCommandHandler(deps);
    const named = (n) => calls.filter((c) => c[0] === n);
    return { index, run, calls, named, deps };
}
const code = (r) => (r.ok ? "ok" : r.error.code);

test("every session command refuses a session this runtime does not hold, or another runtime's", async () => {
    const { run, index } = world();
    index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    for (const c of [
        { type: "session.send", session: sid("ffff0000"), text: "hi" },
        { type: "session.cancel", session: sid("aaaa0001", "laptop") },
        { type: "session.continue", session: sid("ffff0000") },
        { type: "session.delete", session: sid("ffff0000") },
        { type: "session.pin", session: sid("ffff0000"), pinned: true },
        { type: "session.rename", session: sid("ffff0000"), title: "x" },
        { type: "approval.answer", session: sid("ffff0000"), seq: 1, decision: "approve" },
        { type: "page.highlight", session: sid("ffff0000"), ref: null },
        { type: "tabs.list", runtime: "laptop" },
        { type: "tab.screenshot", runtime: "local", target: { session: sid("ffff0000") } },
    ]) assert.equal(code(await run(c)), "not-found", c.type);
    assert.equal(code(await run({ type: "session.send", session: "aaaa0001", text: "hi" })), "invalid");
    // A target kind this runtime does not offer answers `unsupported`, so a newer client degrades to a message
    // rather than to a guess.
    assert.equal(code(await run({ type: "agent.start", runtime: "local", task: "hi", target: { kind: "headless" } })), "unsupported");
    assert.equal(code(await run({ type: "nonsense" })), "unsupported");
});

// --- images on a message: one cap on every command (TURN_IMAGES_MAX) ---

test("past eight images a message is refused, naming the cap and how many to remove, on chat.start, agent.start and session.send; nothing is cut", async () => {
    const nine = Array.from({ length: 9 }, (_, i) => `data:image/png;base64,A${i}`);
    const w = world({ hostsChat: () => true });
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    for (const c of [
        { type: "chat.start", runtime: "local", text: "see", images: nine },
        { type: "agent.start", runtime: "local", task: "see", images: nine, target: { kind: "tab", tabId: TAB } },
        { type: "session.send", session: sid("aaaa0001"), text: "see", images: nine },
    ]) {
        const r = await w.run(c);
        assert.deepEqual([code(r), r.error?.message], ["invalid", "a message takes up to 8 images; remove 1"], c.type);
    }
    assert.equal(w.named("startChat").length + w.named("startAgent").length + w.named("toPage").length + w.named("steer").length, 0, "nothing was started or sent");
    assert.equal(code(await w.run({ type: "chat.start", runtime: "local", text: "see", images: nine.slice(0, 8) })), "ok", "eight go");
});

test("session.send: a running background loop is steered directly; anything else goes to the page, which says what it did", async () => {
    const w = world({ steer: (hash, text) => { w.calls.push(["steer", hash, text]); return hash === "aaaa0001"; } });
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    assert.deepEqual(await w.run({ type: "session.send", session: sid("aaaa0001"), text: "also the tax" }), { ok: true, data: { mode: "steer" } });
    assert.equal(w.named("toPage").length, 0);

    // Images cannot ride a mid-run steer: the page starts a turn with them (or steers text-only, as its handle decides).
    await w.run({ type: "session.send", session: sid("aaaa0001"), text: "see", images: ["data:image/png;base64,AA", "javascript:alert(1)"] });
    assert.deepEqual(w.named("toPage").at(-1), ["toPage", TAB, "send", { hash: "aaaa0001", text: "see", images: ["data:image/png;base64,AA"] }, { surface: "chat" }]);

    // A page-hosted run: no loop in the worker, so the page's handle steers.
    w.index.ingest(start("bbbb0002"), { tabId: TAB, trusted: false });
    w.deps.toPage = async () => "steer";
    const w2 = createCommandHandler(w.deps);
    assert.deepEqual(await w2({ type: "session.send", session: sid("bbbb0002"), text: "go on" }), { ok: true, data: { mode: "steer" } });

    for (const [outcome, expected] of [["none", "not-found"], ["no-answer", "unavailable"], ["turn", "ok"]]) {
        w.deps.toPage = async () => outcome;
        assert.equal(code(await createCommandHandler(w.deps)({ type: "session.send", session: sid("bbbb0002"), text: "x" })), expected, outcome);
    }
    w.deps.toPage = async () => { throw new Error("Could not establish connection. Receiving end does not exist."); };
    assert.equal(code(await createCommandHandler(w.deps)({ type: "session.send", session: sid("bbbb0002"), text: "x" })), "unavailable");
    assert.equal(code(await w.run({ type: "session.send", session: sid("bbbb0002"), text: "  " })), "invalid");

    // The tab closed: nowhere to deliver it.
    w.index.pageGone(TAB, { closed: true });
    assert.equal(code(await w.run({ type: "session.send", session: sid("bbbb0002"), text: "x" })), "unavailable");
});

test("session.cancel stops a background run itself, a page-hosted one through its page, and says when nothing runs", async () => {
    const w = world({ cancelRun: (h) => h === "aaaa0001" });
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    w.index.ingest(start("bbbb0002"), { tabId: TAB, trusted: false });
    w.index.ingest(start("cccc0003"), { tabId: TAB, trusted: false });
    w.index.ingest(ev("cccc0003", "agent-result", { summary: "done", steps: 1, hitCap: false }), { tabId: TAB, trusted: false });
    assert.equal(code(await w.run({ type: "session.cancel", session: sid("aaaa0001") })), "ok");
    w.deps.toPage = async (_t, action) => (action === "cancel" ? "cancelled" : "none");
    const run = createCommandHandler(w.deps);
    assert.equal(code(await run({ type: "session.cancel", session: sid("bbbb0002") })), "ok");
    assert.equal(code(await run({ type: "session.cancel", session: sid("cccc0003") })), "conflict");
});

test("session.continue only for a run stopped at its cap, through the page that holds it", async () => {
    const w = world();
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    assert.equal(code(await w.run({ type: "session.continue", session: sid("aaaa0001") })), "conflict");
    w.index.ingest(ev("aaaa0001", "agent-result", { summary: "", steps: 3, hitCap: true }), { tabId: TAB, trusted: true });
    for (const [outcome, expected] of [["continued", "ok"], ["busy", "conflict"], ["none", "not-found"]]) {
        w.deps.toPage = async (_t, action, body) => { assert.deepEqual([action, body], ["continue", { hash: "aaaa0001" }]); return outcome; };
        assert.equal(code(await createCommandHandler(w.deps)({ type: "session.continue", session: sid("aaaa0001") })), expected, outcome);
    }
});

test("session.continue carries a chosen step budget, and refuses one that is not a budget", async () => {
    const w = world();
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    w.index.ingest(ev("aaaa0001", "agent-result", { summary: "", steps: 3, hitCap: true }), { tabId: TAB, trusted: true });
    // A budget reaches the page beside the hash, and comes back on the result so the caller knows what was applied.
    let seen;
    w.deps.toPage = async (_t, _a, body) => { seen = body; return "continued"; };
    const r = await createCommandHandler(w.deps)({ type: "session.continue", session: sid("aaaa0001"), maxSteps: 50 });
    assert.deepEqual(seen, { hash: "aaaa0001", maxSteps: 50 });
    assert.equal(code(r), "ok");
    assert.equal(r.data.maxSteps, 50);
    // Omitted is the run's own cap: nothing is invented, and the page is told nothing extra.
    await createCommandHandler(w.deps)({ type: "session.continue", session: sid("aaaa0001") });
    assert.deepEqual(seen, { hash: "aaaa0001" });
    // A number that is not a whole count of steps is REFUSED rather than rounded or dropped — a caller that meant
    // 50 and sent something else should hear about it instead of quietly getting the old cap back.
    for (const bad of [0, -1, 2.5, 1e6, "50"]) {
        const bodyBefore = seen;
        assert.equal(code(await createCommandHandler(w.deps)({ type: "session.continue", session: sid("aaaa0001"), maxSteps: bad })), "invalid", String(bad));
        assert.deepEqual(seen, bodyBefore, `${bad} must not reach the page`);
    }
});

test("models.list: this runtime's list, another runtime's refused, and an unreachable backend is an empty list", async () => {
    const { run } = world();
    assert.deepEqual(await run({ type: "models.list", runtime: "local" }), { ok: true, data: { models: [{ id: "m", default: true }] } });
    assert.equal(code(await run({ type: "models.list", runtime: "laptop" })), "not-found");
    const down = world({ listModels: async () => { throw new Error("ECONNREFUSED"); } });
    assert.deepEqual(await down.run({ type: "models.list", runtime: "local" }), { ok: true, data: { models: [] } });
});

test("session.release: this browser's own pages only, refused while a turn runs, and handed to the one release path", async () => {
    const { run, index } = world({ releaseRun: async () => true });
    index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    index.ingest(ev("aaaa0001", "agent-result", { result: { summary: "done" } }), { tabId: TAB, trusted: true });
    // A hub device is not the person at the machine.
    assert.equal(code(await run({ type: "session.release", session: sid("aaaa0001") }, { via: "hub" })), "forbidden");
    assert.equal(code(await run({ type: "session.release", session: sid("ffff0000") })), "not-found");
    assert.equal(code(await run({ type: "session.release", session: sid("aaaa0001") })), "ok");
    // The worker refusing (a turn started since the index said idle) is a conflict too.
    const busy = world({ releaseRun: async () => false });
    busy.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    busy.index.ingest(ev("aaaa0001", "agent-result", { result: { summary: "done" } }), { tabId: TAB, trusted: true });
    assert.equal(code(await busy.run({ type: "session.release", session: sid("aaaa0001") })), "conflict");
    // A runtime that holds no run to release says so.
    const none = world();
    none.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    none.index.ingest(ev("aaaa0001", "agent-result", { result: { summary: "done" } }), { tabId: TAB, trusted: true });
    assert.equal(code(await none.run({ type: "session.release", session: sid("aaaa0001") })), "unsupported");
});

test("session.release is refused while the index says a turn is running", async () => {
    const { run, index } = world({ releaseRun: async () => true });
    index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    assert.equal(index.get("aaaa0001").status, "running");
    assert.equal(code(await run({ type: "session.release", session: sid("aaaa0001") })), "conflict");
});

test("session.pin: bounded, idempotent, and handed to the one pin path", async () => {
    const { run, index, named } = world();
    index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    assert.equal(code(await run({ type: "session.pin", session: sid("aaaa0001"), pinned: "yes" })), "invalid");
    assert.equal(code(await run({ type: "session.pin", session: sid("aaaa0001"), pinned: true })), "ok");
    assert.equal(index.get("aaaa0001").pinned, true);
    // Two devices pinning the same session both asked for the state it is in: success, and no second write.
    assert.equal(code(await run({ type: "session.pin", session: sid("aaaa0001"), pinned: true })), "ok");
    assert.equal(named("pinSession").length, 1);
    assert.equal(code(await run({ type: "session.pin", session: sid("aaaa0001"), pinned: false })), "ok");
    assert.equal(index.get("aaaa0001").pinned, undefined);

    // Past the bound, a new pin is refused; unpinning and re-pinning what is already pinned are not.
    for (let i = 0; i < MAX_PINNED; i++) {
        const h = (0xb0000000 + i).toString(16);
        index.ingest(start(h), { tabId: TAB, trusted: true });
        index.setPinned(h, true);
    }
    const refused = await run({ type: "session.pin", session: sid("aaaa0001"), pinned: true });
    assert.equal(code(refused), "conflict");
    assert.match(refused.error.message, /unpin one/);
    assert.equal(code(await run({ type: "session.pin", session: sid("b0000000"), pinned: true })), "ok");
    assert.equal(code(await run({ type: "session.pin", session: sid("b0000000"), pinned: false })), "ok");
    assert.equal(code(await run({ type: "session.pin", session: sid("aaaa0001"), pinned: true })), "ok");
});

test("tabs.list carries groups only when the runtime can name some", async () => {
    const none = world();
    assert.deepEqual(Object.keys((await none.run({ type: "tabs.list", runtime: "local" })).data), ["tabs"]);
    const named = world({ listTabGroups: async () => [{ id: 5, title: "Work", color: "blue" }] });
    assert.deepEqual((await named.run({ type: "tabs.list", runtime: "local" })).data.groups, [{ id: 5, title: "Work", color: "blue" }]);
    const broken = world({ listTabGroups: async () => { throw new Error("no permission"); } });
    assert.equal((await broken.run({ type: "tabs.list", runtime: "local" })).ok, true, "a group failure never costs the tabs");
});

test("sessions.list merges the live index and the archive by last activity, a page at a time", async () => {
    const archived = [5, 3, 1].map((t) => ({ summary: { id: { runtime: "local", hash: `a000000${t}` }, kind: "agent", status: "done", task: `old ${t}`, createdTs: t, lastTs: t * 1000, pendingApprovals: 0, saved: true } }));
    // Two live sessions at 4000 and 2000 (their lastTs is the index clock at ingest), three archived around them.
    let t = 0;
    const live = new SessionIndex({ runtime: "local", spawn: "w", now: () => t });
    for (const [h, ts] of [["b0000004", 4000], ["b0000002", 2000]]) { t = ts; live.ingest(start(h), { tabId: TAB, trusted: true }); }
    const w = world({ index: live, listArchived: async (o) => archived.filter((r) => r.summary.lastTs < o.before).slice(0, o.limit) });

    const first = await w.run({ type: "sessions.list", runtime: "local", limit: 3 });
    assert.deepEqual(first.data.sessions.map((s) => [s.id.hash, !!s.archived]), [["a0000005", true], ["b0000004", false], ["a0000003", true]]);
    assert.equal(first.data.more, true);
    const next = await w.run({ type: "sessions.list", runtime: "local", limit: 3, before: first.data.sessions.at(-1).lastTs });
    assert.deepEqual(next.data.sessions.map((s) => s.id.hash), ["b0000002", "a0000001"]);
    assert.equal(next.data.more, false);

    assert.deepEqual((await w.run({ type: "sessions.list", runtime: "local", archived: false })).data.sessions.map((s) => s.id.hash), ["b0000004", "b0000002"]);
    assert.deepEqual((await w.run({ type: "sessions.list", runtime: "local", archived: true })).data.sessions.map((s) => s.id.hash), ["a0000005", "a0000003", "a0000001"]);
    assert.equal(code(await w.run({ type: "sessions.list", runtime: "laptop" })), "not-found");
});

test("sessions.search: a live session by its task with the match marked, the archive by what it said", async () => {
    const live = new SessionIndex({ runtime: "local", spawn: "w" });
    live.ingest(ev("c0000001", "agent", { task: "Buy a Brass lamp", model: "m", maxSteps: 3, config: null }), { tabId: TAB, trusted: true });
    live.ingest(ev("c0000002", "agent", { task: "something else", model: "m", maxSteps: 3, config: null }), { tabId: TAB, trusted: true });
    const w = world({ index: live, listArchived: async (o) => (o.query ? [{ summary: { id: { runtime: "local", hash: "c0000009" }, kind: "agent", status: "done", createdTs: 1, lastTs: 1, pendingApprovals: 0, saved: true }, snippet: "the «brass» one" }] : []) });
    const r = await w.run({ type: "sessions.search", runtime: "local", query: "brass" });
    assert.deepEqual(r.data.sessions.map((s) => [s.id.hash, s.match?.snippet, !!s.archived]), [["c0000001", "Buy a «Brass» lamp", false], ["c0000009", "the «brass» one", true]]);
    assert.equal(code(await w.run({ type: "sessions.search", runtime: "local", query: "   " })), "invalid");
});

test("session.unarchive: a live session is a no-op, an archived one comes back, an unknown one is not found", async () => {
    const back = [];
    const { run, index } = world({ unarchive: async (hash) => { back.push(hash); return hash === "d0000001"; } });
    index.ingest(start("d0000002"), { tabId: TAB, trusted: true });
    assert.deepEqual(await run({ type: "session.unarchive", session: sid("d0000002") }), { ok: true, data: { session: sid("d0000002") } });
    assert.deepEqual(back, [], "already live: the archive is not asked");
    assert.equal(code(await run({ type: "session.unarchive", session: sid("d0000001") })), "ok");
    assert.equal(code(await run({ type: "session.unarchive", session: sid("d0000009") })), "not-found");
    assert.equal(code(await run({ type: "session.unarchive", session: sid("d0000001", "laptop") })), "not-found");
    const none = world();
    assert.equal(code(await none.run({ type: "session.unarchive", session: sid("d0000001") })), "unsupported");
});

test("session.resume brings an archived session back before resuming it", async () => {
    const w = world({ unarchive: async (hash) => { w.index.ingest(start(hash), { tabId: TAB, trusted: true }); w.index.markSaved(hash); return true; } });
    const r = await w.run({ type: "session.resume", session: sid("e0000001"), target: { kind: "tab", tabId: TAB } });
    assert.notEqual(r.ok ? "ok" : r.error.code, "not-found", "found once it was brought back");
});

test("session.rename: capped, marked as a person's, and empty goes back to generated", async () => {
    const { run, index, named } = world();
    index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    assert.equal(code(await run({ type: "session.rename", session: sid("aaaa0001"), title: 7 })), "invalid");
    const r = await run({ type: "session.rename", session: sid("aaaa0001"), title: "  Lamp   hunt  " });
    assert.deepEqual(r, { ok: true, data: { title: "Lamp hunt" } });
    assert.equal(index.get("aaaa0001").title, "Lamp hunt");
    assert.equal(index.get("aaaa0001").renamed, true);
    const back = await run({ type: "session.rename", session: sid("aaaa0001"), title: "   " });
    assert.deepEqual(back, { ok: true, data: { title: "" } });
    assert.deepEqual(named("renameSession").at(-1), ["renameSession", "aaaa0001", null]);
    assert.equal(index.get("aaaa0001").renamed, undefined);
});

test("session.delete refuses a running session, and forgets a finished one everywhere", async () => {
    const w = world();
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    assert.equal(code(await w.run({ type: "session.delete", session: sid("aaaa0001") })), "conflict");
    assert.equal(w.named("forgetStored").length, 0);
    w.index.ingest(ev("aaaa0001", "agent-result", { summary: "ok", steps: 1, hitCap: false }), { tabId: TAB, trusted: true });
    assert.equal(code(await w.run({ type: "session.delete", session: sid("aaaa0001") })), "ok");
    assert.deepEqual(w.named("forgetStored"), [["forgetStored", "aaaa0001"]]);
    assert.equal(w.index.get("aaaa0001"), null);
});

test("approval.answer goes to the one resolver, keyed hash:seq, and reports a gate already closed as resolved: false", async () => {
    const w = world({ resolveApproval: (key, d) => { w.calls.push(["resolve", key, d]); return key.endsWith(":2"); } });
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    assert.deepEqual(await w.run({ type: "approval.answer", session: sid("aaaa0001"), seq: 2, decision: "approve", persist: true }), { ok: true, data: { resolved: true } });
    assert.deepEqual(await w.run({ type: "approval.answer", session: sid("aaaa0001"), seq: 3, decision: "deny", feedback: "not that one" }), { ok: true, data: { resolved: false } });
    assert.deepEqual(w.named("resolve"), [["resolve", "aaaa0001:2", { approved: true, persist: true }], ["resolve", "aaaa0001:3", { approved: false, feedback: "not that one" }]]);
    assert.equal(code(await w.run({ type: "approval.answer", session: sid("aaaa0001"), seq: "2", decision: "approve" })), "invalid");
    assert.equal(code(await w.run({ type: "approval.answer", session: sid("aaaa0001"), seq: 2, decision: "yes" })), "invalid");
});

test("page.highlight draws on the session's own tab, and takes only a selector, a token or null", async () => {
    const w = world();
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    assert.equal(code(await w.run({ type: "page.highlight", session: sid("aaaa0001"), ref: { selector: "#buy" } })), "ok");
    assert.equal(code(await w.run({ type: "page.highlight", session: sid("aaaa0001"), ref: null })), "ok");
    assert.equal(code(await w.run({ type: "page.highlight", session: sid("aaaa0001"), ref: { script: "x" } })), "invalid");
    assert.deepEqual(w.named("highlight"), [["highlight", TAB, { selector: "#buy" }], ["highlight", TAB, null]]);
});

test("side.call: the utility profile only, a capped token budget, the session on the hint, and the JSON parsed when a schema was sent", async () => {
    const w = world({ sideCall: async (req) => { w.calls.push(["sideCall", req]); return { content: '{"title":"Prices"}', usage: null }; } });
    const base = { type: "side.call", runtime: "local", purpose: "title", session: sid("aaaa0001"), messages: [{ role: "user", content: "name this" }] };
    const r = await w.run({ ...base, maxTokens: 50_000, schema: { type: "object" } });
    assert.deepEqual(r, { ok: true, data: { content: '{"title":"Prices"}', structured: { title: "Prices" }, usage: null } });
    assert.deepEqual(w.named("sideCall")[0][1], { messages: base.messages, schema: { type: "object" }, maxTokens: SIDE_CALL_MAX_TOKENS, session: "aaaa0001" });

    assert.equal(code(await w.run({ ...base, maxTokens: 10, messages: [{ role: "tool", content: "x" }] })), "invalid");
    assert.equal(code(await w.run({ ...base, maxTokens: 10, purpose: "anything" })), "invalid");
    assert.equal(code(await w.run({ ...base, maxTokens: 0 })), "invalid");
    assert.equal(code(await createCommandHandler({ ...w.deps, utilityConfigured: () => false })({ ...base, maxTokens: 10 })), "unsupported");
    assert.deepEqual(await createCommandHandler({ ...w.deps, sideCall: async () => { throw new Error("backend down"); } })({ ...base, maxTokens: 10 }), { ok: false, error: { code: "failed", message: "backend down" } });
});

test("tab.screenshot: only a tab in front, stepped down to JPEG under the size ceiling, with its real pixel size", async () => {
    const shots = [png(1280, 720, 3000), jpeg(1280, 720)];
    const w = world({ captureTab: async (tabId, opts) => { w.calls.push(["capture", tabId, opts]); return opts.format === "png" ? shots[0] : shots[1]; } });
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    const r = await w.run({ type: "tab.screenshot", runtime: "local", target: { session: sid("aaaa0001") }, maxBytes: 1000 });
    assert.deepEqual(r, { ok: true, data: { image: shots[1], width: 1280, height: 720, ts: 42 } });
    assert.deepEqual(w.named("capture").map((c) => [c[1], c[2].format]), [[TAB, "png"], [TAB, "jpeg"]], "the session's tab, by id");

    assert.equal(code(await w.run({ type: "tab.screenshot", runtime: "local", target: { tabId: 999 } })), "not-found");
    const hidden = createCommandHandler({ ...w.deps, getTab: async () => ({ tabId: TAB, url: "", title: "", active: false, windowId: 1 }) });
    assert.equal(code(await hidden({ type: "tab.screenshot", runtime: "local", target: { tabId: TAB } })), "conflict");
    // In front when asked, but not while the shot was taken (the window switched tabs): refused, never another tab's image.
    const switched = createCommandHandler({ ...w.deps, captureTab: async () => null });
    assert.equal(code(await switched({ type: "tab.screenshot", runtime: "local", target: { tabId: TAB } })), "conflict");
    const huge = createCommandHandler({ ...w.deps, captureTab: async () => png(1, 1, 5000) });
    assert.equal(code(await huge({ type: "tab.screenshot", runtime: "local", target: { tabId: TAB }, maxBytes: 100 })), "failed");
    assert.equal(code(await w.run({ type: "tab.screenshot", runtime: "local", target: {} })), "invalid");
});

test("image headers: PNG and JPEG sizes read from bytes; anything else is not an image", () => {
    assert.deepEqual(imageSize(png(3000, 2)), { width: 3000, height: 2 });
    assert.deepEqual(imageSize(jpeg(640, 480)), { width: 640, height: 480 });
    assert.equal(imageSize("data:image/gif;base64,R0lGOD"), null);
    assert.equal(imageSize("data:image/png;base64,AAAA"), null);
    assert.equal(dataUrlBytes("data:image/png;base64,QUJD"), 3);
    assert.equal(dataUrlBytes("data:image/png;base64,QUI="), 2);
});

/** The index row a worker-hosted chat makes: a `chat` turn with no tab behind it. */
const chatStart = (hash) => ({ kind: "chat", id: `${hash}-1`, ts: 1, save: true, session: { hash, turn: 1 }, streaming: false,
    config: { system: null, model: null, think: null, schema: false, toolIds: null, maxTokens: null, save: true },
    request: { model: null, extend: null, messages: [{ role: "user", content: "hi" }], images: null, toolIds: null, schema: false, think: null, maxTokens: null } });

test("chat.start hands back the new session and passes the options through", async () => {
    const w = world();
    const r = await w.run({ type: "chat.start", runtime: "local", text: "hello", system: "be terse", model: "m1", think: true });
    assert.deepEqual(r, { ok: true, data: { session: sid("beef0001") } });
    assert.deepEqual(w.named("startChat")[0][1], { text: "hello", model: "m1", system: "be terse", think: true });
});

test("chat.start refuses an empty message and another runtime", async () => {
    const w = world();
    assert.equal((await w.run({ type: "chat.start", runtime: "local", text: "   " })).error.code, "invalid");
    assert.equal((await w.run({ type: "chat.start", runtime: "local", text: "x".repeat(100_001) })).error.code, "invalid");
    assert.equal((await w.run({ type: "chat.start", runtime: "phone", text: "hi" })).error.code, "not-found");
    assert.equal(w.named("startChat").length, 0);
});

test("a message to a worker-hosted chat is its next turn, never a relay to a tab", async () => {
    const w = world({ hostsChat: () => true });
    w.index.ingest(chatStart("c0ffee01"), { trusted: true });

    const r = await w.run({ type: "session.send", session: sid("c0ffee01"), text: "and then?" });
    assert.deepEqual(r, { ok: true, data: { mode: "turn" } });
    assert.equal(w.named("sendChat")[0][1], "c0ffee01");
    assert.equal(w.named("toPage").length, 0, "a worker-hosted chat has no page to relay to");
    assert.equal(w.named("steer").length, 0);
});

test("a message to a chat that is still answering is a conflict, and a forgotten one is not-found", async () => {
    const busy = world({ hostsChat: () => true, sendChat: async () => "busy" });
    busy.index.ingest(chatStart("c0ffee02"), { trusted: true });
    assert.equal((await busy.run({ type: "session.send", session: sid("c0ffee02"), text: "hurry up" })).error.code, "conflict");

    const gone = world({ hostsChat: () => true, sendChat: async () => "not-found" });
    gone.index.ingest(chatStart("c0ffee03"), { trusted: true });
    assert.equal((await gone.run({ type: "session.send", session: sid("c0ffee03"), text: "hello?" })).error.code, "not-found");
});

test("cancelling a worker-hosted chat aborts its turn rather than a run or a page", async () => {
    const w = world({ hostsChat: () => true });
    w.index.ingest(chatStart("c0ffee04"), { trusted: true });

    assert.deepEqual(await w.run({ type: "session.cancel", session: sid("c0ffee04") }), { ok: true, data: {} });
    assert.equal(w.named("cancelChat")[0][1], "c0ffee04");
    assert.equal(w.named("cancelRun").length, 0);
    assert.equal(w.named("toPage").length, 0);

    const idle = world({ hostsChat: () => true, cancelChat: () => false });
    idle.index.ingest(chatStart("c0ffee05"), { trusted: true });
    assert.equal((await idle.run({ type: "session.cancel", session: sid("c0ffee05") })).error.code, "conflict");
});

/** A saved run that has finished: the state `session.resume` is for. */
function endedRun(w, hash, over = {}) {
    w.index.ingest(start(hash), { tabId: TAB, trusted: true, page: { url: "https://old.example/" }, ...over });
    w.index.ingest(ev(hash, "agent-result", { summary: "ok", steps: 1, hitCap: false }), { tabId: TAB, trusted: true });
    w.index.markSaved(hash);
}

test("session.resume hands a saved run to a page and says so in the transcript, without taking a turn", async () => {
    const w = world();
    endedRun(w, "aaaa0010");

    const r = await w.run({ type: "session.resume", session: sid("aaaa0010"), target: { kind: "tab", tabId: TAB } });
    assert.deepEqual(r, { ok: true, data: { session: sid("aaaa0010") } });

    const [, tabId, hash, history] = w.named("adoptSession")[0];
    assert.equal(tabId, TAB);
    assert.equal(hash, "aaaa0010");
    assert.equal(history.payload.systemPrompt, "S", "the page rebuilds its toolset from what was stored");
    assert.equal(w.named("startAgent").length, 0, "resuming is not starting");
    assert.equal(w.named("toPage").length, 0, "and it is not a message");

    // The note is a fact about the session: where it is now, where it was, how long it sat, and what it lost.
    const [, noteHash, noteTab, note] = w.named("noteResumed")[0];
    assert.equal(noteHash, "aaaa0010");
    assert.equal(noteTab, TAB);
    assert.equal(note.url, "https://a.example/");
    assert.equal(note.fromUrl, "https://old.example/");
    assert.equal(typeof note.afterMs, "number");
    assert.ok(note.dropped.length > 0, "never empty — something is always dropped");
    assert.ok(note.dropped.some((d) => /approval grants/.test(d)));
    assert.equal("kept" in note, false, "a run with no policies carries none across, and the note says nothing of them");
});

// --- resume: what a resumed session carries across ---

test("session.resume lists the run policies the session carries across, by label, and only when there are some", async () => {
    const w = world({ runPolicyLabels: (hash) => (hash === "aaaa0011" ? ["fetch https://a.example/x"] : []) });
    endedRun(w, "aaaa0011");
    endedRun(w, "aaaa0012");
    await w.run({ type: "session.resume", session: sid("aaaa0011"), target: { kind: "tab", tabId: TAB } });
    await w.run({ type: "session.resume", session: sid("aaaa0012"), target: { kind: "tab", tabId: TAB } });
    const [withKept, without] = w.named("noteResumed").map((c) => c[3]);
    assert.deepEqual(withKept.kept, ["fetch https://a.example/x"]);
    assert.equal("kept" in without, false);
    assert.ok(withKept.dropped.some((d) => /approval grants other than the run's policies/.test(d)));
});

test("session.resume of a session an archive took run policies from says so, with when and which, among what it lost", async () => {
    const at = Date.UTC(2026, 9, 1, 12);
    const w = world({ archivedPolicyLoss: (hash) => (hash === "aaaa0021" ? { at, labels: ["fetch https://a.example/x"] } : undefined) });
    endedRun(w, "aaaa0021");
    endedRun(w, "aaaa0022");
    await w.run({ type: "session.resume", session: sid("aaaa0021"), target: { kind: "tab", tabId: TAB } });
    await w.run({ type: "session.resume", session: sid("aaaa0022"), target: { kind: "tab", tabId: TAB } });
    const [lost, untouched] = w.named("noteResumed").map((c) => c[3]);
    assert.ok(lost.dropped.some((d) => d.includes("removed when the session was archived (2026-10-01T12:00:00.000Z)") && d.includes("fetch https://a.example/x")), JSON.stringify(lost.dropped));
    assert.ok(!untouched.dropped.some((d) => /archived/.test(d)));
});

test("resuming the same session twice is two notes, because it is two resumes", async () => {
    // The index de-duplicates a resume note by its id. A note identified by the SESSION would mean a session that
    // moved page twice showed one divider for both moves, with the second silently dropped.
    let t = 1000;
    const w = world({ now: () => (t += 5000) });
    endedRun(w, "aaaa0018");

    assert.equal(code(await w.run({ type: "session.resume", session: sid("aaaa0018"), target: { kind: "tab", tabId: TAB } })), "ok");
    assert.equal(code(await w.run({ type: "session.resume", session: sid("aaaa0018"), target: { kind: "tab", tabId: TAB } })), "ok");

    const ids = w.named("noteResumed").map((c) => c[3].id);
    assert.equal(ids.length, 2);
    assert.notEqual(ids[0], ids[1]);
});

test("a resume that the page does not take leaves no note claiming it happened", async () => {
    const w = world({ adoptSession: async () => "no-answer" });
    endedRun(w, "aaaa0011");

    assert.equal((await w.run({ type: "session.resume", session: sid("aaaa0011"), target: { kind: "tab", tabId: TAB } })).error.code, "unavailable");
    assert.equal(w.named("noteResumed").length, 0);
});

test("session.resume refuses what cannot be resumed, each for its own reason", async () => {
    // Still going: it does not need resuming, and adopting it elsewhere would be two pages holding one run.
    const live = world();
    live.index.ingest(start("aaaa0012"), { tabId: TAB, trusted: true });
    live.index.markSaved("aaaa0012");
    assert.equal((await live.run({ type: "session.resume", session: sid("aaaa0012"), target: { kind: "tab", tabId: TAB } })).error.code, "conflict");

    // Never saved: there is no history to continue from, and the events are a transcript, not one.
    const unsaved = world();
    unsaved.index.ingest(start("aaaa0013"), { tabId: TAB, trusted: true });
    unsaved.index.ingest(ev("aaaa0013", "agent-result", { summary: "ok", steps: 1, hitCap: false }), { tabId: TAB, trusted: true });
    assert.equal((await unsaved.run({ type: "session.resume", session: sid("aaaa0013"), target: { kind: "tab", tabId: TAB } })).error.code, "not-found");

    // Saved before this browser kept enough to continue a run.
    const old = world({ history: async () => ({ kind: "agent", messages: [{ role: "user", content: "x" }] }) });
    endedRun(old, "aaaa0014");
    assert.equal((await old.run({ type: "session.resume", session: sid("aaaa0014"), target: { kind: "tab", tabId: TAB } })).error.code, "not-found");

    // A chat with no page is already this worker's: its next message rehydrates it, and a tab would do nothing.
    const chat = world({ hostsChat: () => true });
    chat.index.ingest(chatStart("c0ffee09"), { trusted: true });
    assert.equal((await chat.run({ type: "session.resume", session: sid("c0ffee09"), target: { kind: "tab", tabId: TAB } })).error.code, "unsupported");
    assert.equal(chat.named("adoptSession").length, 0);

    // A saved chat with a page: a chat never becomes an agent run under its own id, so it never gets a run's folder
    // (FILE_ATTACHMENTS.md, "A chat continued as an agent run").
    const paged = world({ history: async () => ({ kind: "chat", messages: [{ role: "user", content: "hi" }] }) });
    paged.index.ingest(chatStart("c0ffee10"), { tabId: TAB, trusted: true, page: { url: "https://old.example/" } });
    paged.index.ingest(ev("c0ffee10", "chat-result", { id: "c0ffee10-1", text: "hello" }), { tabId: TAB, trusted: true });
    paged.index.markSaved("c0ffee10");
    const refused = await paged.run({ type: "session.resume", session: sid("c0ffee10"), target: { kind: "tab", tabId: TAB } });
    assert.equal(refused.error.code, "unsupported");
    assert.match(refused.error.message, /only a run resumes onto a page/);
    assert.equal(paged.named("adoptSession").length, 0);
});

test("session.resume picks a target the way agent.start does, including a blank tab", async () => {
    const w = world();
    endedRun(w, "aaaa0015");
    const r = await w.run({ type: "session.resume", session: sid("aaaa0015"), target: { kind: "blank", url: "https://new.example/" } });
    assert.equal(code(r), "ok");
    assert.equal(w.named("openTab")[0][1], "https://new.example/");

    // And refuses the same targets: a page the extension cannot run on is not a place to resume.
    const bad = world({ getTab: async () => ({ tabId: TAB, url: "chrome://settings", title: "s", active: true, windowId: 1 }) });
    endedRun(bad, "aaaa0016");
    assert.equal((await bad.run({ type: "session.resume", session: sid("aaaa0016"), target: { kind: "tab", tabId: TAB } })).error.code, "forbidden");

    const headless = world();
    endedRun(headless, "aaaa0017");
    assert.equal((await headless.run({ type: "session.resume", session: sid("aaaa0017"), target: { kind: "headless" } })).error.code, "unsupported");
});

test("a saved chat the worker has FORGOTTEN is still the worker's, and its next message rehydrates it", async () => {
    // `hostsChat` reads worker memory, which an MV3 eviction empties. Routing on it sent this message down the run
    // paths, which end at a tab a pageless chat never had: "the tab this session ran on is closed", about a session
    // with no tab. The index knows what it is.
    const w = world({ hostsChat: () => false });
    w.index.ingest(chatStart("c0ffee06"), { trusted: true });

    const r = await w.run({ type: "session.send", session: sid("c0ffee06"), text: "still there?" });
    assert.deepEqual(r, { ok: true, data: { mode: "turn" } });
    assert.equal(w.named("sendChat")[0][1], "c0ffee06", "rehydrated from storage rather than relayed");
    assert.equal(w.named("toPage").length, 0);

    // And the same routing for cancel: a chat the worker has forgotten has no turn in flight.
    const c = world({ hostsChat: () => false, cancelChat: () => false });
    c.index.ingest(chatStart("c0ffee07"), { trusted: true });
    assert.equal((await c.run({ type: "session.cancel", session: sid("c0ffee07") })).error.code, "conflict");
    assert.equal(c.named("toPage").length, 0, "not a relay to a tab it never had");
});

test("a chat that DOES have a page is still the page's, forgotten or not", async () => {
    // The distinction is the page, not the kind: `ml.createChat` in a tab is a chat whose turns that page runs.
    const w = world({ hostsChat: () => false });
    w.index.ingest(chatStart("c0ffee08"), { tabId: TAB, trusted: false, page: { url: "https://a.example/" } });

    await w.run({ type: "session.send", session: sid("c0ffee08"), text: "carry on" });
    assert.equal(w.named("sendChat").length, 0, "not the worker's chat");
    assert.equal(w.named("toPage")[0][1], TAB);
});

// --- who sent a command: the channel, stamped on the person's message ---

test("a message's origin is the channel's: the chat app here, or the chat app on another device over the hub, never the command's say-so", async () => {
    const w = world({ steer: (hash, text, origin) => { w.calls.push(["steer", hash, text, origin]); return hash === "aaaa0001"; } });
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    w.index.ingest(start("bbbb0002"), { tabId: TAB, trusted: false });
    const forged = { surface: "hud", origin: { surface: "hud" }, from: { via: "this browser" } };
    for (const [from, origin] of [[undefined, { surface: "chat" }], [{ via: "this browser" }, { surface: "chat" }], [{ via: "hub" }, { surface: "chat", remote: true }]]) {
        await w.run({ type: "session.send", session: sid("aaaa0001"), text: "steer", ...forged }, from);
        assert.deepEqual(w.named("steer").at(-1).slice(3), [origin], `steer from ${JSON.stringify(from)}`);
        await w.run({ type: "session.send", session: sid("bbbb0002"), text: "turn", ...forged }, from);
        assert.deepEqual(w.named("toPage").at(-1).slice(4), [origin], `turn from ${JSON.stringify(from)}`);
        await w.run({ type: "agent.start", runtime: "local", task: "go", target: { kind: "tab", tabId: TAB }, ...forged }, from);
        assert.deepEqual(w.named("startAgent").at(-1).slice(3), [origin], `start from ${JSON.stringify(from)}`);
    }
});

test("agent.start on a tab goes through that page's own start path and answers with the session it made", async () => {
    const w = world();
    const r = await w.run({ type: "agent.start", runtime: "local", task: "read the headline", target: { kind: "tab", tabId: TAB }, maxSteps: 4, stream: true });
    assert.deepEqual(r, { ok: true, data: { session: sid("ab120001") } });
    assert.deepEqual(w.named("startAgent")[0].slice(1), [TAB, { task: "read the headline", maxSteps: 4, stream: true }, { surface: "chat" }]);
    assert.equal(w.named("openTab").length, 0);
});

test("agent.start on a blank tab opens one, at the command's url or the browser's start page", async () => {
    const w = world();
    await w.run({ type: "agent.start", runtime: "local", task: "go", target: { kind: "blank" } });
    assert.equal(w.named("openTab")[0][1], "https://start.example/", "the configured start page");
    await w.run({ type: "agent.start", runtime: "local", task: "go", target: { kind: "blank", url: "https://other.example/x" } });
    assert.equal(w.named("openTab")[1][1], "https://other.example/x", "the command's own url wins");
    assert.equal(w.named("startAgent")[1][1], 99, "the run starts on the tab that was opened");

    // With no start page set and no url, the PUBLISHED empty page. This used to be refused ("a blank target needs a
    // url"), which is a dead end reached by choosing the obvious option — and the UI offering it had no way to know.
    const { AGENT_START_PAGE } = await import("../src/contract/contract-config.ts");
    const bare = world({ startPage: () => "" });
    assert.equal(code(await bare.run({ type: "agent.start", runtime: "local", task: "go", target: { kind: "blank" } })), "ok");
    assert.equal(bare.named("openTab")[0][1], AGENT_START_PAGE);
    // And a non-http(s) one is refused before a tab is opened at it.
    const bad = world({ startPage: () => "" });
    assert.equal((await bad.run({ type: "agent.start", runtime: "local", task: "go", target: { kind: "blank", url: "file:///etc/passwd" } })).error.code, "invalid");
    assert.equal(bad.named("openTab").length, 0);
});

test("agent.start with no tab (a detached target) starts through startDetached, opening and naming no tab; a runtime without it refuses", async () => {
    const detached = [];
    const w = world({ startDetached: async (...a) => { detached.push(a); return { outcome: "started", hash: "ab120002" }; } });
    const r = await w.run({ type: "agent.start", runtime: "local", task: "sum the logs", target: { kind: "detached" }, maxSteps: 3 });
    assert.deepEqual(r, { ok: true, data: { session: sid("ab120002") } });
    assert.deepEqual(detached, [[{ task: "sum the logs", maxSteps: 3 }, { surface: "chat" }]]);
    assert.equal(w.named("startAgent").length, 0, "not started on any tab");
    assert.equal(w.named("openTab").length, 0, "and no tab opened for it");
    // A runtime that offers no detached start (no `capabilities.detached`) says so, as for any target kind it does not offer.
    const older = world();
    const refused = await older.run({ type: "agent.start", runtime: "local", task: "go", target: { kind: "detached" } });
    assert.equal(refused.error.code, "unsupported");
    assert.equal(older.named("startAgent").length + older.named("openTab").length, 0, "nothing started or opened in its place");
});

test("agent.start on a tab that has closed is refused, and nothing starts anywhere else", async () => {
    const w = world();
    const r = await w.run({ type: "agent.start", runtime: "local", task: "go", target: { kind: "tab", tabId: 999 } });
    assert.equal(r.error.code, "not-found");
    assert.equal(w.named("startAgent").length, 0, "no run started, on that tab or any other");
    assert.equal(w.named("openTab").length, 0, "and no new tab opened in its place");
});

test("agent.start refuses a page the extension cannot run on, and a run it cannot confirm", async () => {
    const chromePage = world({ getTab: async () => ({ tabId: 5, url: "chrome://extensions/", title: "Extensions", active: true, windowId: 1 }) });
    assert.equal((await chromePage.run({ type: "agent.start", runtime: "local", task: "go", target: { kind: "tab", tabId: 5 } })).error.code, "forbidden");
    assert.equal(chromePage.named("startAgent").length, 0);

    const silent = world({ startAgent: async () => ({ outcome: "no-answer" }) });
    assert.equal((await silent.run({ type: "agent.start", runtime: "local", task: "go", target: { kind: "tab", tabId: TAB } })).error.code, "unavailable");

    const refused = world({ startAgent: async () => ({ outcome: "none" }) });
    assert.equal((await refused.run({ type: "agent.start", runtime: "local", task: "go", target: { kind: "tab", tabId: TAB } })).error.code, "failed");

    // A started run with no hash is not a session id to hand back.
    const hashless = world({ startAgent: async () => ({ outcome: "started" }) });
    assert.equal((await hashless.run({ type: "agent.start", runtime: "local", task: "go", target: { kind: "tab", tabId: TAB } })).error.code, "unavailable");
});

test("agent.start refuses an empty task, a bad step budget, a missing target and a subagent", async () => {
    const w = world();
    const bad = [
        { type: "agent.start", runtime: "local", task: "  ", target: { kind: "tab", tabId: TAB } },
        { type: "agent.start", runtime: "local", task: "go", target: { kind: "tab", tabId: TAB }, maxSteps: 0 },
        { type: "agent.start", runtime: "local", task: "go", target: { kind: "tab" } },
        { type: "agent.start", runtime: "local", task: "go" },
    ];
    for (const c of bad) assert.equal(code(await w.run(c)), "invalid", JSON.stringify(c.target));
    assert.equal(code(await w.run({ type: "agent.start", runtime: "local", task: "go", target: { kind: "tab", tabId: TAB }, lineage: { parent: sid("aaaa0001") } })), "unsupported");
    assert.equal(w.named("startAgent").length, 0);
});

test("a session started from a command is kept, unless it asked to be ephemeral", async () => {
    const w = world();
    await w.run({ type: "chat.start", runtime: "local", text: "hello" });
    assert.deepEqual(w.named("keepSession")[0], ["keepSession", "beef0001"], "a chat is kept");

    await w.run({ type: "agent.start", runtime: "local", task: "go", target: { kind: "tab", tabId: TAB } });
    assert.deepEqual(w.named("keepSession")[1], ["keepSession", "ab120001"], "and so is a run");

    await w.run({ type: "chat.start", runtime: "local", text: "hello", ephemeral: true });
    await w.run({ type: "agent.start", runtime: "local", task: "go", target: { kind: "tab", tabId: TAB }, ephemeral: true });
    assert.equal(w.named("keepSession").length, 2, "nothing was kept for the ephemeral ones");

    // A start that failed has no session to keep.
    const refused = world({ startAgent: async () => ({ outcome: "none" }) });
    await refused.run({ type: "agent.start", runtime: "local", task: "go", target: { kind: "tab", tabId: TAB } });
    assert.equal(refused.named("keepSession").length, 0);
});


// --- what a runtime says about itself, and what it answers to (slice 6 groundwork) ---

test("runtime.info answers what a transport cannot know, and its own clock with it", async () => {
    const w = world();
    const r = await w.run({ type: "runtime.info", runtime: "local" });
    assert.equal(r.ok, true);
    assert.equal(r.data.kind, "browser");
    assert.equal(r.data.contractVersion, SESSION_CONTRACT_VERSION);
    assert.deepEqual(r.data.capabilities, { chat: true, agent: true, tabs: true });
    // The RUNTIME's clock at the moment it answered: the round trip is what bounds the offset estimated from it.
    assert.equal(r.data.nowMs, 42);

    // It needs only `view`, so a client that may watch but not drive can still tell what it is looking at.
    assert.equal((await world().run({ type: "runtime.info", runtime: "phone" })).error.code, "not-found");
});

test("a runtime keeps answering to the id it had before it was paired", async () => {
    // Over a hub this browser is its principal, not "local". A page open across that change, and a session key kept
    // on disk, name the old id — and a runtime that answered only to its newest name would turn both into a session
    // on a runtime that never existed.
    const w = world({ runtime: "beef".repeat(16), ownsRuntime: (id) => id === "beef".repeat(16) || id === "local" });
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });

    assert.equal(code(await w.run({ type: "runtime.info", runtime: "local" })), "ok", "the old name still reaches it");
    assert.equal(code(await w.run({ type: "runtime.info", runtime: "beef".repeat(16) })), "ok");
    assert.equal(code(await w.run({ type: "session.send", session: { runtime: "local", hash: "aaaa0001" }, text: "hi" })), "ok");

    // And not to anything else.
    assert.equal((await w.run({ type: "runtime.info", runtime: "phone" })).error.code, "not-found");
    assert.equal((await w.run({ type: "session.send", session: { runtime: "phone", hash: "aaaa0001" }, text: "hi" })).error.code, "not-found");
});


// --- paging a session's history, for a client whose subscription came back truncated ---

test("session.backfill pages a saved session's history upwards, newest page first", async () => {
    const w = world();
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    w.index.markSaved("aaaa0001");

    // No `before` is "from the end": the newest page.
    const last = await w.run({ type: "session.backfill", session: sid("aaaa0001") });
    assert.equal(last.ok, true);
    assert.equal(last.data.events.length, 40);
    assert.equal(last.data.from, 55, "a page ENDING at the last event");
    assert.equal(last.data.events[0].step, 56, "oldest-first within the page, so a client applies them in order");
    assert.equal(last.data.events.at(-1).step, 95);
    assert.equal(last.data.more, true);
    assert.equal(last.data.truncated, false);

    // A client pages by handing back the `from` it was given.
    const mid = await w.run({ type: "session.backfill", session: sid("aaaa0001"), before: last.data.from });
    assert.equal(mid.data.from, 15);
    assert.equal(mid.data.events[0].step, 16);
    assert.equal(mid.data.more, true);

    // The last page is short, and says there is nothing below it.
    const first = await w.run({ type: "session.backfill", session: sid("aaaa0001"), before: mid.data.from });
    assert.equal(first.data.events.length, 15);
    assert.equal(first.data.from, 0);
    assert.equal(first.data.events[0].step, 1);
    assert.equal(first.data.more, false);
    assert.equal(first.data.truncated, false, "the runtime has the whole history; nothing is missing");
});

test("a session this runtime does not KEEP is paged out of the ring it is still holding", async () => {
    // It was never written anywhere, so the ring IS its history. Answering an empty page threw away events the
    // runtime still had, which is what left a phone that joined a run late looking at a transcript with no start.
    const w = world();
    w.index.ingest(start("aaaa0002"), { tabId: TAB, trusted: true });
    for (let i = 1; i <= 5; i++) w.index.ingest(ev("aaaa0002", "agent-step", { step: i, seq: i, tool: "exec", result: String(i) }), { tabId: TAB, trusted: true });

    const r = await w.run({ type: "session.backfill", session: sid("aaaa0002") });
    assert.equal(r.data.events.length, 6, "the start and every step after it");
    assert.equal(r.data.from, 0, "the ring still reaches the session's first event");
    assert.equal(r.data.more, false);
    assert.equal(r.data.truncated, false, "nothing is missing, so nothing is lost");
    assert.equal(w.named("storedEvents").length, 0, "and it did not go to disk for a session it does not keep");
});

test("an unkept session the ring has been trimmed says the rest is GONE, not merely absent", async () => {
    // The distinction the client acts on: `more` means page again, `truncated` means stop. An unkept session whose
    // start has fallen out of the ring is the one case where there is a page below and it no longer exists.
    const w = world({}, { perSessionEvents: 4 });
    w.index.ingest(start("aaaa0002"), { tabId: TAB, trusted: true });
    for (let i = 1; i <= 9; i++) w.index.ingest(ev("aaaa0002", "agent-step", { step: i, seq: i, tool: "exec", result: String(i) }), { tabId: TAB, trusted: true });

    const r = await w.run({ type: "session.backfill", session: sid("aaaa0002") });
    assert.equal(r.data.events.length, 4, "only what the ring still holds");
    assert.equal(r.data.from, 6, "which begins at its own place in the session, not at 0");
    assert.equal(r.data.events[0].step, 6);
    assert.equal(r.data.more, false);
    assert.equal(r.data.truncated, true, "the start was trimmed and was never written anywhere else");

    // Paging below what is held is answered with an empty page that says the same thing, rather than an error.
    const below = await w.run({ type: "session.backfill", session: sid("aaaa0002"), before: r.data.from });
    assert.deepEqual(below.data.events, []);
    assert.equal(below.data.from, 6);
    assert.equal(below.data.truncated, true);
});

test("a session KEPT after its ring was trimmed is paged where it actually sits, not from 0", async () => {
    // The store holds a SUFFIX: a session saved late was written from whatever the ring still had, so its first
    // stored event is already some way into the history. Counting that page from 0 would have put it under positions
    // the client had just been given for other events, and the two copies would have shown twice.
    const w = world({ storedEvents: async () => TAIL }, { perSessionEvents: 4 });
    w.index.ingest(start("aaaa0002"), { tabId: TAB, trusted: true });
    for (let i = 1; i <= 9; i++) w.index.ingest(ev("aaaa0002", "agent-step", { step: i, seq: i, tool: "exec", result: String(i) }), { tabId: TAB, trusted: true });
    w.index.markSaved("aaaa0002");

    const r = await w.run({ type: "session.backfill", session: sid("aaaa0002") });
    assert.equal(r.data.events.length, 4);
    assert.equal(r.data.from, 6, "ten events happened and four were kept: the stored ones begin at 6");
    assert.equal(r.data.more, false);
    assert.equal(r.data.truncated, true, "the six before them were never written anywhere and are gone");
});

test("session.backfill caps the page whatever is asked, and refuses a position that is not one", async () => {
    const w = world();
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    w.index.markSaved("aaaa0001");

    // A page holds screenshots, so the cap is a size decision wearing a count.
    assert.equal((await w.run({ type: "session.backfill", session: sid("aaaa0001"), limit: 5000 })).data.events.length, 40);
    assert.equal((await w.run({ type: "session.backfill", session: sid("aaaa0001"), limit: 3 })).data.events.length, 3);
    assert.equal((await w.run({ type: "session.backfill", session: sid("aaaa0001"), limit: 0 })).data.events.length, 1);

    // Past the end is not an error: a client that asked before the runtime wrote its newest events was early, not wrong.
    const past = await w.run({ type: "session.backfill", session: sid("aaaa0001"), before: 10_000 });
    assert.equal(past.data.events.at(-1).step, 95);

    assert.equal((await w.run({ type: "session.backfill", session: sid("aaaa0001"), before: -1 })).error.code, "invalid");
    assert.equal((await w.run({ type: "session.backfill", session: sid("aaaa0001"), before: 1.5 })).error.code, "invalid");
    assert.equal((await w.run({ type: "session.backfill", session: sid("ffff0000") })).error.code, "not-found");
});

test("a runtime that keeps no history at all says unsupported, not empty", async () => {
    const w = world({ storedEvents: undefined });
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    w.index.markSaved("aaaa0001");
    assert.equal((await w.run({ type: "session.backfill", session: sid("aaaa0001") })).error.code, "unsupported");
});


test("tab.focus brings a tab and its WINDOW forward, and only a tab tabs.list would have shown", async () => {
    const w = world();
    assert.deepEqual(await w.run({ type: "tab.focus", runtime: "local", tabId: TAB }), { ok: true, data: {} });
    const [, tabId, windowId] = w.named("focusTab")[0];
    assert.equal(tabId, TAB);
    assert.equal(windowId, 1, "the window too: an active tab in a window nobody is looking at is not what was asked");

    // A browser page is not in `tabs.list`, so a client could only have GUESSED its id — and `forbidden` would
    // confirm it exists. `not-found` says the truth from where the client stands.
    const chrome = world({ getTab: async () => ({ tabId: 9, url: "chrome://settings", title: "s", active: false, windowId: 1 }) });
    assert.equal((await chrome.run({ type: "tab.focus", runtime: "local", tabId: 9 })).error.code, "not-found");
    assert.equal(chrome.named("focusTab").length, 0);

    assert.equal((await w.run({ type: "tab.focus", runtime: "local", tabId: 404 })).error.code, "not-found");
    assert.equal((await w.run({ type: "tab.focus", runtime: "local", tabId: 1.5 })).error.code, "invalid");
    assert.equal((await w.run({ type: "tab.focus", runtime: "phone", tabId: TAB })).error.code, "not-found");

    // Closed between the check and the focus.
    const gone = world({ focusTab: async () => false });
    assert.equal((await gone.run({ type: "tab.focus", runtime: "local", tabId: TAB })).error.code, "not-found");
});

test("session.model: a worker-hosted chat switches from its next turn, and the row says so at once", async () => {
    const w = world({ hostsChat: () => true });
    w.index.ingest(chatStart("c0ffee03"), { trusted: true });
    const r = await w.run({ type: "session.model", session: sid("c0ffee03"), model: "m2" });
    assert.deepEqual(r, { ok: true, data: { model: "m2", applies: "next-turn" } });
    assert.deepEqual(w.named("setChatModel")[0].slice(1), ["c0ffee03", "m2"]);
    assert.equal(w.index.get("c0ffee03").model, "m2", "the picker reads the row, so the row changes now");
    assert.equal(w.named("setRunModel").length, 0);
});

test("session.model: a run whose loop the worker hosts takes it at the next step, or the next turn once finished", async () => {
    const running = world({ setRunModel: (hash, model) => { running.calls.push(["setRunModel", hash, model]); return "running"; } });
    running.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    assert.deepEqual(await running.run({ type: "session.model", session: sid("aaaa0001"), model: "m3" }), { ok: true, data: { model: "m3", applies: "next-step" } });
    assert.deepEqual(running.named("setRunModel")[0].slice(1), ["aaaa0001", "m3"]);
    const stored = world({ setRunModel: () => "stored" });
    stored.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    assert.equal((await stored.run({ type: "session.model", session: sid("aaaa0001"), model: "m3" })).data.applies, "next-turn");
});

test("session.model: a page's own session is unsupported, and a model the runtime would refuse changes nothing", async () => {
    const page = world();   // setRunModel answers null: the loop is in a page
    page.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    assert.equal((await page.run({ type: "session.model", session: sid("aaaa0001"), model: "m2" })).error.code, "unsupported");
    assert.equal(page.index.get("aaaa0001").model, "m", "an unsupported switch leaves the row alone");

    const w = world({ hostsChat: () => true });
    w.index.ingest(chatStart("c0ffee04"), { trusted: true });
    const bad = await w.run({ type: "session.model", session: sid("c0ffee04"), model: "gpt-nope" });
    assert.equal(bad.error.code, "invalid");
    assert.match(bad.error.message, /does not offer/);
    assert.equal((await w.run({ type: "session.model", session: sid("c0ffee04"), model: "  " })).error.code, "invalid");
    assert.equal(w.named("setChatModel").length, 0);
    assert.equal(w.named("remodel").length, 0);
    assert.equal((await w.run({ type: "session.model", session: sid("dead0001"), model: "m2" })).error.code, "not-found");
});

// --- where a run stands when it asked for an empty tab and nobody named a page ---

test("the published empty page is an ordinary https page, not an extension or browser one", async () => {
    // THE WHOLE POINT of it being hosted. Chrome refuses an extension on `chrome://newtab` and on a top-level
    // `about:blank`, and an extension's OWN page is privileged — `exec` there would reach `chrome.storage` and the
    // API key with it. Only a plain web origin is both reachable and unprivileged.
    const { AGENT_START_PAGE } = await import("../src/contract/contract-config.ts");
    const u = new URL(AGENT_START_PAGE);
    assert.equal(u.protocol, "https:");
    assert.ok(!/^chrome|^about|^data/.test(AGENT_START_PAGE), "must not be a browser or extension page");
    assert.ok(u.pathname.endsWith("/agent-start.html"), "the service worker exempts it by this name");
});

// --- side calls that are the session's, not the asker's ---

test("side.call: a TITLE goes to the runtime's one title for the session, a summary is an ordinary side call", async () => {
    const w = world({
        sideCall: async (req) => { w.calls.push(["sideCall", req]); return { content: "a gloss", usage: null }; },
        title: async (hash, messages) => { w.calls.push(["title", hash, messages]); return "Prices"; },
    });
    const base = { type: "side.call", runtime: "local", session: sid("aaaa0001"), messages: [{ role: "user", content: "name this" }], maxTokens: 32 };
    assert.deepEqual(await w.run({ ...base, purpose: "title" }), { ok: true, data: { content: "Prices", usage: null } });
    assert.deepEqual(w.named("title"), [["title", "aaaa0001", base.messages]]);
    assert.deepEqual(await w.run({ ...base, purpose: "summary" }), { ok: true, data: { content: "a gloss", usage: null } });
    assert.equal(w.named("sideCall").length, 1);
});

// --- nested asks: a gate raised inside a running step (src/sw/sw-asks.ts) ---

test("approval.answer with an ask id resolves that NESTED ask's key; a malformed id resolves nothing, not even the step's own gate", async () => {
    const w = world({ resolveApproval: (key, d) => { w.calls.push(["resolve", key, d]); return true; } });
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    const id = `a${"0123456789abcdef".repeat(2).slice(0, 24)}`;
    assert.deepEqual(await w.run({ type: "approval.answer", session: sid("aaaa0001"), seq: 2, decision: "deny", feedback: "no", ask: id }), { ok: true, data: { resolved: true } });
    assert.deepEqual(w.named("resolve"), [["resolve", `aaaa0001:2#${id}`, { approved: false, feedback: "no" }]]);
    for (const ask of ["x", `${id}0`, `A${id.slice(1)}`, `${id.slice(0, 24)}#`, 5, {}])
        assert.equal(code(await w.run({ type: "approval.answer", session: sid("aaaa0001"), seq: 2, decision: "approve", ask })), "invalid", `ask ${JSON.stringify(ask)}`);
    assert.equal(w.named("resolve").length, 1, "no malformed id reached the resolver, so none fell back to the step's own gate");
});

// --- attached text files: `files` on chat.start, agent.start and session.send (docs/spec/FILE_ATTACHMENTS.md, slice 1) ---

const LOG = { name: "server.log", type: "text/plain", text: "boot ok\nlistening\n" };

test("files ride on chat.start, agent.start and session.send to the path that takes the message, whole", async () => {
    const w = world({ hostsChat: () => true });
    assert.equal(code(await w.run({ type: "chat.start", runtime: "local", text: "why?", files: [LOG] })), "ok");
    assert.deepEqual(w.named("startChat")[0][1], { text: "why?", files: [LOG] });

    assert.equal(code(await w.run({ type: "agent.start", runtime: "local", task: "why?", files: [LOG], target: { kind: "tab", tabId: TAB } })), "ok");
    assert.deepEqual(w.named("startAgent")[0][2], { task: "why?", files: [LOG] });

    w.index.ingest(chatStart("c0ffee01"), { trusted: true });
    assert.equal(code(await w.run({ type: "session.send", session: sid("c0ffee01"), text: "and?", files: [LOG] })), "ok");
    assert.deepEqual(w.named("sendChat")[0].slice(1), ["c0ffee01", "and?", [], [LOG]]);
});

test("session.send with files to a run goes to its page for the framing, never as a bare steer, even while it runs", async () => {
    const w = world();
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    assert.equal(code(await w.run({ type: "session.send", session: sid("aaaa0001"), text: "look", files: [LOG] })), "ok");
    assert.equal(w.named("steer").length, 0, "a steer carries text only: it would lose the files");
    assert.deepEqual(w.named("toPage")[0][3], { hash: "aaaa0001", text: "look", files: [LOG] });
});

test("a message of files and no words is valid on all three; no words, no image and no file is still not", async () => {
    const w = world({ hostsChat: () => true });
    w.index.ingest(chatStart("c0ffee01"), { trusted: true });
    assert.equal(code(await w.run({ type: "chat.start", runtime: "local", text: "", files: [LOG] })), "ok");
    assert.equal(code(await w.run({ type: "agent.start", runtime: "local", task: " ", files: [LOG], target: { kind: "tab", tabId: TAB } })), "ok");
    assert.equal(code(await w.run({ type: "session.send", session: sid("c0ffee01"), text: "", files: [LOG] })), "ok");
    assert.equal(code(await w.run({ type: "chat.start", runtime: "local", text: "", files: [] })), "invalid");
    assert.match((await w.run({ type: "agent.start", runtime: "local", task: "", target: { kind: "tab", tabId: TAB } })).error.message, /task, an image or a file/);
});

test("the runtime re-checks files: a bad shape, too many, a long name and a total over the cap are each refused with the reason", async () => {
    const w = world({ hostsChat: () => true });
    w.index.ingest(chatStart("c0ffee01"), { trusted: true });
    const cmds = (files) => [
        { type: "chat.start", runtime: "local", text: "x", files },
        { type: "agent.start", runtime: "local", task: "x", files, target: { kind: "tab", tabId: TAB } },
        { type: "session.send", session: sid("c0ffee01"), text: "x", files },
    ];
    const refused = async (files) => { const out = []; for (const c of cmds(files)) out.push(await w.run(c)); return out; };

    for (const r of await refused("a string")) assert.match(r.error.message, /list of \{ name, type, text \}/);
    for (const r of await refused([{ name: "a", type: "text/plain", text: "x" }, { name: "b" }])) assert.equal(r.error.code, "invalid", "one bad file refuses the lot, not trims it");
    for (const r of await refused(Array.from({ length: 11 }, (_, i) => ({ name: `f${i}`, type: "text/plain", text: "x" })))) assert.match(r.error.message, /up to 10 files/);
    for (const r of await refused([{ name: "n".repeat(256), type: "text/plain", text: "x" }])) assert.match(r.error.message, /name takes up to 255/);
    const big = [{ name: "a.txt", type: "text/plain", text: "x".repeat(20_000) }, { name: "b.txt", type: "text/plain", text: "y".repeat(20_000) }];
    const [chat, agent, send] = await refused(big);
    assert.equal(chat.error.message, "b.txt is too large to send whole together with the other files: 20 kB; a message takes up to 32 kB of files");
    assert.equal(code(agent), "ok", "an agent run holds what is not sent whole, as a pointer (sw-attach.ts)");
    assert.deepEqual(w.named("startAgent")[0][2].files, big);
    assert.doesNotMatch(send.error.message, /on demand/, "a message to a chat has the chat wording");
    assert.equal(w.named("startChat").length + w.named("sendChat").length + w.named("toPage").length, 0, "nothing else was started or sent");
});

test("a message to a run with a file past the inline cap reaches the worker whole; a run a page built refuses it with the page's wording", async () => {
    const huge = { name: "server.log", type: "text/plain", text: "x".repeat(210_000) };
    const w = world();
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    assert.equal(code(await w.run({ type: "session.send", session: sid("aaaa0001"), text: "x", files: [huge] })), "ok");
    assert.deepEqual(w.named("toPage")[0][3].files, [huge], "the worker holds it (userRunAction); nothing is cut on the way");
    const { FilesRefused, checkFilesField } = await import("../src/attached-files.ts");
    const why = checkFilesField([huge], "page-run").reason;
    const p = world({ toPage: async () => { throw new FilesRefused(why); } });
    p.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    const r = await p.run({ type: "session.send", session: sid("aaaa0001"), text: "x", files: [huge] });
    assert.deepEqual([code(r), r.error.message], ["invalid", why], "said with its reason, never as an unreachable page");
    assert.match(why, /^server\.log is too large to send whole: 210 kB; a message takes up to 32 kB of files\. This run was built by the page/);
});

test("a command without files is unchanged: the paths see no files key (the upgrade of every existing client)", async () => {
    const w = world({ steer: (hash, text) => { w.calls.push(["steer", hash, text]); return true; } });
    await w.run({ type: "chat.start", runtime: "local", text: "hello" });
    assert.equal("files" in w.named("startChat")[0][1], false);
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    await w.run({ type: "session.send", session: sid("aaaa0001"), text: "look" });
    assert.equal(w.named("steer").length, 1, "a text-only message still steers directly");
});

// --- images a chat's model may not see: vision on chat.start and session.send, refusals answered (src/image-gate.ts) ---

const PIC = "data:image/png;base64,AAAA";
const REFUSAL = "This model may not see images. If it does, turn on 'This model sees images' and send again.";

test("vision: true rides on chat.start and on session.send to a worker chat; absent, it is not passed", async () => {
    const w = world({ hostsChat: () => true });
    assert.equal(code(await w.run({ type: "chat.start", runtime: "local", text: "see", images: [PIC], vision: true })), "ok");
    assert.equal(w.named("startChat")[0][1].vision, true);
    assert.equal(code(await w.run({ type: "chat.start", runtime: "local", text: "see", images: [PIC], vision: "yes" })), "ok");
    assert.equal("vision" in w.named("startChat")[1][1], false, "only true is the person's word");

    w.index.ingest(chatStart("c0ffee01"), { trusted: true });
    assert.equal(code(await w.run({ type: "session.send", session: sid("c0ffee01"), text: "and", images: [PIC], vision: true })), "ok");
    assert.deepEqual(w.named("sendChat")[0].slice(1), ["c0ffee01", "and", [PIC], undefined, true]);
});

test("a refusal of a chat's images answers chat.start and session.send as unsupported, with the sentence", async () => {
    const { ImagesRefused } = await import("../src/image-gate.ts");
    const w = world({
        hostsChat: () => true,
        startChat: async () => { throw new ImagesRefused(REFUSAL); },
        sendChat: async () => { throw new ImagesRefused(REFUSAL); },
    });
    const started = await w.run({ type: "chat.start", runtime: "local", text: "see", images: [PIC] });
    assert.deepEqual([code(started), started.error.message], ["unsupported", REFUSAL]);
    w.index.ingest(chatStart("c0ffee01"), { trusted: true });
    const sent = await w.run({ type: "session.send", session: sid("c0ffee01"), text: "see", images: [PIC] });
    assert.deepEqual([code(sent), sent.error.message], ["unsupported", REFUSAL]);
});

test("an agent run refused for its images answers agent.start as unsupported, with the sentence alone", async () => {
    const w = world({ startAgent: async () => ({ outcome: "none", error: `ImagesRefused: ${REFUSAL}` }) });
    const r = await w.run({ type: "agent.start", runtime: "local", task: "see", images: [PIC], target: { kind: "tab", tabId: TAB } });
    assert.deepEqual([code(r), r.error.message], ["unsupported", REFUSAL]);
});

test("any other failure to start a chat is still failed, not a vision refusal", async () => {
    const w = world({ startChat: async () => { throw new Error("backend down"); } });
    const r = await w.run({ type: "chat.start", runtime: "local", text: "hi" });
    assert.deepEqual([code(r), r.error.message], ["failed", "backend down"]);
});

// --- PDFs: `files` carrying a PDF's bytes on chat.start and session.send to a chat (FILE_ATTACHMENTS.md, "Wiring a PDF") ---

const PDF_FILE = { name: "paper.pdf", type: "application/pdf", data: "JVBERi0xLjQK" };

test("a PDF reaches a chat as its bytes, typed as a PDF, on chat.start and on session.send", async () => {
    const w = world({ hostsChat: () => true });
    assert.equal(code(await w.run({ type: "chat.start", runtime: "local", text: "read", files: [{ ...PDF_FILE, type: "text/html" }] })), "ok");
    assert.deepEqual(w.named("startChat")[0][1].files, [PDF_FILE], "the type is the runtime's, not the client's claim");
    w.index.ingest(chatStart("c0ffee01"), { trusted: true });
    assert.equal(code(await w.run({ type: "session.send", session: sid("c0ffee01"), text: "and", files: [PDF_FILE] })), "ok");
    assert.deepEqual(w.named("sendChat")[0][4], [PDF_FILE]);
});

test("a PDF reaches an agent run as its bytes, typed as a PDF, at its start and with a later message; a run a page built refuses it by name", async () => {
    const w = world();
    const r = await w.run({ type: "agent.start", runtime: "local", task: "read", files: [{ ...PDF_FILE, type: "text/html" }], target: { kind: "tab", tabId: TAB } });
    assert.equal(code(r), "ok");
    assert.deepEqual(w.named("startAgent")[0][2].files, [PDF_FILE], "the worker reads and holds it (sw-attach.ts); the type is the runtime's");
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    const later = await w.run({ type: "session.send", session: sid("aaaa0001"), text: "and this", files: [PDF_FILE] });
    assert.equal(code(later), "ok");
    assert.deepEqual(w.named("toPage")[0][3].files, [PDF_FILE], "to the worker, which holds it for a run it built (userRunAction)");
    assert.equal(w.named("steer").length, 0, "a steer carries text only: it would lose the file");
    const { FilesRefused, pdfToPageRun } = await import("../src/attached-files.ts");
    const p = world({ toPage: async () => { throw new FilesRefused(pdfToPageRun("paper.pdf")); } });
    p.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    const refused = await p.run({ type: "session.send", session: sid("aaaa0001"), text: "and this", files: [PDF_FILE] });
    assert.deepEqual([code(refused), refused.error.message], ["invalid", "paper.pdf is a PDF, and this run was built by the page, which does not read one: start a run from the panel to attach it"]);
});

test("data that is not base64 is a malformed files field", async () => {
    const w = world();
    const r = await w.run({ type: "chat.start", runtime: "local", text: "read", files: [{ ...PDF_FILE, data: "not base64!" }] });
    assert.equal(code(r), "invalid");
    assert.equal(w.named("startChat").length, 0);
});

test("a PDF the runtime will not read answers chat.start and session.send as invalid, with the reason", async () => {
    const { FilesRefused } = await import("../src/attached-files.ts");
    const why = "paper.pdf: This PDF is password protected, so it cannot be read.";
    const w = world({
        hostsChat: () => true,
        startChat: async () => { throw new FilesRefused(why); },
        sendChat: async () => { throw new FilesRefused(why); },
    });
    const started = await w.run({ type: "chat.start", runtime: "local", text: "", files: [PDF_FILE] });
    assert.deepEqual([code(started), started.error.message], ["invalid", why]);
    w.index.ingest(chatStart("c0ffee01"), { trusted: true });
    const sent = await w.run({ type: "session.send", session: sid("c0ffee01"), text: "", files: [PDF_FILE] });
    assert.deepEqual([code(sent), sent.error.message], ["invalid", why]);
});

// --- a PDF named by hash: sent ahead in `file.put` chunks over the hub (FILE_ATTACHMENTS.md, "Over the hub") ---

const PDF_BYTES = Uint8Array.from(atob(PDF_FILE.data), (c) => c.charCodeAt(0));
const PDF_REF = { name: "paper.pdf", type: "application/pdf", sha256: "e".repeat(64), bytes: PDF_BYTES.length };

test("a PDF named by hash is put back as its bytes before the files are checked, on chat.start and session.send", async () => {
    const w = world({ hostsChat: () => true, heldFile: (sha) => (sha === PDF_REF.sha256 ? PDF_BYTES : null) });
    assert.equal(code(await w.run({ type: "chat.start", runtime: "local", text: "read", files: [PDF_REF] })), "ok");
    assert.deepEqual(w.named("startChat")[0][1].files, [PDF_FILE]);
    w.index.ingest(chatStart("c0ffee01"), { trusted: true });
    assert.equal(code(await w.run({ type: "session.send", session: sid("c0ffee01"), text: "and", files: [{ name: "n.txt", type: "text/plain", text: "hi" }, PDF_REF] })), "ok");
    assert.deepEqual(w.named("sendChat")[0][4], [{ name: "n.txt", type: "text/plain", text: "hi" }, PDF_FILE], "inline and by hash, in the order sent");
});

test("a hash this runtime does not hold, or holds at another size, is refused as invalid with what to do", async () => {
    for (const [held, files, why] of [
        [undefined, [PDF_REF], "paper.pdf is not on this runtime: send it again"],
        [() => null, [PDF_REF], "paper.pdf is not on this runtime: send it again"],
        [() => PDF_BYTES, [{ ...PDF_REF, bytes: 99 }], `paper.pdf is ${PDF_BYTES.length} bytes here, not 99: send it again`],
    ]) {
        const w = world({ hostsChat: () => true, ...(held ? { heldFile: held } : {}) });
        const r = await w.run({ type: "chat.start", runtime: "local", text: "read", files });
        assert.deepEqual([code(r), r.error.message], ["invalid", why]);
        assert.equal(w.named("startChat").length, 0);
    }
});

test("ADVERSARIAL: a reference is put back by its type: a PDF only for application/pdf, text for any other, and bytes that are not text are refused, never a PDF", async () => {
    const BIN = Uint8Array.of(0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x0a, 0x00, 0xff, 0xfe);   // "%PDF-1\n", a NUL, then no UTF-8
    const TEXT = new TextEncoder().encode("line one\nline two\n");
    const held = { ["a".repeat(64)]: BIN, ["b".repeat(64)]: TEXT, [PDF_REF.sha256]: PDF_BYTES };
    const w = world({ heldFile: (sha) => held[sha] ?? null });
    const r = await w.run({ type: "agent.start", runtime: "local", task: "read", files: [PDF_REF], target: { kind: "tab", tabId: TAB } });
    assert.equal(code(r), "ok");
    assert.deepEqual(w.named("startAgent")[0][2].files, [{ name: "paper.pdf", type: "application/pdf", data: PDF_FILE.data }]);
    w.index.ingest(start("aaaa0001"), { tabId: TAB, trusted: true });
    const text = await w.run({ type: "session.send", session: sid("aaaa0001"), text: "x", files: [{ name: "notes.log", type: "text/x-log", sha256: "b".repeat(64), bytes: TEXT.length }] });
    assert.equal(code(text), "ok");
    assert.deepEqual(w.named("toPage")[0][3].files, [{ name: "notes.log", type: "text/x-log", text: "line one\nline two\n" }], "text, under the type it was sent with");
    const forged = await w.run({ type: "session.send", session: sid("aaaa0001"), text: "x", files: [{ name: "paper.pdf", type: "text/plain", sha256: "a".repeat(64), bytes: BIN.length }] });
    assert.deepEqual([code(forged), forged.error.message], ["invalid", "paper.pdf was sent as text/plain but is not text: send it again"], "a text type over bytes that are not text is neither a PDF nor bytes");
    const untyped = await w.run({ type: "session.send", session: sid("aaaa0001"), text: "x", files: [{ name: "n", sha256: "b".repeat(64), bytes: TEXT.length }] });
    assert.deepEqual([code(untyped), untyped.error.message], ["invalid", "n: a file named by its sha256 says its type"]);
    assert.equal(w.named("toPage").length, 1, "only the text reached the run");
    const both = await w.run({ type: "chat.start", runtime: "local", text: "x", files: [{ ...PDF_REF, data: PDF_FILE.data }] });
    assert.deepEqual([code(both), both.error.message], ["invalid", "paper.pdf: a file is sent inline or named by its sha256, not both"], "a hash beside inline bytes is neither shape");
    const odd = await w.run({ type: "chat.start", runtime: "local", text: "x", files: [{ ...PDF_REF, sha256: 5 }] });
    assert.equal(code(odd), "invalid");
});
