// The chat core's logic with no UI: the stream rules one session subscription applies, the client store over a host,
// the composite host's routing, and the services the shared views call through. The fake host keeps real epochs and
// cursors, so these exercise what a local or hub host will send (docs/spec/SESSION_CONTRACT.md).
import test from "node:test";
import assert from "node:assert/strict";
import { SessionFeed } from "../src/chat/session-feed.ts";
import { ChatStore } from "../src/chat/chat-store.ts";
import { CompositeHost } from "../src/chat/composite-host.ts";
import { FakeHost } from "../src/chat/fake-host.ts";
import { hostServices } from "../src/chat/host-services.ts";
import { holds, mayCommand } from "../src/chat/grants.ts";
import { resumableHere, resumesOnSend } from "../src/chat/grants.js";
import { KEYS_KEY, KEYS_SENDS, KEYS_SENDS_ALONE, TARGET_KEY, keyUse, knowsKeys, lastTargets, noteKeyUse, rememberTarget, flushReadMarks, CALM_KEY, GROUP_ALL_KEY, LIST_KEY, PINNED_KEY, PINNED_MODELS_KEY, READ_KEY, calm, dropPin, installViewPrefs, listOpen, markRead, orderPins, pinned, pinnedModels, readState, setCalm, setGroupAll, setListOpen, togglePin, togglePinnedModel } from "../src/chat/view-mode.tsx";
import { READ_MARKS_MAX, UNTIL_READ, endingSeen, hasBaseline, isUnread, throttledWriter, markSeen, readMarksFrom, readStateFrom } from "../src/chat/read-marks.ts";
import { pinnedInOrder } from "../src/chat/pin-order.js";
import { groupAllTools, sessionMap, view } from "../src/sidebar/store.ts";
import { SESSION_CONTRACT_VERSION } from "../src/session/session-host.ts";

const flush = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

const ALL = [{ scope: "view" }, { scope: "drive" }, { scope: "approve" }, { scope: "screen" }];
const runtime = (id, over = {}) => ({
    id, name: id, kind: "browser", online: true, contractVersion: SESSION_CONTRACT_VERSION,
    capabilities: { chat: true, agent: true, sideCalls: true, highlight: true, tabs: true }, grants: ALL, ...over,
});
const summary = (runtime, hash, over = {}) => ({
    id: { runtime, hash }, kind: "agent", status: "running", task: `task ${hash}`, createdTs: 1000, lastTs: 1000,
    pendingApprovals: 0, saved: true, ...over,
});
const agentStart = (hash, task = "t") => ({ kind: "agent", id: hash, ts: 1000, save: true, session: { hash, turn: 0 }, task, model: "m", maxSteps: 10, config: null });
const step = (hash, seq, over = {}) => ({ kind: "agent-step", id: hash, ts: 1000 + seq, save: true, session: { hash, turn: seq }, step: seq, seq, tool: "exec", arguments: { js: "1" }, result: "1", ...over });
const envelope = (runtime, hash, epoch, cursor, event, v = SESSION_CONTRACT_VERSION) => ({ type: "event", v, session: { runtime, hash }, epoch, cursor, event });

/* ------------------------------ the stream rules ------------------------------ */

test("feed: applies events once, drops repeats, and keeps a lower cursor that arrives late", () => {
    const f = new SessionFeed({ runtime: "r", hash: "aaaa0001" });
    assert.equal(f.handle(envelope("r", "aaaa0001", "e1", 3, agentStart("aaaa0001"))).type, "apply");
    assert.deepEqual(f.handle(envelope("r", "aaaa0001", "e1", 3, agentStart("aaaa0001"))), { type: "drop", reason: "duplicate" });
    assert.equal(f.handle(envelope("r", "aaaa0001", "e1", 2, step("aaaa0001", 1))).type, "apply", "reordered, not repeated");
    assert.deepEqual(f.position, { epoch: "e1", cursor: 3 });
});

test("feed: an event about another session, from an unknown version, or from a stale epoch never applies", () => {
    const f = new SessionFeed({ runtime: "r", hash: "aaaa0001" });
    f.handle(envelope("r", "aaaa0001", "e1", 1, agentStart("aaaa0001")));
    assert.deepEqual(f.handle(envelope("r", "bbbb0002", "e1", 2, agentStart("bbbb0002"))), { type: "drop", reason: "other-session" });
    assert.deepEqual(f.handle(envelope("other", "aaaa0001", "e1", 2, agentStart("aaaa0001"))), { type: "drop", reason: "other-session" }, "same hash, other runtime");
    assert.deepEqual(f.handle(envelope("r", "aaaa0001", "e1", 2, step("aaaa0001", 1), SESSION_CONTRACT_VERSION + 1)), { type: "drop", reason: "version" });
    // The envelope says this session; the payload names another. A runtime must not be able to write into a record by
    // mislabelling an event.
    assert.deepEqual(f.handle(envelope("r", "aaaa0001", "e1", 2, step("cccc0003", 1))), { type: "drop", reason: "mislabelled" });
    assert.deepEqual(f.handle(envelope("r", "aaaa0001", "e0", 9, step("aaaa0001", 1))), { type: "drop", reason: "stale-epoch" });
    assert.deepEqual(f.handle({ type: "brand-new-kind", session: { runtime: "r", hash: "aaaa0001" } }), { type: "drop", reason: "version" });
});

test("feed: reset adopts the new epoch and forgets the old cursors", () => {
    const f = new SessionFeed({ runtime: "r", hash: "aaaa0001" });
    f.handle(envelope("r", "aaaa0001", "e1", 1, agentStart("aaaa0001")));
    assert.deepEqual(f.handle({ type: "reset", session: { runtime: "r", hash: "aaaa0001" }, epoch: "e2" }), { type: "reset" });
    assert.equal(f.position, undefined);
    assert.equal(f.handle(envelope("r", "aaaa0001", "e2", 1, agentStart("aaaa0001"))).type, "apply", "cursor 1 again, under the new epoch");
    assert.deepEqual(f.handle(envelope("r", "aaaa0001", "e1", 5, step("aaaa0001", 1))).reason, "stale-epoch");
});

test("feed: backfilled truncated under a new epoch keeps what is shown and accepts the live events after it", () => {
    const f = new SessionFeed({ runtime: "r", hash: "aaaa0001" });
    f.handle(envelope("r", "aaaa0001", "e1", 7, agentStart("aaaa0001")));
    assert.deepEqual(f.handle({ type: "backfilled", session: { runtime: "r", hash: "aaaa0001" }, epoch: "e2", cursor: 0, truncated: true }), { type: "backfilled", truncated: true });
    assert.equal(f.handle(envelope("r", "aaaa0001", "e2", 1, step("aaaa0001", 2))).type, "apply", "not dropped as stale");
});

/* ------------------------------ the store ------------------------------ */

function world() {
    sessionMap.clear();
    view.value = { name: "list" };
    const fake = new FakeHost({
        runtimes: [runtime("laptop"), runtime("box", { grants: [{ scope: "view" }] })],
        sessions: [
            { summary: summary("laptop", "aaaa0001"), events: [agentStart("aaaa0001", "on the laptop"), step("aaaa0001", 1)] },
            { summary: summary("box", "aaaa0001", { lastTs: 5000 }), events: [agentStart("aaaa0001", "on the box")] },
        ],
    });
    const store = new ChatStore(fake);
    store.start();
    return { fake, store };
}

test("store: the index lists both runtimes' sessions, and the same hash on two runtimes is two sessions", async () => {
    const { store } = world();
    await flush();
    assert.deepEqual(store.listed().map((s) => `${s.id.runtime}:${s.id.hash}`), ["box:aaaa0001", "laptop:aaaa0001"], "newest first");
    store.open("laptop:aaaa0001");
    await flush();
    assert.equal(sessionMap.get("laptop:aaaa0001")?.task, "on the laptop");
    assert.equal(sessionMap.get("laptop:aaaa0001")?.steps.length, 1);
    assert.equal(sessionMap.has("box:aaaa0001"), false, "only the open session is subscribed");
    store.dispose();
});

test("store: a runtime speaking another contract major is not listed", async () => {
    const { fake, store } = world();
    fake.setRuntime("box", { contractVersion: SESSION_CONTRACT_VERSION + 1 });
    await flush();
    assert.deepEqual(store.listed().map((s) => s.id.runtime), ["laptop"]);
    store.dispose();
});

test("store: reopening resumes from its position, so nothing is applied twice", async () => {
    const { fake, store } = world();
    store.open("laptop:aaaa0001");
    await flush();
    store.close();
    fake.emit("laptop:aaaa0001", step("aaaa0001", 2));
    // Count what the host re-sends: the reducer would absorb a repeated step by seq, so the transcript alone cannot
    // tell a resume from a full replay.
    const events = fake.events.bind(fake), sent = [];
    fake.events = (id, listener, opts) => events(id, (m) => { sent.push(m.type); listener(m); }, opts);
    store.open("laptop:aaaa0001");
    await flush();
    assert.deepEqual(sent, ["event", "backfilled"], "only the step it had not seen");
    assert.deepEqual(sessionMap.get("laptop:aaaa0001").steps.map((s) => s.seq), [1, 2]);
    store.dispose();
});

// --- a session is drawn once its history is in ---

test("store: a session is `loaded` once its history has arrived, and not before, so the page draws it once", async () => {
    const { fake, store } = world();
    const key = "laptop:aaaa0001";
    fake.latencyMs = 25;
    store.open(key);
    assert.equal(store.loaded.value.has(key), false, "opened, nothing delivered yet");
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(store.loaded.value.has(key), true, "`backfilled` landed");
    store.dispose();
});

test("store: a restart that kept history resets the reduced session and rebuilds it from the backfill", async () => {
    const { fake, store } = world();
    store.open("laptop:aaaa0001");
    await flush();
    const before = sessionMap.get("laptop:aaaa0001");
    fake.restart("laptop:aaaa0001", true);
    await flush();
    const after = sessionMap.get("laptop:aaaa0001");
    assert.notEqual(after, before, "rebuilt, not appended to");
    assert.deepEqual(after.steps.map((s) => s.seq), [1]);
    assert.equal(store.truncated.value.has("laptop:aaaa0001"), false);
    store.dispose();
});

test("store: a restart that lost history keeps what is shown, marks it truncated, and applies what comes next", async () => {
    const { fake, store } = world();
    store.open("laptop:aaaa0001");
    await flush();
    fake.restart("laptop:aaaa0001", false);
    await flush();
    assert.equal(sessionMap.get("laptop:aaaa0001")?.steps.length, 1, "kept");
    assert.equal(store.truncated.value.has("laptop:aaaa0001"), true);
    fake.emit("laptop:aaaa0001", step("aaaa0001", 2));
    await flush();
    assert.deepEqual(sessionMap.get("laptop:aaaa0001").steps.map((s) => s.seq), [1, 2]);
    store.dispose();
});

/** A session with `n` steps and a user message after step 2, behind a ring of `ring` events. */
function pagedWorld(n, ring) {
    sessionMap.clear();
    const say = (hash, at) => ({ kind: "agent-say", id: hash, ts: 1000 + at + 0.5, save: true, session: { hash, turn: at }, text: `said after ${at}` });
    const events = [agentStart("bbbb0001")];
    for (let i = 1; i <= n; i++) { events.push(step("bbbb0001", i)); if (i === 2) events.push(say("bbbb0001", 2)); }
    const fake = new FakeHost({ runtimes: [runtime("laptop")], sessions: [{ summary: summary("laptop", "bbbb0001"), events }] });
    fake.ringLimit = ring;
    const store = new ChatStore(fake);
    store.start();
    return { fake, store, total: events.length };
}

test("store: a short ring says where paging starts, and each page replays into the transcript the full order makes", async () => {
    const K = "laptop:bbbb0001";
    const { store, total } = pagedWorld(50, 5);
    store.open(K);
    await flush();
    assert.deepEqual(store.earlier.value.get(K), { from: total - 5, more: true, truncated: false, loading: false });
    assert.equal(store.truncated.value.has(K), false, "a short ring is not a loss");

    await store.loadEarlier(K);   // positions total-45 .. total-6
    assert.deepEqual({ ...store.earlier.value.get(K) }, { from: total - 45, more: true, truncated: false, loading: false });
    await store.loadEarlier(K);   // the rest, down to the start
    assert.deepEqual({ ...store.earlier.value.get(K) }, { from: 0, more: false, truncated: false, loading: false });

    // What the whole history, applied in order, would have shown: every step once, the one user message once and
    // after step 2, with the start present so nothing is held as an orphan.
    const s = sessionMap.get(K);
    assert.deepEqual(s.steps.map((x) => x.seq), Array.from({ length: 50 }, (_, i) => i + 1));
    assert.equal(s.says.length, 1, "the message the ring and the page both touched is not doubled");
    assert.equal(s.says[0].atStep, 2);
    assert.equal(s.task, "t");
    await store.loadEarlier(K);   // nothing more to ask for: a no-op, not a request
    store.dispose();
});

test("store: live events during paging stay, a second call while loading is ignored, and a failure is kept, not toasted", async () => {
    const K = "laptop:bbbb0001";
    const { fake, store } = pagedWorld(10, 3);
    store.open(K);
    await flush();
    fake.emit(K, step("bbbb0001", 11));
    await flush();
    let calls = 0;
    fake.handlers["session.backfill"] = () => { calls++; return undefined; };
    const one = store.loadEarlier(K), two = store.loadEarlier(K);
    assert.equal(store.earlier.value.get(K).loading, true);
    await Promise.all([one, two]);
    assert.equal(calls, 1);
    assert.deepEqual(sessionMap.get(K).steps.map((x) => x.seq), Array.from({ length: 11 }, (_, i) => i + 1), "the live step survived the replay");

    const failing = pagedWorld(10, 3);
    failing.fake.handlers["session.backfill"] = () => ({ ok: false, error: { code: "unavailable", message: "the laptop is asleep" } });
    failing.store.open(K);
    await flush();
    await failing.store.loadEarlier(K);
    assert.equal(failing.store.earlier.value.get(K).error, "the laptop is asleep");
    assert.equal(failing.store.earlier.value.get(K).loading, false);
    assert.equal(failing.store.notices.value.length, 0, "shown where the page would be, not as a notice");
    failing.store.dispose();
    store.dispose();
});

test("store: a page from another epoch is discarded, and a whole history is never offered paging", async () => {
    const K = "laptop:bbbb0001";
    const { fake, store } = pagedWorld(10, 3);
    store.open(K);
    await flush();
    const before = sessionMap.get(K).steps.length;
    fake.handlers["session.backfill"] = (c) => ({ ok: true, data: { session: c.session, epoch: "another", events: [agentStart("bbbb0001")], from: 0, more: false, truncated: false } });
    await store.loadEarlier(K);
    assert.equal(sessionMap.get(K).steps.length, before, "nothing stitched on");
    assert.equal(store.earlier.value.get(K).from > 0, true, "still pageable once the stream says what happened");
    store.dispose();

    const whole = pagedWorld(3, undefined);
    whole.store.open(K);
    await flush();
    assert.equal(whole.store.earlier.value.has(K), false, "from 0: nothing to page");
    whole.store.dispose();
});

test("store: a ring without the session's start pages back on its own until the transcript has one", async () => {
    // Every step waits in the reducer for its start, so a ring that lost it would show nothing at all. An older runtime
    // sends such a ring; the store fetches pages until the start arrives.
    const K = "laptop:bbbb0001";
    const { fake, store } = pagedWorld(60, 5);
    fake.ringDropsStart = true;
    store.open(K);
    await flush(12);
    assert.equal(store.earlier.value.get(K).from, 0);
    assert.deepEqual(sessionMap.get(K).steps.map((x) => x.seq), Array.from({ length: 60 }, (_, i) => i + 1));
    store.dispose();
});

test("store: a deleted session leaves the index and the reduced state, and the open view returns to the list", async () => {
    const { fake, store } = world();
    view.value = { name: "detail", hash: "laptop:aaaa0001" };
    store.open("laptop:aaaa0001");
    await flush();
    fake.deleteSession("laptop:aaaa0001");
    await flush();
    assert.equal(store.index.value.has("laptop:aaaa0001"), false);
    assert.equal(sessionMap.has("laptop:aaaa0001"), false);
    assert.deepEqual(view.value, { name: "list" });
    assert.match(store.notices.value.at(-1)?.text ?? "", /deleted/);
    store.dispose();
});

test("store: a mislabelled event injected by a host changes nothing", async () => {
    const { fake, store } = world();
    store.open("laptop:aaaa0001");
    await flush();
    fake.inject("laptop:aaaa0001", envelope("laptop", "aaaa0001", "whatever", 99, agentStart("ffff9999", "forged")));
    await flush();
    assert.equal(sessionMap.has("laptop:ffff9999"), false);
    assert.equal(sessionMap.get("laptop:aaaa0001")?.task, "on the laptop");
    store.dispose();
});

test("store: a runtime's clock offset moves its timestamps onto ours", async () => {
    const { fake, store } = world();
    fake.setRuntime("laptop", { clockOffsetMs: 400 });
    await flush();
    store.open("laptop:aaaa0001");
    await flush();
    assert.equal(sessionMap.get("laptop:aaaa0001")?.createdTs, 600);
    store.dispose();
});

test("store: a refused command becomes a notice saying why", async () => {
    const { store } = world();
    await flush();
    const r = await store.send({ type: "session.cancel", session: { runtime: "box", hash: "aaaa0001" } });
    assert.equal(r.ok, false);
    assert.equal(r.error.code, "forbidden");
    assert.match(store.notices.value.at(-1).text, /^Not allowed from this device/);
    store.dispose();
});

test("store: a command that succeeded with a note tells the person, as an info notice", async () => {
    const { store } = world();
    await flush();
    store.host.send = async () => ({ ok: true, data: {}, note: "Sent as a smaller copy to fit the hub's limit of 1.0 MB per message" });
    const r = await store.send({ type: "session.send", session: { runtime: "box", hash: "aaaa0001" }, text: "x" });
    assert.equal(r.ok, true);
    const n = store.notices.value.at(-1);
    assert.match(n.text, /smaller copy/);
    assert.equal(n.tone, "info");
    store.dispose();
});

test("only the hub connection shrinks images: the local host and the stores never import the fitter", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const users = readdirSync(new URL("../src/chat/", import.meta.url)).filter((f) => /\.tsx?$/.test(f) && f !== "fit-images.ts")
        .filter((f) => /fit-images/.test(readFileSync(new URL(`../src/chat/${f}`, import.meta.url), "utf8")));
    assert.deepEqual(users, ["hub-connection.ts"]);
});

/* ------------------------------ grants ------------------------------ */

test("grants: scope, expiry and session coverage", () => {
    const self = { id: "me", kind: "device" };
    const rt = runtime("r", { grants: [{ scope: "drive", sessions: "started" }, { scope: "approve", expires: 10 }, { scope: "view", sessions: ["r:aaaa0001"] }] });
    const mine = { key: "r:bbbb0002", summary: summary("r", "bbbb0002", { startedBy: self }) };
    const theirs = { key: "r:cccc0003", summary: summary("r", "cccc0003", { startedBy: { id: "else", kind: "device" } }) };
    assert.equal(holds(rt, "drive", mine, self), true);
    assert.equal(holds(rt, "drive", theirs, self), false);
    assert.equal(holds(rt, "approve", mine, self, 5), true);
    assert.equal(holds(rt, "approve", mine, self, 10), false, "expired");
    assert.equal(holds(rt, "view", { key: "r:aaaa0001" }), true);
    assert.equal(holds(rt, "view", { key: "r:dddd0004" }), false);
    assert.equal(mayCommand(rt, "session.cancel", mine, self), true, "drive, via COMMAND_SCOPE");
    assert.equal(mayCommand(rt, "approval.answer", mine, self), false, "that approve grant expired long ago");
    assert.equal(holds(undefined, "view"), false);
});

/* ------------------------------ composite ------------------------------ */

test("composite: runtimes merge, the first host wins a runtime both report, and commands route to its owner", async () => {
    const direct = new FakeHost({ runtimes: [runtime("laptop")], sessions: [{ summary: summary("laptop", "aaaa0001"), events: [agentStart("aaaa0001", "direct")] }] });
    const hub = new FakeHost({
        runtimes: [runtime("laptop"), runtime("box")],
        sessions: [
            { summary: summary("laptop", "aaaa0001"), events: [agentStart("aaaa0001", "through the hub")] },
            { summary: summary("box", "bbbb0002"), events: [agentStart("bbbb0002", "box")] },
        ],
    });
    const host = new CompositeHost([direct, hub]);
    const store = new ChatStore(host);
    sessionMap.clear();
    store.start();
    await flush(8);
    assert.deepEqual(store.runtimes.value.map((r) => r.id), ["laptop", "box"]);
    assert.equal(store.index.value.size, 2);
    store.open("laptop:aaaa0001");
    await flush(8);
    assert.equal(sessionMap.get("laptop:aaaa0001")?.task, "direct", "the direct path, not the hub's copy");
    await store.send({ type: "session.cancel", session: { runtime: "box", hash: "bbbb0002" } });
    // Opening a session asks its runtime for the file count (`files.list`); the routing under test is the cancel's.
    const sent = (h) => h.commands.filter((c) => c.type !== "files.list");
    assert.equal(sent(hub).length, 1);
    assert.equal(sent(direct).length, 0);
    assert.equal(direct.commands.filter((c) => c.type === "files.list").length, 1, "the count was asked of the direct host, which owns the session");
    const r = await host.send({ type: "tabs.list", runtime: "nowhere" });
    assert.equal(r.error?.code, "not-found");
    store.dispose();
    host.dispose();
});

test("composite: an event subscription opened before the runtime list arrives attaches once it does", async () => {
    const inner = new FakeHost({ runtimes: [runtime("late")], sessions: [{ summary: summary("late", "aaaa0001"), events: [agentStart("aaaa0001", "late")] }] });
    const host = new CompositeHost([inner]);
    const got = [];
    host.events({ runtime: "late", hash: "aaaa0001" }, (m) => got.push(m.type));
    await flush(8);
    assert.deepEqual(got, ["event", "backfilled"]);
    host.dispose();
});

/* ------------------------------ services over a host ------------------------------ */

test("services: files are offered only for a runtime that lists attachFiles, and ride on session.send as files", async () => {
    sessionMap.clear();
    view.value = { name: "list" };
    const fake = new FakeHost({
        runtimes: [runtime("new", { capabilities: { chat: true, agent: true, attachFiles: true } }), runtime("old", { capabilities: { chat: true, agent: true } })],
        sessions: [
            { summary: summary("new", "aaaa0001"), events: [agentStart("aaaa0001", "t")] },
            { summary: summary("old", "aaaa0001"), events: [agentStart("aaaa0001", "t")] },
        ],
    });
    const store = new ChatStore(fake);
    store.start();
    const svc = hostServices(store, { kind: "web", prefs: { get: () => undefined, set() {} }, openImage() {}, saveFile() {}, copyText: async () => true });
    await flush();
    assert.equal(svc.acceptsFiles("new:aaaa0001"), true);
    assert.equal(svc.acceptsFiles("old:aaaa0001"), false, "an older runtime would ignore the field, so the composer must not offer it");
    assert.equal(svc.acceptsFiles("nowhere:aaaa0001"), false);
    assert.equal(svc.acceptsFiles("garbage"), false);
    const f = [{ name: "a.txt", type: "text/plain", text: "x" }];
    await svc.sendToSession("new:aaaa0001", "", undefined, f);
    assert.deepEqual(fake.commands.at(-1), { type: "session.send", session: { runtime: "new", hash: "aaaa0001" }, text: "", files: f });
    await svc.sendToSession("new:aaaa0001", "plain");
    assert.equal("files" in fake.commands.at(-1), false);
    store.dispose();
});

test("services: session.send carries vision: true for a chat whose unreported model is assumed or said to see images, and only with images", async () => {
    const { modelCache, visionUnreported } = await import("../src/chat/sees-images.tsx");
    const { setVisionChoice } = await import("../src/chat/view-mode.tsx");
    sessionMap.clear();
    view.value = { name: "list" };
    const fake = new FakeHost({
        runtimes: [runtime("new", { capabilities: { chat: true, agent: true } })],
        sessions: [{ summary: summary("new", "cccc0001", { model: "gpt-x" }), events: [agentStart("cccc0001", "t")] }],
    });
    const store = new ChatStore(fake);
    store.start();
    const svc = hostServices(store, { kind: "web", prefs: { get: () => undefined, set() {} }, openImage() {}, saveFile() {}, copyText: async () => true });
    await flush();
    const key = "new:cccc0001";
    const pic = ["data:image/png;base64,AAAA"];
    await svc.sendToSession(key, "look", pic);
    assert.equal("vision" in fake.commands.at(-1), false, "no model list yet: nothing is claimed");
    modelCache.set("new", [{ id: "gpt-x", where: "cloud" }]);
    await svc.sendToSession(key, "look", pic);
    assert.equal(fake.commands.at(-1).vision, true, "a cloud model nobody said anything about is assumed to see images");
    await svc.sendToSession(key, "words only");
    assert.equal("vision" in fake.commands.at(-1), false, "no images, nothing to say");
    setVisionChoice("new", "gpt-x", false);
    await svc.sendToSession(key, "look", pic);
    assert.equal("vision" in fake.commands.at(-1), false, "the person said it does not");
    setVisionChoice("new", "gpt-x", true);
    await svc.sendToSession(key, "look", pic);
    assert.equal(fake.commands.at(-1).vision, true, "and said it does again");
    modelCache.set("new", [{ id: "gpt-x", where: "local", kinds: ["completion"] }]);
    await svc.sendToSession(key, "look", pic);
    assert.equal("vision" in fake.commands.at(-1), false, "a model whose vision the runtime reports is never claimed for");
    modelCache.clear();
    // Whose vision only the person can tell: a cloud model, or one listed with no kinds; never one the list lacks.
    assert.equal(visionUnreported({ id: "c", where: "cloud", kinds: ["completion"] }), true);
    assert.equal(visionUnreported({ id: "k" }), true);
    assert.equal(visionUnreported({ id: "o", kinds: ["completion"], where: "local" }), false);
    assert.equal(visionUnreported(undefined), false);
    store.dispose();
});

test("services: approvals, messages and side calls become contract commands on the session's runtime", async () => {
    const { fake, store } = world();
    fake.addSession(summary("laptop", "gate0001", { status: "waiting", pendingApprovals: 1 }), [
        agentStart("gate0001"), step("gate0001", 1, { pending: true, awaitingApproval: true, result: undefined }),
    ]);
    const posted = [];
    const svc = hostServices(store, { kind: "web", prefs: { get: () => undefined, set: (k, v) => posted.push([k, v]) }, openImage: (s) => posted.push(["image", s]), saveFile() {}, copyText: async () => true });
    await flush();
    store.open("laptop:gate0001");
    await flush();
    svc.answerApproval("laptop:gate0001", 1, true, false);
    await flush();
    assert.deepEqual(fake.commands.at(-1), { type: "approval.answer", session: { runtime: "laptop", hash: "gate0001" }, seq: 1, decision: "approve" });
    const st = sessionMap.get("laptop:gate0001").steps.find((s) => s.seq === 1);
    assert.equal(st.awaitingApproval, false, "the gate closed from the runtime's own event, not optimistically");

    svc.sendToSession("laptop:gate0001", "keep going");
    await flush();
    assert.equal(fake.commands.at(-1).type, "session.send");

    assert.equal(svc.sideCalls("laptop:gate0001"), true);
    assert.equal(svc.sideCalls("box:aaaa0001"), false, "view-only on that runtime");
    const r = await svc.sideCall({ purpose: "title", session: "laptop:gate0001", messages: [{ role: "user", content: "x" }], maxTokens: 32 });
    assert.deepEqual(r, { ok: true, content: "A scripted title" });

    svc.savePref("k", 1);
    svc.openLightbox("data:image/png;base64,AA");
    assert.deepEqual(posted, [["k", 1], ["image", "data:image/png;base64,AA"]]);
    assert.equal(svc.bench, false);
    assert.equal(svc.hostAccess, null);
    store.dispose();
});

test("services: highlight goes to the open session's page, only where the runtime has one, and stays quiet on failure", async () => {
    const { fake, store } = world();
    const svc = hostServices(store, { kind: "web", prefs: { get: () => undefined, set() {} }, openImage() {}, saveFile() {}, copyText: async () => true });
    await flush();
    svc.highlight({ selector: "#x" });
    await flush();
    assert.equal(fake.commands.length, 0, "no session open");
    view.value = { name: "detail", hash: "laptop:aaaa0001" };
    svc.highlight({ selector: "#x", kind: "approve" });
    svc.highlight(null);
    await flush();
    assert.deepEqual(fake.commands.map((c) => c.ref), [{ selector: "#x" }, null]);
    fake.setRuntime("laptop", { capabilities: { highlight: false } });
    await flush();
    svc.highlight({ token: "@tool:abc1234" });
    await flush();
    assert.equal(fake.commands.length, 2, "no page on this runtime: nothing sent");
    assert.equal(store.notices.value.length, 0);
    store.dispose();
});

// --- the device a new session starts on: this client's own runtime first ---

test("starting a session: a runtime this client runs in comes first, whatever the host's order; otherwise the host's order", async () => {
    const { startableOn } = await import("../src/chat/new-session.tsx");
    const runtimes = [runtime("laptop"), runtime("watched", { grants: [{ scope: "view" }] }), runtime("box"), runtime("here")];
    const ids = async (host) => { const store = new ChatStore(host); store.start(); await flush(8); return startableOn(store, "agent").map((r) => r.id); };
    // THE DEFAULT, with no runtime of its own: the host's order, the watch-only one left out.
    assert.deepEqual(await ids(new FakeHost({ runtimes })), ["laptop", "box", "here"]);
    // Listed LAST, and still first, because it is this browser.
    assert.deepEqual(await ids(new FakeHost({ runtimes, local: ["here"] })), ["here", "laptop", "box"]);
    // One this client may not start on is not offered just for being local.
    assert.deepEqual(await ids(new FakeHost({ runtimes, local: ["watched"] })), ["laptop", "box", "here"]);
});

test("starting a session: only the host that OWNS a runtime may call it local, never a second host listing the same id", () => {
    // The direct host owns "laptop" and says it is not its own; a hub listing the same id claims it is. The hub loses.
    const direct = new FakeHost({ runtimes: [runtime("laptop")] });
    const hub = new FakeHost({ runtimes: [runtime("laptop"), runtime("box")], local: ["laptop"] });
    const both = new CompositeHost([direct, hub]);
    both.runtimes(() => {});
    return flush(8).then(() => {
        assert.equal(both.isLocal("laptop"), false);
        assert.equal(both.isLocal("box"), false);
        assert.equal(both.isLocal("nowhere"), false);
        // The owner's own answer is passed through.
        direct.local.add("laptop");
        assert.equal(both.isLocal("laptop"), true);
    });
});

// --- continuing a capped run: the client must offer what the runtime will accept ---

test("Continue is offered only where the RUNTIME agrees the run stopped at its cap", async () => {
    // The step pill is drawn from this client's own reduction of the event stream, and `session.continue` is
    // judged by the runtime's index — two separate reducers over the same events, which can disagree. They did,
    // on a run whose delegated tool hung: the index said the session was still going while the last
    // `agent-result` still carried `hitCap`, so the button appeared and then refused when pressed, with "only a
    // run that stopped at its step limit can be continued". `canContinue` asks the summary, which is the same
    // store the worker will consult, so the offer cannot outrun the rule again.
    const { fake, store } = world();
    const svc = hostServices(store, { kind: "web", prefs: { get: () => undefined, set() {} }, openImage() {}, saveFile() {}, copyText: async () => true });
    const page = { url: "https://a.example/", tabId: 7 };
    fake.addSession(summary("laptop", "cap00001", { status: "capped", page }), [agentStart("cap00001")]);
    fake.addSession(summary("laptop", "run00001", { status: "running", page }), [agentStart("run00001")]);
    fake.addSession(summary("laptop", "wait0001", { status: "waiting", page }), [agentStart("wait0001")]);
    fake.addSession(summary("laptop", "notab001", { status: "capped" }), [agentStart("notab001")]);
    await flush();

    assert.equal(svc.canContinue("laptop:cap00001"), true);
    // Still going by the runtime's reckoning — whatever this client's own last result says.
    assert.equal(svc.canContinue("laptop:run00001"), false);
    assert.equal(svc.canContinue("laptop:wait0001"), false);
    // Capped, but `session.continue` is delivered THROUGH the page, so with no tab the press would do nothing.
    assert.equal(svc.canContinue("laptop:notab001"), false);
    assert.equal(svc.canContinue("laptop:nosuch01"), false);

    // The STOP button asks the same way, against `session.cancel`'s own precondition. The failure this closes: a
    // run that died without emitting a terminal event leaves this client reducing to `pending` for ever while the
    // runtime's index has moved on, so the button stayed and answered "the session is not running" when pressed.
    assert.equal(svc.stillLive("laptop:run00001"), true);
    assert.equal(svc.stillLive("laptop:wait0001"), true);
    assert.equal(svc.stillLive("laptop:cap00001"), false);
    // No summary yet is NOT a refusal: the first paint of a real run must not be the one with no way to stop it.
    assert.equal(svc.stillLive("laptop:nosuch01"), true);
    store.dispose();
});

// --- is the model loaded: asked of the runtime that holds the session, or not known ---

test("modelResident asks the entry about the session's OWN runtime, and is not known without one", async () => {
    const { store } = world();
    const platform = { kind: "web", prefs: { get: () => undefined, set() {} }, openImage() {}, saveFile() {}, copyText: async () => true };
    // A page with no reading of any box: never "not loaded", which would say "Awakening…" about a machine it cannot see.
    assert.equal(hostServices(store, platform).modelResident("laptop:run00001", "qwen3:32b"), undefined);

    const asked = [];
    const svc = hostServices(store, platform, { modelResident: (runtime, model) => { asked.push([runtime, model]); return runtime === "laptop" ? false : undefined; } });
    assert.equal(svc.modelResident("laptop:run00001", "qwen3:32b"), false, "the entry's answer for that runtime");
    assert.equal(svc.modelResident("lab:box:run00002", "gemma3:27b"), undefined, "another runtime: what the entry says, here not known");
    assert.deepEqual(asked, [["laptop", "qwen3:32b"], ["lab:box", "gemma3:27b"]], "by the runtime in the key, split on the LAST colon");
    assert.equal(svc.modelResident("not-a-key", "x"), undefined);
    store.dispose();
});

// --- spend: priced only where a worker holding the snapshots can be asked ---

test("priceCalls and findSetting come from the entry: the extension's own page has them, a web or phone page has none", async () => {
    const { store } = world();
    const platform = { kind: "web", prefs: { get: () => undefined, set() {} }, openImage() {}, saveFile() {}, copyText: async () => true };
    const bare = hostServices(store, platform);
    assert.equal(bare.priceCalls, null, "no worker to ask: the chip draws nothing, never $0");
    assert.equal(bare.findSetting, null);

    const asked = [], found = [];
    const svc = hostServices(store, platform, {
        priceCalls: async (calls) => { asked.push(calls.length); return calls.map(() => ({ reported: 0.1, computed: null, basis: null, key: null, local: false, why: null, unpriced: [], notes: [] })); },
        findSetting: (q) => found.push(q),
    });
    const costs = await svc.priceCalls([{ usage: { promptTokens: 1, completionTokens: 1 }, model: "m" }]);
    assert.equal(costs[0].reported, 0.1);
    assert.deepEqual(asked, [1]);
    svc.findSetting("Electricity price");
    assert.deepEqual(found, ["Electricity price"]);
    store.dispose();
});

// --- offering a resume: the one thing that works when a run's page has gone (slice 5) ---

test("a resume is offered only where it would DO something, and refused where the composer already works", () => {
    const rt = runtime("laptop");
    const key = "laptop:aaaa0001";
    const done = (over) => summary("laptop", "aaaa0001", { status: "capped", ...over });

    // A saved run, finished, whose tab has gone: `session.send` would end at a tab that is closed.
    assert.equal(resumableHere(rt, key, done()), true);
    assert.equal(resumableHere(rt, key, done({ status: "interrupted" })), true);

    // Its tab is still open, so the composer reaches it. Two ways to continue one run is one too many.
    assert.equal(resumableHere(rt, key, done({ page: { url: "https://a.example/", tabId: 7 } })), false);
    // A page recorded but no tab is a CLOSED tab — the index drops `tabId` and keeps the url.
    assert.equal(resumableHere(rt, key, done({ page: { url: "https://a.example/" } })), true);
    // Unless the runtime still HOLDS the run with no tab (TABLESS_RUN.md): the composer's message is its next turn.
    assert.equal(resumableHere(rt, key, done({ page: { url: "https://a.example/" }, background: { running: 0, waiting: 0, noTab: true } })), false);
    // A run whose tasks are still going on a closed tab is held the same way.
    assert.equal(resumableHere(rt, key, done({ page: { url: "https://a.example/" }, background: { running: 1, waiting: 0, noTab: true } })), false);
    // A background field that does not say noTab changes nothing.
    assert.equal(resumableHere(rt, key, done({ page: { url: "https://a.example/" }, background: { running: 1, waiting: 0 } })), true);

    // Still going: it does not need resuming.
    assert.equal(resumableHere(rt, key, done({ status: "running" })), false);
    assert.equal(resumableHere(rt, key, done({ status: "waiting" })), false);

    // Never saved: there is nothing kept to continue from.
    assert.equal(resumableHere(rt, key, done({ saved: false })), false);

    // A chat resumes on its next message and needs no page, so the page never offers it one.
    assert.equal(resumableHere(rt, key, done({ kind: "chat" })), false);

    // An offline runtime cannot be asked, and one this client may only watch will not be.
    assert.equal(resumableHere(runtime("laptop", { online: false }), key, done()), false);
    assert.equal(resumableHere(runtime("laptop", { grants: [{ scope: "view" }] }), key, done()), false);
    assert.equal(resumableHere(undefined, key, done()), false);
    assert.equal(resumableHere(rt, key, undefined), false);
});

test("resumesOnSend: a run whose tab closed is resumed with no tab on send only where the runtime says detachedResume", () => {
    const key = "laptop:aaaa0001";
    const closed = summary("laptop", "aaaa0001", { status: "capped", page: { url: "https://a.example/" } });
    const caps = { chat: true, agent: true, tabs: true, detached: true };
    assert.equal(resumesOnSend(runtime("laptop", { capabilities: { ...caps, detachedResume: true } }), key, closed), true);
    // UPGRADE: a runtime from before step 4 sends `detached` alone, which meant `agent.start` only, and refuses the resume.
    assert.equal(resumesOnSend(runtime("laptop", { capabilities: caps }), key, closed), false);
    // Nothing to resume: its tab is open, the worker holds it with no tab, or it is going.
    const rt = runtime("laptop", { capabilities: { ...caps, detachedResume: true } });
    assert.equal(resumesOnSend(rt, key, { ...closed, page: { url: "https://a.example/", tabId: 7 } }), false);
    assert.equal(resumesOnSend(rt, key, { ...closed, background: { running: 0, waiting: 0, noTab: true } }), false);
    assert.equal(resumesOnSend(rt, key, { ...closed, status: "running" }), false);
});

test("services: the first send to a run whose tab closed resumes it with no tab, then sends; a refused resume sends nothing", async () => {
    sessionMap.clear();
    view.value = { name: "list" };
    const caps = { chat: true, agent: true, tabs: true, detached: true, detachedResume: true };
    const fake = new FakeHost({
        runtimes: [runtime("laptop", { capabilities: caps })],
        sessions: [{ summary: summary("laptop", "aaaa0001", { status: "capped", page: { url: "https://a.example/" } }), events: [agentStart("aaaa0001", "t")] }],
    });
    const store = new ChatStore(fake);
    store.start();
    const svc = hostServices(store, { kind: "web", prefs: { get: () => undefined, set() {} }, openImage() {}, saveFile() {}, copyText: async () => true });
    await flush();
    const session = { runtime: "laptop", hash: "aaaa0001" };

    // REFUSED FIRST: the composer gets `ok: false`, so `sendHeld` puts the text back, and no `session.send` goes out.
    const send = fake.send.bind(fake);
    fake.send = async (c, o) => (c.type === "session.resume" ? (fake.commands.push(c), { ok: false, error: { code: "failed", message: "this browser could not hold that session with no tab" } }) : send(c, o));
    const before = fake.commands.length;
    assert.deepEqual(await svc.sendToSession("laptop:aaaa0001", "go on"), { ok: false, error: "this browser could not hold that session with no tab" });
    assert.deepEqual(fake.commands.slice(before).map((c) => c.type), ["session.resume"]);

    fake.send = send;
    const at = fake.commands.length;
    assert.deepEqual(await svc.sendToSession("laptop:aaaa0001", "go on"), { ok: true });
    assert.deepEqual(fake.commands.slice(at), [
        { type: "session.resume", session, target: { kind: "detached" } },
        { type: "session.send", session, text: "go on" },
    ]);
    await flush();
    // Held with no tab now, so the next send is a plain one.
    assert.equal(store.index.value.get("laptop:aaaa0001")?.background?.noTab, true);
    const next = fake.commands.length;
    await svc.sendToSession("laptop:aaaa0001", "and again");
    assert.deepEqual(fake.commands.slice(next).map((c) => c.type), ["session.send"]);
    store.dispose();
});

test("the page chip's No tab row: the fake host detaches a run from its tab only for `fromTab` on a runtime that says detachTab", async () => {
    const caps = { chat: true, agent: true, tabs: true, detached: true, detachedResume: true };
    const withTab = () => summary("laptop", "aaaa0001", { status: "capped", page: { url: "https://a.example/", title: "A", tabId: 7 } });
    const mk = (c) => {
        const fake = new FakeHost({ runtimes: [runtime("laptop", { capabilities: c })], sessions: [{ summary: withTab(), events: [agentStart("aaaa0001", "t")] }] });
        const store = new ChatStore(fake);
        store.start();
        return { fake, store };
    };
    const session = { runtime: "laptop", hash: "aaaa0001" };

    // Without fromTab, today's answer: the run is on a tab, so the resume conflicts.
    let { fake, store } = mk({ ...caps, detachTab: true });
    await flush();
    let r = await fake.send({ type: "session.resume", session, target: { kind: "detached" } });
    assert.deepEqual([r.ok, r.error?.code], [false, "conflict"]);
    assert.equal(store.index.value.get("laptop:aaaa0001")?.page?.tabId, 7, "still on its tab");

    // With fromTab: detached, no tab afterwards, held with none.
    r = await fake.send({ type: "session.resume", session, target: { kind: "detached", fromTab: true } });
    assert.equal(r.ok, true);
    await flush();
    const after = store.index.value.get("laptop:aaaa0001");
    assert.equal(after.page?.tabId, undefined);
    assert.equal(after.background?.noTab, true);
    store.dispose();

    // A runtime that does not say detachTab refuses fromTab the same way: the client never offers the row there.
    ({ fake, store } = mk(caps));
    await flush();
    r = await fake.send({ type: "session.resume", session, target: { kind: "detached", fromTab: true } });
    assert.deepEqual([r.ok, r.error?.code], [false, "conflict"]);
    store.dispose();
});

/* ------------------------------ the page's own view preferences ------------------------------ */

/** A `PlatformPrefs` over a Map, which is all either adapter's is. */
const fakePrefs = (seed = {}) => {
    const m = new Map(Object.entries(seed));
    return { get: (k) => m.get(k), set: (k, v) => m.set(k, v), all: m };
};

test("view prefs: group-all is ON unless this device turned it off, and it writes back", () => {
    // On is the default because calm view's claim is that you read the conversation and reach for the machinery,
    // and the conservative fold rule leaves it full of rows nobody asked to see. The flag is mirrored onto a
    // signal in `src/sidebar/store`, since the shared session views may not import from `src/chat/` at all.
    installViewPrefs(fakePrefs());
    assert.equal(groupAllTools.value, true);

    // THE UPGRADE, which is the case a changed default actually has to get right: a device that turned it OFF
    // before the default moved must still find it off, and only the ABSENCE of an answer changes meaning.
    installViewPrefs(fakePrefs({ [GROUP_ALL_KEY]: false }));
    assert.equal(groupAllTools.value, false, "a device that said no keeps its answer across the change");

    installViewPrefs(fakePrefs({ [GROUP_ALL_KEY]: true }));
    assert.equal(groupAllTools.value, true, "a device that asked for it keeps its answer across a reload");

    // A stored value of the wrong shape is not an answer: installing IS the answer to "how does this device read".
    installViewPrefs(fakePrefs({ [GROUP_ALL_KEY]: "yes" }));
    assert.equal(groupAllTools.value, true);

    const prefs = fakePrefs();
    installViewPrefs(prefs);
    setGroupAll(true);
    assert.equal(groupAllTools.value, true);
    assert.equal(prefs.all.get(GROUP_ALL_KEY), true, "written back, so the next load opens the same way");
});

// --- the send hint retires once this device has shown it knows the keys ---

test("knowing the keys: a few sends by Enter with one Shift+Enter, or many sends alone", () => {
    assert.equal(knowsKeys({ sends: 0, newlines: 0 }), false);
    assert.equal(knowsKeys({ sends: KEYS_SENDS - 1, newlines: 5 }), false, "a line break alone is not knowing how it sends");
    assert.equal(knowsKeys({ sends: KEYS_SENDS, newlines: 0 }), false, "a few sends without the other half is not yet");
    assert.equal(knowsKeys({ sends: KEYS_SENDS, newlines: 1 }), true);
    assert.equal(knowsKeys({ sends: KEYS_SENDS_ALONE - 1, newlines: 0 }), false);
    assert.equal(knowsKeys({ sends: KEYS_SENDS_ALONE, newlines: 0 }), true, "someone who never writes a second line never needs that half");
});

test("view prefs: key use is counted per device, written back, and stops counting once learned", () => {
    // THE UPGRADE: a device from before this was counted has nothing stored, and so is shown the hint as it was.
    installViewPrefs(fakePrefs());
    assert.deepEqual(keyUse.value, { sends: 0, newlines: 0 });
    assert.equal(knowsKeys(keyUse.value), false);

    const prefs = fakePrefs();
    installViewPrefs(prefs);
    noteKeyUse("newline");
    for (let i = 0; i < KEYS_SENDS; i++) noteKeyUse("send");
    assert.equal(knowsKeys(keyUse.value), true);
    assert.deepEqual(prefs.all.get(KEYS_KEY), { sends: KEYS_SENDS, newlines: 1 }, "written back, so a reload does not draw it again");
    noteKeyUse("send");
    assert.deepEqual(keyUse.value, { sends: KEYS_SENDS, newlines: 1 }, "nothing left to count once learned");

    installViewPrefs(fakePrefs({ [KEYS_KEY]: { sends: KEYS_SENDS, newlines: 1 } }));
    assert.equal(knowsKeys(keyUse.value), true, "a reload keeps it learned");
    // A stored value of the wrong shape counts as nothing, and so shows the hint: the safe way to be wrong.
    installViewPrefs(fakePrefs({ [KEYS_KEY]: { sends: "9", newlines: -1 } }));
    assert.deepEqual(keyUse.value, { sends: 0, newlines: 0 });
});

test("view prefs: the last target picked is kept per runtime and written back", () => {
    const prefs = fakePrefs({ [TARGET_KEY]: { desk: { tabId: 4, url: "https://a.example/" } } });
    installViewPrefs(prefs);
    assert.deepEqual(lastTargets.value, { desk: { tabId: 4, url: "https://a.example/" } });
    const before = Date.now();
    rememberTarget("box", { blank: true });
    // A new pick is stamped with when it was made (the start page weighs it against the last tab visited); the stored one,
    // written before picks carried a time, is kept as it was.
    const { box, ...rest } = prefs.all.get(TARGET_KEY);
    assert.deepEqual(rest, { desk: { tabId: 4, url: "https://a.example/" } });
    assert.equal(box.blank, true);
    assert.ok(box.pickedAt >= before && box.pickedAt <= Date.now(), `pickedAt ${box.pickedAt}`);
    installViewPrefs(fakePrefs());
    assert.deepEqual(lastTargets.value, {}, "a device with nothing stored remembers nothing");
});

test("view prefs: calm is the default, a stored answer wins, and both toggles write back", () => {
    // Nothing stored: the page opens calm, with the list out, which is what this surface is for.
    installViewPrefs(fakePrefs());
    assert.equal(calm.value, true);
    assert.equal(listOpen.value, true);

    // A device that has said otherwise keeps its answer across a reload.
    installViewPrefs(fakePrefs({ [CALM_KEY]: false, [LIST_KEY]: false }));
    assert.equal(calm.value, false);
    assert.equal(listOpen.value, false);

    const prefs = fakePrefs();
    installViewPrefs(prefs);
    setCalm(false);
    setListOpen(false);
    assert.equal(prefs.all.get(CALM_KEY), false);
    assert.equal(prefs.all.get(LIST_KEY), false);
    assert.equal(calm.value, false);

    // A stored value of the wrong shape is ignored rather than coerced: `undefined` means "never asked".
    installViewPrefs(fakePrefs({ [CALM_KEY]: "yes" }));
    assert.equal(calm.value, true);
});

test("view prefs: a pin is this device's, survives a reload, and a delete from here takes it away", () => {
    const prefs = fakePrefs();
    installViewPrefs(prefs);
    assert.deepEqual([...pinned.value], []);
    togglePin("laptop:aaaa0001");
    togglePin("laptop:bbbb0002");
    assert.deepEqual(prefs.all.get(PINNED_KEY), ["laptop:aaaa0001", "laptop:bbbb0002"]);
    togglePin("laptop:aaaa0001");   // pressed again: unpinned
    assert.deepEqual([...pinned.value], ["laptop:bbbb0002"]);

    installViewPrefs(fakePrefs({ [PINNED_KEY]: ["laptop:bbbb0002", 7] }));   // a junk entry is dropped, not coerced
    assert.deepEqual([...pinned.value], ["laptop:bbbb0002"]);
    dropPin("laptop:bbbb0002");
    dropPin("laptop:never");   // not pinned: nothing happens
    assert.deepEqual([...pinned.value], []);
});

test("view prefs: the Pinned section keeps the order it was put in, and a pin it is not showing keeps its slot", () => {
    // UPGRADE: what the old code stored is the order pins were MADE in, which is the order the section now draws.
    const prefs = fakePrefs({ [PINNED_KEY]: ["laptop:aaaa0001", "laptop:bbbb0002", "box:cccc0003"] });
    installViewPrefs(prefs);
    const row = (key, ts) => ({ key, ts });
    const key = (r) => r.key;
    // Rows arrive by recency; a runtime-only pin (made on another device) comes after the placed ones, by recency.
    const rows = [row("phone:eeee0005", 9), row("box:cccc0003", 8), row("laptop:bbbb0002", 7), row("phone:dddd0004", 6), row("laptop:aaaa0001", 5)];
    assert.deepEqual(pinnedInOrder(rows, key, pinned.value).map(key), ["laptop:aaaa0001", "laptop:bbbb0002", "box:cccc0003", "phone:eeee0005", "phone:dddd0004"]);
    // A pin made here goes on the end.
    togglePin("phone:dddd0004");
    assert.deepEqual(pinnedInOrder(rows, key, pinned.value).map(key).slice(0, 4), ["laptop:aaaa0001", "laptop:bbbb0002", "box:cccc0003", "phone:dddd0004"]);

    // The section shows only some pins ("box" is offline): they swap, and the hidden one stays in its slot.
    orderPins(["phone:dddd0004", "laptop:bbbb0002", "laptop:aaaa0001"]);
    assert.deepEqual(prefs.all.get(PINNED_KEY), ["phone:dddd0004", "laptop:bbbb0002", "box:cccc0003", "laptop:aaaa0001"]);
    // Placing a pin this device never stored adopts it, where it was put.
    orderPins(["phone:eeee0005", "phone:dddd0004", "laptop:bbbb0002", "laptop:aaaa0001"]);
    assert.deepEqual([...pinned.value], ["phone:eeee0005", "phone:dddd0004", "box:cccc0003", "laptop:bbbb0002", "laptop:aaaa0001"]);
    // …and the order survives a reload.
    installViewPrefs(fakePrefs({ [PINNED_KEY]: prefs.all.get(PINNED_KEY) }));
    assert.deepEqual([...pinned.value], ["phone:eeee0005", "phone:dddd0004", "box:cccc0003", "laptop:bbbb0002", "laptop:aaaa0001"]);
});

test("view prefs: a pinned model is this device's, and every model list is drawn in the same order", async () => {
    const { byPinned, afterPins } = await import("../src/chat/model-picker.tsx");
    const prefs = fakePrefs();
    installViewPrefs(prefs);
    assert.deepEqual([...pinnedModels.value], []);
    // With nothing pinned the order is plain alphabetical — a list nobody has an opinion about must not reorder.
    assert.deepEqual(byPinned(["qwen3:32b", "gemma3:27b", "llama3:8b"]), ["gemma3:27b", "llama3:8b", "qwen3:32b"]);

    togglePinnedModel("qwen3:32b");
    togglePinnedModel("llama3:8b");
    assert.deepEqual(prefs.all.get(PINNED_MODELS_KEY), ["qwen3:32b", "llama3:8b"]);
    // SEVERAL pins, not one favourite, and they sort among themselves rather than by when they were pinned.
    assert.deepEqual(byPinned(["qwen3:32b", "gemma3:27b", "llama3:8b"]), ["llama3:8b", "qwen3:32b", "gemma3:27b"]);
    // The line is drawn once, between the shortlist and the rest.
    const list = byPinned(["qwen3:32b", "gemma3:27b", "llama3:8b"]);
    assert.deepEqual(list.map((_, i) => afterPins(list, i)), [false, false, true]);

    togglePinnedModel("qwen3:32b");   // pressed again: unpinned
    assert.deepEqual([...pinnedModels.value], ["llama3:8b"]);

    // A model no runtime offers keeps its pin: the box may be offline, and forgetting it would lose it for good.
    installViewPrefs(fakePrefs({ [PINNED_MODELS_KEY]: ["gone:70b", 7] }));   // a junk entry is dropped, not coerced
    assert.deepEqual([...pinnedModels.value], ["gone:70b"]);
    assert.deepEqual(byPinned(["a:1", "b:2"]), ["a:1", "b:2"]);
    // Pins and session pins are separate keys: one does not read the other's.
    assert.deepEqual([...pinned.value], []);
});

// The tab picker's order (src/chat/tab-tree.ts): the browser's, window by window, groups gathered under a heading.
test("tabTree: browser order per window, a group's run of tabs under its heading, and no window heading for one window", async () => {
    const { tabTree, faviconSrc, tabMatches } = await import("../src/chat/tab-tree.ts");
    const t = (tabId, index, groupId, windowId = 1) => ({ tabId, url: `https://s${tabId}.example/`, title: `T${tabId}`, active: false, windowId, index, groupId });
    // Arrival order is not strip order: `index` wins.
    const one = tabTree([t(3, 2, -1), t(1, 0, -1), t(2, 1, 7), t(4, 3, 7), t(5, 4, 7)], [{ id: 7, title: "Research", color: "blue" }]);
    assert.deepEqual(one.map((i) => i.kind === "tab" ? `${i.indent ? "  " : ""}${i.tab.tabId}` : i.kind === "group" ? `[${i.group.title}:${i.count}]` : `W${i.windowId}`),
        ["1", "[Research:1]", "  2", "3", "[Research:2]", "  4", "  5"]);
    // Two windows: a heading each, in the order their tabs arrived.
    const two = tabTree([t(9, 0, -1, 2), t(1, 0, -1, 1)]);
    assert.deepEqual(two.map((i) => i.kind === "window" ? `W${i.windowId}:${i.count}` : `${i.tab.tabId}`), ["W2:1", "9", "W1:1", "1"]);
    // A group the runtime did not describe still gets a heading; a runtime that reports no index keeps arrival order.
    const undescribed = tabTree([{ ...t(1), index: undefined, groupId: 4 }]);
    assert.deepEqual(undescribed.map((i) => i.kind), ["group", "tab"]);
    assert.equal(undescribed[0].described, false, "no name or colour to draw: a plain rule");
    assert.equal(one.find((i) => i.kind === "group").described, true);
    // Only a runtime-made data URL is ever drawn: a site's own favicon URL would be a fetch to that site.
    assert.equal(faviconSrc({ ...t(1), favicon: "data:image/png;base64,AAAA" }), "data:image/png;base64,AAAA");
    assert.equal(faviconSrc({ ...t(1), favicon: "https://evil.example/f.ico" }), null);
    assert.equal(faviconSrc({ ...t(1), favicon: "javascript:alert(1)" }), null);
    assert.ok(tabMatches(t(1), "s1.EXAMPLE") && !tabMatches(t(1), "nope"));
});

test("spend with no electricity price: an item that opens Settings on the one field", async () => {
    const { attentionItems } = await import("../src/chat/attention.ts");
    const here = { id: "local", name: "This browser", kind: "browser", online: true, contractVersion: 1, grants: [], capabilities: { localSettings: true, attention: ["spend-no-electricity-price"] } };
    const [item] = attentionItems([here], new Map(), (r, fix) => fix.kind === "settings");
    assert.equal(item.level, "limits");
    assert.deepEqual({ kind: item.fix.kind, find: item.fix.find }, { kind: "settings", find: "Electricity price" });
});

test("attentionItems: reported and checked codes once each, problems first, fixes only where this device can apply them", async () => {
    const { attentionItems, attentionCount } = await import("../src/chat/attention.ts");
    const rt = (id, caps) => ({ id, name: id === "local" ? "This browser" : "Lab box", kind: "browser", online: true, contractVersion: 1, grants: [], capabilities: caps });
    const here = rt("local", { localSettings: true, archive: { folder: "needs-grant" }, attention: ["no-model"] });
    const box = rt("box", { attention: ["no-utility-model", "some-future-code"] });
    const local = new Map([["local", ["no-model", "tab-groups", "site-access"]]]);
    const canFix = (r, fix) => r.id === "local" && (fix.kind === "settings" || fix.kind === "act");
    const items = attentionItems([here, box], local, canFix);
    assert.deepEqual(items.map((i) => i.key), [
        "local:no-model",                       // blocks: first, and once though both reported and checked
        "local:archive-folder-lapsed", "local:site-access", "box:some-future-code",   // limits
        "local:tab-groups", "box:no-utility-model",                                   // suggests
    ]);
    assert.equal(items.find((i) => i.key === "local:no-model").fix.kind, "settings");
    assert.equal(items.find((i) => i.key === "box:no-utility-model").fix, undefined, "fixed on the box, not from here");
    assert.match(items.find((i) => i.code === "some-future-code").detail, /does not know/, "an unknown code is said in general words");
    assert.equal(attentionCount(items), 4, "suggestions are never counted");
    // A dismissed suggestion is gone; a dismissed PROBLEM is not something a dismissal can hide.
    const kept = attentionItems([here, box], local, canFix, new Set(["local:tab-groups", "local:site-access"]));
    assert.ok(!kept.some((i) => i.key === "local:tab-groups"));
    assert.ok(kept.some((i) => i.key === "local:site-access"));
    // A runtime's text is never trusted as a code: long or non-string entries are dropped.
    const odd = attentionItems([rt("x", { attention: ["a".repeat(65), 7, "ok-code"] })], new Map(), () => false);
    assert.deepEqual(odd.map((i) => i.code), ["ok-code"]);
});

test("deleteFolderNote: a delete names the archive folder only where it reaches one, and says when", async () => {
    const { deleteFolderNote } = await import("../src/chat/row-menu.tsx");
    assert.match(deleteFolderNote({ folder: "connected" }), /also removed from your archive folder/);
    assert.match(deleteFolderNote({ folder: "needs-grant" }), /when that is reconnected/);
    for (const a of [undefined, { folder: "none" }, { folder: "unsupported" }, { folder: "some-future-state" }]) {
        assert.equal(deleteFolderNote(a), null, JSON.stringify(a));
    }
});

test("certItems: a button only where pressing one would work, and nothing at all until it is close", async () => {
    // Renewal took away the thing that used to catch a forgotten device: a certificate lapsed and took the device out
    // of the account with it. A device that keeps connecting now keeps itself current, so the only signal left is
    // telling someone — early enough to act, and only while acting is still possible.
    const { certItems, CERT_WARN_MS, CERT_URGENT_MS } = await import("../src/chat/attention.ts");
    const now = Date.parse("2026-10-04T12:00:00Z");
    const at = (ms, over = {}) => certItems({ notAfterMs: now + ms, renewable: true, issuerOnline: true, ...over }, now);
    const one = (ms, over) => { const i = at(ms, over); assert.equal(i.length, 1, JSON.stringify(i)); return i[0]; };

    assert.deepEqual(certItems(null, now), [], "no certificate: nothing to say");
    assert.deepEqual(at(CERT_WARN_MS + 60_000), [], "plenty of time: silence, so the list stays about what needs a hand");

    // Inside the window: one item, naming the remedy that exists.
    const soon = one(CERT_WARN_MS - 60_000);
    assert.equal(soon.level, "limits");
    assert.equal(soon.runtime, undefined, "it is about THIS device, not a machine on the account");
    assert.match(soon.title, /runs out in 1[34] days/);
    assert.match(soon.detail, /pair it again/i);

    // Close in, it stops being something to get round to: missing it costs a re-pairing, not a press.
    assert.equal(one(CERT_URGENT_MS - 60_000).level, "blocks");
    assert.match(one(86_400_000 - 1000).title, /runs out today/, "the last day is named, not rounded to zero");

    // EXPIRED: nothing can renew it, because it can no longer prove who it is. No button, and the title says so.
    const gone = one(-60_000);
    assert.equal(gone.code, "cert-expired");
    assert.equal(gone.level, "blocks");
    assert.equal(gone.fix, undefined);
    assert.match(gone.detail, /[Pp]air it again/);
});

test("certItems: a button only where pressing one would work, and a different sentence for each reason it would not", async () => {
    // A button that does nothing, in the one place a person is judging how much time they have, is worse than saying
    // there is no shortcut. Each refusal names the remedy that does work and differs in WHY there is nothing quicker.
    const { certItems, attentionCount, CERT_WARN_MS } = await import("../src/chat/attention.ts");
    const now = Date.parse("2026-10-04T12:00:00Z");
    const one = (over) => certItems({ notAfterMs: now + CERT_WARN_MS - 60_000, renewable: true, issuerOnline: true, canRenew: true, ...over }, now)[0];

    // The one that earns it: renewable, something awake to sign, and a surface that can carry the press out.
    const ready = one({});
    assert.deepEqual(ready.fix, { kind: "act", label: "Renew" });
    assert.match(ready.detail, /changes nothing else/);

    // THE SIGNER now earns a button too, of a different kind: signing revocations is the one grant a renewal may
    // never re-issue, so its remedy is a refreshed pairing — which IS something this device can start, by showing a
    // code. It used to say "only the root key may renew. Open that one", which was true of the rule and useless as an
    // instruction, since nothing on the root renews anything. The rule above is unchanged: a button only where
    // pressing one works. What changed is that pressing one now works here.
    const signer = one({ mayRevoke: true });
    assert.deepEqual(signer.fix, { kind: "devices", label: "Refresh pairing" });
    assert.match(signer.detail, /refreshes its pairing/);
    assert.match(signer.detail, /Nothing is lost/);
    assert.doesNotMatch(signer.detail, /Open that one/);

    const no = {
        // Paired BY another device, so it has no root-signed predecessor and never will.
        delegated: [one({ renewable: false }), /nothing to renew/],
        // Renewable in principle, but nothing is awake to sign it.
        away: [one({ issuerOnline: false }), /None is right now/],
        // THE SURFACE cannot act, which is a different question from whether the account would allow it. Kept apart
        // precisely so a screen with no wiring says what is true rather than drawing a control that does nothing.
        unwired: [one({ canRenew: false }), /not something this screen can do/],
    };
    for (const [what, [item, why]] of Object.entries(no)) {
        assert.equal(item.fix, undefined, `${what} offers no button`);
        assert.match(item.detail, why, what);
        assert.match(item.detail, /pair(ed)?( it)? again/i, `${what} names the remedy that works`);
    }
    // `canRenew` absent is the same as false: a surface that has not wired it up offers nothing.
    assert.equal(certItems({ notAfterMs: now + 60_000, renewable: true, issuerOnline: true }, now)[0].fix, undefined);
    // And they all count in the badge: they are problems, not suggestions.
    assert.equal(attentionCount([ready, signer, ...Object.values(no).map(([i]) => i)]), 5);
});

test("attentionItems: a lapse says something new each time it comes back, and stops asking once it cannot work", async () => {
    // The failure this is for: a card that told someone to choose an option their browser does not offer, every
    // restart, with no fix available and no way to put it away. The third telling has to be able to say so.
    const { attentionItems } = await import("../src/chat/attention.ts");
    const rt = { id: "local", name: "This browser", kind: "browser", online: true, contractVersion: 1, grants: [], capabilities: { archive: { folder: "needs-grant" } } };
    const after = (n) => attentionItems([rt], new Map(), () => true, new Set(), () => n)[0];

    const first = after(0);
    assert.equal(first.title, "The archive folder needs reconnecting");
    assert.match(first.detail, /if the browser's prompt offers/i, "offered as a possibility, never as a promise");

    const again = after(1);
    assert.equal(again.title, "The archive folder lapsed again");
    assert.match(again.detail, /allowed only until the browser restarted/);
    assert.match(again.detail, /Not every browser offers one/);

    const settled = after(2);
    assert.equal(settled.title, "This browser will not keep the archive folder");
    assert.match(settled.detail, /nothing further to do about it here/);
    assert.match(settled.detail, /still searchable/, "and what is NOT lost, since nothing can be done");
    assert.equal(settled.fix.label, "Reconnect", "the same one-click fix at every stage");

    // Only that last one can be put away, and only through the stored dismissal every suggestion uses.
    assert.equal(first.hideable, undefined);
    assert.equal(again.hideable, undefined);
    assert.equal(settled.hideable, true);
    assert.equal(attentionItems([rt], new Map(), () => true, new Set(["local:archive-folder-lapsed"]), () => 2).length, 0);
    assert.equal(attentionItems([rt], new Map(), () => true, new Set(["local:archive-folder-lapsed"]), () => 1).length, 1, "and not before then");
});

test("pairing words: codes and fingerprints in fours as wmlbox prints them, and each failure says what to do next", async () => {
    const { groupFour, pairingProblem } = await import("../src/pairing/api.ts");
    assert.equal(groupFour("7K3MQ9XD"), "7K3M Q9XD");
    assert.equal(groupFour("3f9a0c21b7e4"), "3f9a 0c21 b7e4");
    assert.equal(groupFour("7k3m-q9 xd"), "7k3m q9xd", "a typed code's own spacing is not kept");
    assert.match(pairingProblem({ reason: "timed-out" }), /new code/);
    assert.match(pairingProblem({ reason: "no-offer" }), /No device is waiting/);
    assert.match(pairingProblem({ reason: "chain" }), /nothing was paired/);
    // A refusal the library words itself (a delegate passing on what it does not hold) is said as it is.
    assert.equal(pairingProblem(new Error("This device cannot pass on approve.")), "This device cannot pass on approve.");
    assert.match(pairingProblem(undefined), /did not complete/);
});

test("fakePairing: an unknown code, a scope a delegate does not hold, and a join answered from the other side", async () => {
    const { fakePairing } = await import("../src/pairing/fake-pairing.ts");
    const f = fakePairing({ latencyMs: 0, grantable: ["view", "drive"], membership: null });
    f.addOffer("ABCD 1234", { label: "Tablet", role: "client", fingerprint: "aaaabbbbcccc" });
    await assert.rejects(f.lookupOffer("ZZZZ9999"), (e) => e.reason === "no-offer");
    const found = await f.lookupOffer("abcd-1234");
    assert.deepEqual(found.grant.scopes, ["view", "drive"]);
    await assert.rejects(f.confirmOffer(found, { ...found.grant, scopes: ["view", "approve"] }), /cannot pass on approve/);
    await f.confirmOffer(found, found.grant);
    assert.equal(f.confirmed[0].label, "Tablet");
    const h = await f.beginOffer({ hubUrl: "wss://hub.example", label: "Phone" });
    f.answer();
    assert.equal((await h.done).label, "Phone");
    assert.equal((await f.load()).label, "Phone");
});

test("routes: the hash names a session or a view, round trip; old links and nonsense still open the page", async () => {
    const { parseRoute, formatRoute } = await import("../src/chat/route.ts");
    for (const r of [{ main: "settings", tab: "devices" }, { main: "settings" }, { main: "search" }, { main: "attention" }, { session: "laptop:3f9a0c21" }, {}]) {
        assert.deepEqual(parseRoute(formatRoute(r)), r, JSON.stringify(r));
    }
    assert.equal(formatRoute({ main: "settings", tab: "devices" }), "#/settings/devices");
    assert.equal(formatRoute({ session: "laptop:3f9a0c21" }), "#/s/laptop%3A3f9a0c21");
    assert.deepEqual(parseRoute("#s=laptop%3A3f9a0c21"), { session: "laptop:3f9a0c21" }, "the old form still opens a session");
    assert.deepEqual(parseRoute("#/settings/nope"), { main: "settings" }, "an unknown tab is Settings on its first tab");
    assert.deepEqual(parseRoute("#/wherever"), {}, "an unknown place is the list");
    assert.equal(formatRoute({ session: "laptop:x", main: "search" }), "#/search", "a view drawn over a session is what is on screen");
});

// --- section: an anchor after the settings tab ---

test("routes (section): #/settings/extension/backup round-trips; an unknown or misplaced anchor is dropped; old hashes are unchanged", async () => {
    const { parseRoute, formatRoute } = await import("../src/chat/route.ts");
    const r = { main: "settings", tab: "extension", anchor: "backup" };
    assert.equal(formatRoute(r), "#/settings/extension/backup");
    assert.deepEqual(parseRoute("#/settings/extension/backup"), r);
    assert.deepEqual(parseRoute(formatRoute(r)), r);
    assert.deepEqual(parseRoute("#/settings/extension"), { main: "settings", tab: "extension" }, "no anchor stays none");
    assert.equal(formatRoute({ main: "settings", tab: "extension" }), "#/settings/extension");
    assert.deepEqual(parseRoute("#/settings/extension/nope"), { main: "settings", tab: "extension" }, "an unknown anchor is ignored");
    assert.deepEqual(parseRoute("#/settings/extension/backup/extra"), r, "trailing parts are ignored");
    assert.deepEqual(parseRoute("#/settings/devices/backup"), { main: "settings", tab: "devices" }, "an anchor another tab does not have is dropped");
    assert.deepEqual(parseRoute("#/settings/nope/backup"), { main: "settings" });
    assert.equal(formatRoute({ main: "settings", tab: "devices", anchor: "backup" }), "#/settings/devices", "never written under a tab that lacks it");
    assert.equal(formatRoute({ main: "settings", anchor: "backup" }), "#/settings");
    assert.equal(formatRoute({ main: "search", tab: "extension", anchor: "backup" }), "#/search");
    for (const h of ["#/settings", "#/settings/devices", "#/search", "#/attention", "#/s/laptop%3A3f9a0c21", ""]) assert.equal(formatRoute(parseRoute(h)), h, h);
});

// --- the extension's settings by address: a panel tab, a section, one setting (LINKS.md, "Addresses") ---

test("routes (panel): every panel tab and every section it draws round-trips under settings/extension", async () => {
    const { parseRoute, formatRoute } = await import("../src/chat/route.ts");
    const { PANEL_SECTIONS, PANEL_TABS } = await import("../src/contract/contract-config.ts");
    for (const panelTab of PANEL_TABS) {
        const t = { main: "settings", tab: "extension", panelTab };
        assert.equal(formatRoute(t), `#/settings/extension/${panelTab}`);
        assert.deepEqual(parseRoute(formatRoute(t)), t, panelTab);
        for (const section of PANEL_SECTIONS[panelTab]) {
            const r = { ...t, section };
            assert.equal(formatRoute(r), `#/settings/extension/${panelTab}/${section}`);
            assert.deepEqual(parseRoute(formatRoute(r)), r, `${panelTab}/${section}`);
        }
    }
    assert.deepEqual(parseRoute("#/settings/extension/advanced/shell"), { main: "settings", tab: "extension", panelTab: "advanced", section: "shell" }, "LINKS.md's example");
    assert.deepEqual(parseRoute("#/settings/extension/permissions/policies"), { main: "settings", tab: "extension", panelTab: "permissions", section: "policies" }, "LINKS.md's other example");
});

test("routes (panel): an unknown or misplaced panel tab or section drops to the address above it; backup stays the anchor", async () => {
    const { parseRoute, formatRoute } = await import("../src/chat/route.ts");
    const ext = { main: "settings", tab: "extension" };
    assert.deepEqual(parseRoute("#/settings/extension/backup"), { ...ext, anchor: "backup" }, "the old anchor is unchanged: no panel tab is named backup");
    assert.deepEqual(parseRoute("#/settings/extension/nope"), ext, "an unknown panel tab is the Extension tab");
    assert.deepEqual(parseRoute("#/settings/extension/advanced/nope"), { ...ext, panelTab: "advanced" }, "an unknown section is its panel tab");
    assert.deepEqual(parseRoute("#/settings/extension/advanced/policies"), { ...ext, panelTab: "advanced" }, "a section of ANOTHER panel tab is dropped");
    assert.deepEqual(parseRoute("#/settings/extension/advanced/shell/extra"), { ...ext, panelTab: "advanced", section: "shell" }, "trailing parts are ignored");
    assert.deepEqual(parseRoute("#/settings/devices/advanced/shell"), { main: "settings", tab: "devices" }, "a panel tab exists only under Extension");
    assert.deepEqual(parseRoute("#/settings/extension/constructor"), ext, "an Object.prototype name is not a panel tab");
    assert.deepEqual(parseRoute("#/settings/extension/advanced/constructor"), { ...ext, panelTab: "advanced" }, "…nor a section");
    assert.equal(formatRoute({ main: "settings", tab: "devices", panelTab: "advanced", section: "shell" }), "#/settings/devices", "never written under a tab other than Extension");
    assert.equal(formatRoute({ ...ext, panelTab: "advanced", section: "policies" }), "#/settings/extension/advanced", "a section is written only under its own panel tab");
    assert.equal(formatRoute({ ...ext, panelTab: "nope", section: "shell" }), "#/settings/extension");
    assert.equal(formatRoute({ ...ext, section: "shell" }), "#/settings/extension", "a section with no panel tab is not written");
    assert.equal(formatRoute({ ...ext, anchor: "backup", panelTab: "advanced" }), "#/settings/extension/backup", "the anchor wins, as the parser reads it first");
});

test("routes (setting): setting/<key> names one config key's row; a key with no row, or an unknown one, is the list", async () => {
    const { parseRoute, formatRoute } = await import("../src/chat/route.ts");
    const { DEFAULT_CONFIG, SETTING_PLACES } = await import("../src/contract/contract-config.ts");
    for (const setting of Object.keys(DEFAULT_CONFIG)) {
        if (!Object.hasOwn(SETTING_PLACES, setting)) {
            assert.deepEqual(parseRoute(`#/setting/${setting}`), {}, `${setting} has no row`);
            assert.equal(formatRoute({ setting }), "", setting);
            continue;
        }
        assert.equal(formatRoute({ setting }), `#/setting/${setting}`);
        assert.deepEqual(parseRoute(formatRoute({ setting })), { setting }, setting);
    }
    assert.deepEqual(parseRoute("#/setting/ocrNumCtx"), {}, "ocrNumCtx is a config key with no row in the panel");
    assert.deepEqual(parseRoute("#/setting/autoApproveReadonly"), { setting: "autoApproveReadonly" }, "LINKS.md's example");
    assert.deepEqual(parseRoute("#/setting/apiKey"), { setting: "apiKey" }, "a secret's ROW has an address; the route carries no value");
    for (const h of ["#/setting/nope", "#/setting", "#/setting/", "#/setting/constructor", "#/setting/__proto__", "#/setting/toString"]) assert.deepEqual(parseRoute(h), {}, h);
    assert.equal(formatRoute({ setting: "nope" }), "");
    assert.equal(formatRoute({ setting: "nope", session: "laptop:x" }), "#/s/laptop%3Ax", "an unknown key falls through to what else is on screen");
    assert.equal(formatRoute({ main: "search", setting: "apiKey" }), "#/search", "a main view is drawn over it");
});

test("routes (link addresses): every address in LINKS.md's table, read as a window-ml: destination is, round-trips", async () => {
    const { parseRoute, formatRoute } = await import("../src/chat/route.ts");
    // A `window-ml:` link is parsed as parseRoute("#/" + address) (LINKS.md); these are the table's rows and examples.
    for (const a of ["s/hub:box-2:3fa91c2e", "search", "attention", "settings", "settings/devices", "settings/extension", "settings/extension/backup",
        "settings/extension/advanced", "settings/extension/advanced/shell", "settings/extension/permissions/policies", "setting/autoApproveReadonly"]) {
        const r = parseRoute("#/" + a);
        assert.notDeepEqual(r, {}, a);
        assert.deepEqual(parseRoute(formatRoute(r)), r, a);
    }
    assert.deepEqual(parseRoute("#/s/hub:box-2:3fa91c2e"), { session: "hub:box-2:3fa91c2e" }, "the key stays whole; whoever splits it splits on the LAST colon");
});

test("deviceItems: an iPhone or iPad reading the hosted client in a tab is offered the home screen, once", async () => {
    const { deviceItems } = await import("../src/chat/attention.ts");
    const here = { installed: false, ios: true, installable: true };
    const [it] = deviceItems(here);
    assert.equal(it.key, "this-device:add-to-home");
    assert.equal(it.level, "suggests", "dismissible: telling someone twice about a menu they declined is nagging");
    assert.equal(it.runtime, undefined, "it is about the thing in your hand, not a machine it talks to");
    assert.equal(it.fix, undefined, "Safari exposes no install API, so there is nothing to wire a button to");
    assert.match(it.detail, /Add to Home Screen/);

    // Each fact on its own is enough to say nothing at all.
    assert.deepEqual(deviceItems({ ...here, installed: true }), [], "already an app");
    assert.deepEqual(deviceItems({ ...here, ios: false }), [], "elsewhere the browser offers its own prompt");
    assert.deepEqual(deviceItems({ ...here, installable: false }), [], "an extension page and a WebView cannot be installed");
    assert.deepEqual(deviceItems(here, new Set(["this-device:add-to-home"])), [], "and it stays dismissed");
});

test("revokerItems: only a hub that KEEPS the record and holds none warns, and it points at the root", async () => {
    const { revokerItems, attentionCount } = await import("../src/chat/attention.ts");

    // The two silences. `unknown` is an older hub, a record that did not verify, and an account nobody has asked
    // about yet — all the same from here, and none of them a reason to tell somebody their removals do not work.
    assert.deepEqual(revokerItems("unknown"), [], "a warning that fires against every older hub is one people dismiss");
    assert.deepEqual(revokerItems("signer"), [], "a signer exists: nothing to say");

    const [it] = revokerItems("none");
    assert.equal(it.code, "no-revoker");
    assert.equal(it.key, "this-account:no-revoker");
    assert.equal(it.runtime, undefined, "it is about the ACCOUNT, not one of its machines");
    assert.equal(it.level, "limits", "every removal still works where you make it; what fails is reaching the others");
    assert.equal(attentionCount([it]), 1, "and it counts, because it is a problem rather than a suggestion");

    // THE SUBJECT IS THAT NO DEVICE CURRENTLY HOLDS THE GRANT, not that the account can never revoke: the root can
    // grant it to one, and that is the whole point of saying anything.
    assert.match(it.title, /No device can remove another/);
    assert.match(it.detail, /root key/, "the remedy, which is the only reason to raise it");
    assert.doesNotMatch(it.detail, /never|cannot be fixed|permanent/i, "it is a thing to go and do, not a defect");
    // What it costs, said plainly, because nothing else on the page shows it: the removal LOOKS like it worked.
    assert.match(it.detail, /go on trusting the removed device/);
    assert.equal(it.fix.kind, "devices", "pairing is where a grant is given, on this surface");

    assert.deepEqual(revokerItems("none", new Set(["this-account:no-revoker"])), [], "and it stays dismissed");
});

// --- renewing through a runtime paired without permission to pair devices (#815, #817) ---

test("canSignRenewal: online and not known to lack may_pair; absent counts as able, the UPGRADE of a list that never carried it", async () => {
    const { canSignRenewal, renewalSigners } = await import("../src/chat/renew.ts");
    const rt = (name, online, mayPair) => ({ id: name, name, online, ...(mayPair === undefined ? {} : { mayPair }) });
    // Every combination, the default included: a runtime list from before this was read has no `mayPair` at all.
    for (const online of [true, false]) for (const mayPair of [true, false, undefined]) {
        assert.equal(canSignRenewal(rt("x", online, mayPair)), online && mayPair !== false, `online=${online} mayPair=${mayPair}`);
    }
    assert.deepEqual(renewalSigners([rt("Work laptop", false, true), rt("Home desktop", true, false), rt("Old", true, undefined)]),
        { signers: ["Work laptop"], cannot: ["Home desktop"] }, "only a definite yes names a signer, only a definite no rules one out");
});

test("certItems: a browser that is awake but may not pair is named, with who can, instead of 'open one of your browsers'", async () => {
    const { certItems } = await import("../src/chat/attention.ts");
    const now = 1_000_000_000_000;
    const soon = now + 5 * 86_400_000;
    const [named] = certItems({ notAfterMs: soon, renewable: true, issuerOnline: false, canRenew: true, signers: { signers: ["Work laptop"], cannot: ["Home desktop"] } }, now);
    assert.match(named.detail, /Home desktop was paired without permission to pair devices, so it cannot renew this one\. Work laptop can: open it and try again\./);
    assert.equal(named.fix, undefined, "no button: pressing it would ask the browser that cannot");
    assert.doesNotMatch(named.detail, /root device/, "nothing on the root device renews another device");
    const [nobody] = certItems({ notAfterMs: soon, renewable: true, issuerOnline: false, signers: { signers: [], cannot: ["Home desktop", "Den"] } }, now);
    assert.match(nobody.detail, /Home desktop and Den were paired without permission to pair devices, so they cannot renew this one\. None of your browsers that can is known here, so pair this device again/);
    // Control: with nobody awake at all, the old sentence stands.
    const [asleep] = certItems({ notAfterMs: soon, renewable: true, issuerOnline: false, signers: { signers: ["Work laptop"], cannot: [] } }, now);
    assert.match(asleep.detail, /None is right now/);
});

test("renewSelf: never asks a runtime that may not pair, and turns either refusal into a sentence naming who can", async () => {
    const { renewSelf } = await import("../src/chat/renew.ts");
    const rt = (name, online, mayPair) => ({ id: name, name, online, ...(mayPair === undefined ? {} : { mayPair }) });
    const world = (answer) => { const asked = []; return { asked, host: { async send(c) { asked.push(c.runtime); return answer(c); } }, pairing: { install: async () => {} } }; };
    // Known not to be able: not asked at all.
    let w = world(() => ({ ok: true, data: { notAfterMs: 1 } }));
    let r = await renewSelf(w.host, w.pairing, [rt("Home desktop", true, false), rt("Work laptop", false, true)], "p");
    assert.deepEqual(w.asked, []);
    assert.match(r.problem, /^Home desktop was paired without permission to pair devices.*Work laptop can: open it and try again\.$/);
    // Not known (an older client list, or a runtime seen before this was read): asked, and BOTH refusals map, #817's and
    // the pre-#817 chain checker's, since a runtime on the old code still answers with the latter.
    for (const message of ["an intermediate may not pair",
        "this runtime was paired without permission to pair devices, so it cannot renew another device's certificate; renew it from the root device, or from a browser paired with that permission",
        "this runtime was paired without permission to pair devices, so it cannot renew another device's certificate; renew it from a browser paired with that permission, or pair the device again"]) {
        w = world(() => ({ ok: false, error: { code: "conflict", message } }));
        r = await renewSelf(w.host, w.pairing, [rt("Den", true, undefined), rt("Work laptop", false, true)], "p");
        assert.deepEqual(w.asked, ["Den"]);
        assert.equal(r.problem, "Den was paired without permission to pair devices, so it cannot renew this one. Work laptop can: open it and try again.", message);
    }
    // Control: any other refusal is passed through as it was.
    w = world(() => ({ ok: false, error: { code: "conflict", message: "its own certificate is expiring" } }));
    r = await renewSelf(w.host, w.pairing, [rt("Den", true, true)], "p");
    assert.equal(r.problem, "its own certificate is expiring");
});

// --- renewing this device's own certificate: asking a runtime, and keeping only what checks out ---

test("renewSelf: tries each browser that is awake, installs what comes back, and stops dead on a chain that does not check out", async () => {
    const { renewSelf } = await import("../src/chat/renew.ts");
    const rt = (id, online = true) => ({ id, name: id, online });
    const world = (sends, install) => {
        const asked = [];
        const installed = [];
        const host = { async send(c) { asked.push(c.runtime); return sends(c); } };
        const pairing = { install: install === null ? undefined : async (chain) => { installed.push(chain); return install?.(chain); } };
        return { host, pairing, asked, installed };
    };
    const chain = ["Zm9v", "YmFy"];
    const ok = (over = {}) => ({ ok: true, data: { notAfterMs: 42, chain, ...over } });

    // The happy path: asked once, installed once.
    let w = world(() => ok());
    let r = await renewSelf(w.host, w.pairing, [rt("a")], "p");
    assert.deepEqual([r.ok, r.installed, r.notAfterMs], [true, true, 42]);
    assert.deepEqual([w.asked, w.installed], [["a"], [chain]]);

    // A runtime that REFUSES is not the end of it: another may simply answer, and the reasons are about that runtime
    // (too near its own expiry to sign a useful window) rather than about this device.
    w = world((c) => (c.runtime === "a" ? { ok: false, error: { code: "conflict", message: "its own certificate is expiring" } } : ok()));
    r = await renewSelf(w.host, w.pairing, [rt("a"), rt("b")], "p");
    assert.deepEqual([r.ok, w.asked], [true, ["a", "b"]]);

    // Every one refusing reports the FIRST reason: the later ones say the same thing.
    w = world(() => ({ ok: false, error: { code: "conflict", message: "its own certificate is expiring" } }));
    r = await renewSelf(w.host, w.pairing, [rt("a"), rt("b")], "p");
    assert.deepEqual([r.ok, r.problem], [false, "its own certificate is expiring"]);

    // Asleep ones are never asked, and the answer says what to do rather than failing in general words.
    w = world(() => ok());
    r = await renewSelf(w.host, w.pairing, [rt("a", false)], "p");
    assert.deepEqual([r.ok, w.asked], [false, []]);
    assert.match(r.problem, /Open one and try again/);

    // NOT DUE: a success with nothing to keep. The runtime answered with the window it already has, which is the
    // idempotent path, and a caller should say nothing about it.
    w = world(() => ({ ok: true, data: { notAfterMs: 99 } }));
    r = await renewSelf(w.host, w.pairing, [rt("a")], "p");
    assert.deepEqual([r.ok, r.installed, w.installed], [true, false, []]);

    // A chain that does not check out STOPS it: that is not another runtime's problem to solve, and trying the next
    // one would be asking a second machine to vouch for the first one's answer.
    w = world(() => ok(), () => { throw new Error("That certificate is for another device. Nothing was changed."); });
    r = await renewSelf(w.host, w.pairing, [rt("a"), rt("b")], "p");
    assert.deepEqual([r.ok, w.asked], [false, ["a"]]);

    // AND A KEPT CERTIFICATE SAYS SO, so whatever is showing the old window re-reads at once. The keyring is
    // otherwise only re-read hourly, and nothing told the inbox that the thing it was warning about had just been
    // fixed: the card kept saying "your access runs out in 5 days", which reads as a press that did nothing.
    const { certChanged } = await import("../src/pairing/pairing-state.ts");
    const before = certChanged.value;
    w = world(() => ok());
    await renewSelf(w.host, w.pairing, [rt("a")], "p");
    assert.equal(certChanged.value, before + 1, "an installed renewal bumps it");

    // The paths that keep NOTHING do not bump it: there is no new window for anyone to re-read.
    w = world(() => ({ ok: true, data: { notAfterMs: 99 } }));
    await renewSelf(w.host, w.pairing, [rt("a")], "p");
    w = world(() => ({ ok: false, error: { code: "conflict", message: "no" } }));
    await renewSelf(w.host, w.pairing, [rt("a")], "p");
    assert.equal(certChanged.value, before + 1, "not due, and refused, change nothing");
    assert.match(r.problem, /for another device/);

    // A surface with no keyring to install into asks nobody.
    w = world(() => ok(), null);
    r = await renewSelf(w.host, w.pairing, [rt("a")], "p");
    assert.deepEqual([r.ok, w.asked], [false, []]);
});

// --- nested asks: the chat page and the phone answer one by its id ---

test("a nested ask inside a running step: the page (and the phone, which embeds it) answers it by its id, and the runtime's own event closes it", async () => {
    const { fake, store } = world();
    const id = "a0123456789abcdef01234567";
    fake.addSession(summary("laptop", "ask00001", { status: "waiting", pendingApprovals: 1 }), [
        agentStart("ask00001"), step("ask00001", 1, { pending: true, result: undefined, asks: [{ id, kind: "sh", facts: { argv: ["ls"] }, state: "pending", raisedAt: 1 }] }),
    ]);
    const svc = hostServices(store, { kind: "web", prefs: { get: () => undefined, set() {} }, openImage() {}, saveFile() {}, copyText: async () => true });
    await flush();
    store.open("laptop:ask00001");
    await flush();
    svc.answerApproval("laptop:ask00001", 1, false, false, "not that", id);
    await flush();
    assert.deepEqual(fake.commands.at(-1), { type: "approval.answer", session: { runtime: "laptop", hash: "ask00001" }, seq: 1, decision: "deny", feedback: "not that", ask: id });
    const st = sessionMap.get("laptop:ask00001").steps.find((s) => s.seq === 1);
    assert.deepEqual(st.asks.map((a) => [a.state, a.note]), [["denied", "not that"]], "closed by the runtime's event, not optimistically");
    assert.equal(st.pending, true, "the step itself keeps running");
});

// --- unread: a session with news since this device's baseline, until it has been opened (read-marks.ts) ---

const ALL_STATUSES = ["running", "waiting", "done", "error", "cancelled", "capped", "interrupted"];
const K = "laptop:aaaa0001";
/** Unread as the list asks it: the runtime's clock and this device's agree here, and nothing is open unless said. */
const unread = (st, key, ts, open = false, status = "done") => isUnread(st, key, status, ts, ts, open);

test("read marks: only a run that ended badly keeps its words once read; the set is the rule", () => {
    // Enumerated, not sampled: a status added to the index must be decided here on purpose.
    assert.deepEqual([...UNTIL_READ].sort(), ["cancelled", "capped", "error", "interrupted"]);
});

test("a bad ending's dot ignores the baseline: on a fresh device an old failure keeps its dot until it is opened here", () => {
    const fresh = readStateFrom(undefined, 5000);
    // Ended long before this device's first open: not unread (no bold title), but its dot is still news.
    for (const st of UNTIL_READ) {
        assert.equal(unread(fresh, K, 100, false, st), false);
        assert.equal(endingSeen(fresh, K, st, 100), false, `${st}: the dot stays until seen here`);
        assert.equal(endingSeen(markSeen(fresh, K, 100), K, st, 100), true, `${st}: opened, the dot goes`);
        assert.equal(endingSeen(markSeen(fresh, K, 100), K, st, 150), false, `${st}: it went wrong again, the dot is back`);
    }
    // A status that is not a bad ending never has a dot to drop.
    for (const st of ALL_STATUSES.filter((x) => !UNTIL_READ.has(x))) assert.equal(endingSeen(markSeen(fresh, K, 100), K, st, 100), false);
});

test("unread: the baseline is taken once, and nothing at or before it is unread, whatever its status", () => {
    const st = readStateFrom(undefined, 1000);
    assert.equal(st.since, 1000);
    assert.deepEqual(st.seen, {});
    for (const _ of ALL_STATUSES) assert.equal(unread(st, K, 1000), false, "at the baseline");
    assert.equal(unread(st, K, 400), false, "before it: the first open marks nothing");
    // Loading again later finds the stored baseline and never moves it.
    const stored = { since: 1000, seen: {} };
    assert.equal(readStateFrom(stored, 9999).since, 1000);
    // Reading and marking never move it either.
    assert.equal(markSeen(st, K, 2000).since, 1000);
});

test("unread: a session that moves after the baseline is unread until it is opened, and again when it moves", () => {
    let st = readStateFrom(undefined, 1000);
    assert.equal(unread(st, K, 1500), true, "moved after the baseline, or created on another device");
    assert.equal(unread(st, K, 1500, true), false, "the one open is never unread");
    st = markSeen(st, K, 1500);
    assert.equal(unread(st, K, 1500), false, "opened: seen");
    assert.equal(unread(st, K, 1800), true, "resumed and moved again: news again");
    assert.equal(unread(st, "laptop:bbbb0002", 1500), true, "another session is not read by this one");
    // Never moves a mark back, and an unchanged mark is the SAME object, so the caller skips the write.
    assert.equal(markSeen(st, K, 1400), st);
    assert.equal(markSeen(st, K, 1500), st);
    assert.equal(markSeen(st, K, NaN), st);
});

test("unread: a RUNNING session is never unread; once done, or waiting, its newer event is", () => {
    let st = readStateFrom(undefined, 1000);
    st = markSeen(st, K, 1100);
    assert.equal(unread(st, K, 1500, false, "running"), false, "moved after the mark, but working: its dot says so");
    assert.equal(unread(st, K, 1500, false, "done"), true, "the same session once it ended");
    assert.equal(unread(st, K, 1500, false, "waiting"), true, "stopped to wait on you");
    assert.equal(unread(readStateFrom(undefined, 1000), K, 1500, false, "running"), false, "and never, with no mark either");
});

// --- the seen-mark's storage writes are throttled while a session streams ---

test("read marks: a burst of events writes storage once or twice, and the last stamp is stored when the session is left", () => {
    let t = 0, tick = null;
    const writes = [];
    const w = throttledWriter((v) => writes.push(v), 2000, () => t, { set: (f) => { tick = f; return 1; }, clear: () => { tick = null; } });
    for (let i = 0; i < 100; i++) { t = i * 10; w.put(i); }   // one second of events
    assert.deepEqual(writes, [0], "the first goes at once, the rest wait");
    w.flush();   // left the session
    assert.deepEqual(writes, [0, 99], "the newest stamp, once");
    w.flush();
    assert.equal(writes.length, 2, "nothing pending, nothing written");
    // The trailing write also fires by itself when the window ends.
    t = 5000; w.put(200); t = 5100; w.put(201);
    assert.equal(writes.length, 3);
    t = 7100; tick();
    assert.deepEqual(writes.slice(2), [200, 201]);
});

test("view prefs: markRead through a burst writes the baseline and one or two marks, flushReadMarks stores the last", () => {
    const prefs = fakePrefs();
    let sets = 0;
    const set = prefs.set.bind(prefs);
    prefs.set = (k, v) => { if (k === READ_KEY) sets++; return set(k, v); };
    installViewPrefs(prefs);
    flushReadMarks();
    const base = sets;
    for (let i = 1; i <= 50; i++) markRead(K, 1000 + i);
    assert.ok(sets - base <= 2, `${sets - base} writes for 50 events`);
    assert.equal(readState.value.seen[K], 1050, "the screen has the newest at once");
    flushReadMarks();
    assert.equal(prefs.all.get(READ_KEY).seen[K], 1050, "left the session: the last stamp is stored");
});

test("unread: the clocks are told apart: the baseline is this device's, the marks are the runtime's", () => {
    const st = { since: 1000, seen: { [K]: 5_000_000 } };
    assert.equal(isUnread(st, K, "done", 5_000_100, 900, false), false, "runtime stamp is later than the mark, but the device clock says before the baseline");
    assert.equal(isUnread(st, K, "done", 5_000_100, 1100, false), true);
});

test("unread: a bad ending is unread like any other news, and read once seen", () => {
    let st = readStateFrom(undefined, 1000);
    for (const _ of UNTIL_READ) assert.equal(unread(st, K, 1200), true);
    st = markSeen(st, K, 1200);
    assert.equal(unread(st, K, 1200), false);
    assert.equal(unread(st, K, 1260), true, "resumed and failed again");
});

test("unread: a device keeps the newest marks only, and drops anything stored that is not a stamp", () => {
    let st = readStateFrom(undefined, 0);
    for (let i = 0; i < READ_MARKS_MAX + 20; i++) st = markSeen(st, `laptop:${i}`, 1000 + i);
    assert.equal(Object.keys(st.seen).length, READ_MARKS_MAX);
    assert.equal(st.seen["laptop:0"], undefined, "the oldest went");
    assert.equal(st.seen[`laptop:${READ_MARKS_MAX + 19}`], 1000 + READ_MARKS_MAX + 19, "the newest stayed");
    assert.equal(st.since, 0, "the cap does not touch the baseline");
    assert.deepEqual(readMarksFrom({ a: 1, b: "2", c: null, d: Infinity, e: 3 }), { a: 1, e: 3 });
});

test("unread: THE UPGRADE: marks stored without a baseline load with it set now, nothing suddenly unread, a read ending still read", () => {
    // What the first version wrote: a flat key → stamp map. Junk is the same as nothing.
    const old = { [K]: 100, "laptop:bbbb0002": 80 };
    assert.equal(hasBaseline(old), false);
    const st = readStateFrom(old, 5000);
    assert.equal(st.since, 5000);
    assert.deepEqual(st.seen, old);
    for (const k of Object.keys(old)) assert.equal(unread(st, k, 4000), false, "everything that already existed is not news");
    assert.equal(unread(st, K, 5100), true, "but what moves afterwards is");
    for (const raw of [undefined, null, "x", 7, [], [1, 2]]) {
        const j = readStateFrom(raw, 5000);
        assert.deepEqual(j, { since: 5000, seen: {} });
        assert.equal(hasBaseline(raw), false);
    }
});

test("view prefs: the baseline is written the first time, a read mark is this device's, and both survive a reload", () => {
    const prefs = fakePrefs();
    const t0 = Date.now();
    installViewPrefs(prefs);
    const first = prefs.all.get(READ_KEY);
    assert.ok(first.since >= t0 && first.since <= Date.now(), "the baseline is stored on first load");
    assert.deepEqual(first.seen, {});
    markRead(K, 100);
    flushReadMarks();   // the writer is throttled (below); this test is about what is written, not when
    assert.deepEqual(prefs.all.get(READ_KEY).seen, { [K]: 100 });
    assert.equal(prefs.all.get(READ_KEY).since, first.since);
    const before = prefs.all.get(READ_KEY);
    markRead(K, 100);   // seen again, nothing new: no write
    assert.equal(prefs.all.get(READ_KEY), before);
    // A reload: the state is re-read from storage, the baseline is the stored one, and an unseen session stays unread.
    installViewPrefs(fakePrefs({ [READ_KEY]: prefs.all.get(READ_KEY) }));
    assert.equal(readState.value.since, first.since);
    assert.equal(unread(readState.value, K, 100), false);
    assert.equal(isUnread(readState.value, "laptop:cccc0003", "done", first.since + 5, first.since + 5, false), true);
    // The upgrade through the real loader: the old flat map is kept, a baseline is added and stored.
    const up = fakePrefs({ [READ_KEY]: { [K]: 100 } });
    installViewPrefs(up);
    assert.deepEqual(readState.value.seen, { [K]: 100 });
    assert.equal(up.all.get(READ_KEY).since, readState.value.since);
});

// --- the summary page's tabs and the tasks page: their addresses ---

test("routes (summary): every summary tab has an address after the session's; an unknown tab is the summary tab", async () => {
    const { parseRoute, formatRoute, SUMMARY_TABS } = await import("../src/chat/route.ts");
    for (const summary of SUMMARY_TABS) {
        const r = { session: "laptop:3f9a0c21", summary };
        assert.deepEqual(parseRoute(formatRoute(r)), r, summary);
    }
    assert.equal(formatRoute({ session: "laptop:3f9a0c21", summary: "summary" }), "#/s/laptop%3A3f9a0c21/summary", "the home tab has no tab part");
    assert.equal(formatRoute({ session: "laptop:3f9a0c21", summary: "tasks" }), "#/s/laptop%3A3f9a0c21/summary/tasks");
    assert.deepEqual(parseRoute("#/s/laptop%3A3f9a0c21/summary/nope"), { session: "laptop:3f9a0c21", summary: "summary" });
    assert.deepEqual(parseRoute("#/s/laptop:3f9a0c21/summary/tasks"), { session: "laptop:3f9a0c21", summary: "tasks" }, "a bare ':' reads the same");
});

test("routes (summary): the key is ONE segment; an old address whose key holds an encoded '/' still opens; a step part would fit beside", async () => {
    const { parseRoute, formatRoute } = await import("../src/chat/route.ts");
    assert.deepEqual(parseRoute("#/s/lab%2Fbox%3A1d2e3f40"), { session: "lab/box:1d2e3f40" }, "written encoded, as formatRoute writes it");
    assert.equal(formatRoute({ session: "lab/box:1d2e3f40" }), "#/s/lab%2Fbox%3A1d2e3f40");
    assert.deepEqual(parseRoute("#/s/laptop%3A3f9a0c21/step/4"), { session: "laptop:3f9a0c21" }, "an unknown part after the key opens the session");
});

test("routes (tasks): #/tasks and one status preset round-trip; an unknown status is the page unfiltered", async () => {
    const { parseRoute, formatRoute } = await import("../src/chat/route.ts");
    const { TASK_STATUSES } = await import("../src/chat/task-rows.ts");
    assert.deepEqual(parseRoute("#/tasks"), { main: "tasks" });
    for (const status of TASK_STATUSES) assert.deepEqual(parseRoute(formatRoute({ main: "tasks", status })), { main: "tasks", status }, status);
    assert.deepEqual(parseRoute("#/tasks/nope"), { main: "tasks" });
    assert.deepEqual(parseRoute("#/tasks/running/done"), { main: "tasks", status: "running" }, "one status at most");
    assert.equal(formatRoute({ main: "tasks", status: "nope" }), "#/tasks");
    assert.equal(formatRoute({ main: "tasks", session: "laptop:x", summary: "tasks" }), "#/tasks", "the page drawn over a session is what is on screen");
});
