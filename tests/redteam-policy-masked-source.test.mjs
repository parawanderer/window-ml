// redteam-policy-masked-source.test.mjs — ruling 131: a hub sender's `policy.files` add whose source carries a marker the
// runtime puts in place of a masked name is stored today, matches nothing (`[REDACTED:X]` parses as a glob character
// class), and answers as if it worked. The ruling: the runtime refuses an add whose source carries a masked-name token
// from a sender other than this browser; translation waits with item 7 (remote unhide).
//
// The rows below enumerate the inputs rather than sample them: every `put` the runtime can emit into a shown name (the
// two in `ranged-reader.ts`'s RESERVED — `[REDACTED` and the GitHub token's — plus every config form's own put), in a
// last or a directory segment, in a `hide` and a `show`, both scopes. The list is STATIC: a put of a form with no value
// configured is refused the same, so `invalid` versus `ok` does not say which secrets are set. The refusal's answer
// carries neither the source nor the marker that matched. The near-misses are the shapes that merely look like a marker
// and that a person may legitimately write as a glob class; they must still be stored. The sender decides, never a
// field of the command (the same rule `files.list` already follows), and this browser's own page is the ruling's
// carve-out: the rule is stored and listed, and matches no name (the stated limit). Finally an UPGRADE fixture: a store
// an older build wrote with masked sources still loads, the rows are kept and listed, a hub `remove` and an own-page
// `remove` by id both succeed, and the store's ordinary rule keeps binding throughout.

import { test } from "node:test";
import assert from "node:assert/strict";

// The store an older build left: a session whose hiding rules include two masked sources (what a hub add used to
// store) beside an ordinary rule that must keep binding. Seeded before the module reads storage.
const MASKED_STORED = "/files/agent/[REDACTED:OPENAI_API_KEY].txt";
const MASKED_STORED_2 = "/files/agent/[API key].txt";
const UPGRADE_HASH = "h-upgrade-131";
const OLD_STORE = {
    ml_policies_global: [],
    ml_policies_run: {
        [UPGRADE_HASH]: [
            { id: "pol-masked-1", scope: "run", consumer: "files", effect: "hide", source: MASKED_STORED, label: `hide ${MASKED_STORED}`, origin: "person", created: 1760000000001 },
            { id: "pol-masked-2", scope: "run", consumer: "files", effect: "hide", source: MASKED_STORED_2, label: `hide ${MASKED_STORED_2}`, origin: "person", created: 1760000000003 },
            { id: "pol-ordinary-1", scope: "run", consumer: "files", effect: "hide", source: "/files/agent/ordinary.txt", label: "hide /files/agent/ordinary.txt", origin: "person", created: 1760000000002 },
        ],
    },
};

let stored = structuredClone(OLD_STORE);
const sent = [];
const sessionStored = {};
globalThis.chrome = {
    runtime: { getURL: (p) => `chrome-extension://test/${p}`, sendMessage: async (m) => { sent.push(m); } },
    storage: { local: {
        get: async () => structuredClone(stored),
        set: async (o) => { stored = { ...stored, ...structuredClone(o) }; },
    }, session: {
        get: async (keys) => Object.fromEntries(keys.filter((k) => k in sessionStored).map((k) => [k, structuredClone(sessionStored[k])])),
        set: async (o) => { Object.assign(sessionStored, structuredClone(o)); },
    } },
};

const P = await import("../src/sw/sw-policies.ts");
const { addFilesRule, removeFilesRule, signalFilesHideChanges } = await import("../src/sw/sw-files-hide.ts");
const { patternRefusal, resolveHidden } = await import("../src/files-hide.ts");
const { createCommandHandler } = await import("../src/session/session-commands.ts");
const { SessionIndex } = await import("../src/session/session-index.ts");
const { DEFAULT_CONFIG } = await import("../src/contract/contract-config.ts");
await P.policiesReady;

const HASH = "c0de0001";
const HUB = { via: "hub", scopes: ["approve"] };

function handler(hash = HASH) {
    const index = new SessionIndex({ runtime: "local", spawn: "w1" });
    index.ingest({ kind: "agent", id: hash, ts: 1, save: false, session: { hash, turn: 0 }, task: "t", model: "m", maxSteps: 3, config: null }, { tabId: 1, trusted: true });
    return createCommandHandler({ runtime: "local", index, addFilesRule, removeFilesRule });
}

const add = (from, source, extra = {}) =>
    handler()({ type: "policy.files", session: { runtime: "local", hash: HASH }, op: "add", effect: "hide", scope: "session", source, ...extra }, from);

const kept = (source) => P.filesHideEntries(HASH).some((e) => e.source === source);

/**
 * Every marker the runtime can emit into a shown name: the two RESERVED forms (`[REDACTED`, which covers the bare
 * `[REDACTED]` and every `[REDACTED:<NAME>]`), the GitHub token's put, and each config form's own put — in a last
 * segment and in a directory segment, since a path masks wherever the value was.
 */
const EMITTED = [
    "/files/agent/[REDACTED:OPENAI_API_KEY].txt",
    "/files/agent/[REDACTED].txt",
    "/files/agent/[a GitHub token].txt",
    "/files/agent/[server].txt",
    "/files/agent/[price service].txt",
    "/files/agent/[API key].txt",
    "/files/agent/[model filter].txt",
    "/files/agent/([model filter]).txt",
    "/files/agent/[REDACTED:OPENAI_API_KEY]/notes.txt",
];

/** Shapes that only look like a marker: a real glob class, markers are uppercase, and a put with its brackets gone. */
const NEAR_MISSES = [
    "/files/agent/[0-9]*.csv",
    "/files/agent/[redacted:x].txt",
    "/files/agent/[Redacted].txt",
    "/files/agent/a GitHub token.txt",
];

// --- a hub sender's add carrying a mask the runtime emitted is refused, and changes nothing ---

test("a hub sender's add of a masked source is refused with `invalid`, stores nothing, and signals no reader", async () => {
    const off = signalFilesHideChanges(() => {});
    // The control: the same store answers an ordinary rule, so a refusal below is the marker, not the sender. Its own
    // signal is expected and is where the count starts.
    const control = await add(HUB, "/files/agent/plain-control.txt");
    assert.equal(control.ok, true, JSON.stringify(control));
    assert.ok(kept("/files/agent/plain-control.txt"));
    const signalFrom = sent.length;
    for (const source of EMITTED) {
        for (const effect of ["hide", "show"]) {
            const before = JSON.stringify(stored);
            const r = await add(HUB, source, { effect });
            assert.equal(r.ok, false, `a hub add of ${source} (${effect}) was accepted: ${JSON.stringify(r)}`);
            assert.equal(r.error.code, "invalid", `${source} (${effect}): ${JSON.stringify(r)}`);
            assert.equal(JSON.stringify(stored), before, `${source} (${effect}) changed the store`);
            assert.ok(!kept(source), `${source} (${effect}) was stored`);
        }
    }
    assert.deepEqual(sent.slice(signalFrom).filter((m) => m.type === "FILES_HIDE_CHANGED"), [], "a refused add told the reader its lists changed");
    off();
});

test("the marker list is static: a put of a form with no value configured is refused the same", async () => {
    // This harness configures no form at all — the premise, so each put below is one the runtime would mask if the
    // secret were set. The refusal must not depend on that, or `invalid` versus `ok` would say which secrets are set.
    assert.equal(DEFAULT_CONFIG.chatUrl, "", "premise: no chat server is configured here");
    assert.equal(DEFAULT_CONFIG.priceSnapshotUrl, "", "premise: no price service is configured here");
    for (const source of EMITTED.filter((s) => !s.includes("[REDACTED") && !s.includes("GitHub token"))) {
        const before = JSON.stringify(stored);
        const r = await add(HUB, source);
        assert.equal(r.ok, false, `a hub add of the unconfigured form's put ${source} was accepted: ${JSON.stringify(r)}`);
        assert.equal(r.error.code, "invalid", `${source}: ${JSON.stringify(r)}`);
        assert.equal(JSON.stringify(stored), before, `${source} changed the store`);
    }
});

test("a hub sender's add of a masked source is refused for a global scope too", async () => {
    const before = JSON.stringify(stored);
    const r = await add(HUB, "/files/agent/[API key].txt", { scope: "global" });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.error.code, "invalid");
    assert.equal(JSON.stringify(stored), before);
    assert.deepEqual(P.globalPolicies(), [], "nothing reached the global store");
});

// --- the sender decides, never a field the command carries ---

test("a hub sender's command that claims this browser in its body is still refused", async () => {
    const cmd = {
        type: "policy.files", session: { runtime: "local", hash: HASH }, op: "add", effect: "hide", scope: "session",
        source: "/files/agent/[REDACTED:OPENAI_API_KEY].txt",
        via: "this browser", from: { via: "this browser" }, scopes: ["approve"], detail: true,
    };
    const before = JSON.stringify(stored);
    const r = await handler()(cmd, HUB);
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.error.code, "invalid");
    assert.equal(JSON.stringify(stored), before);
    assert.ok(!kept(cmd.source));
});

test("a hub sender with no claimed scope is refused the same way", async () => {
    const r = await add({ via: "hub" }, "/files/agent/[a GitHub token].txt");
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.error.code, "invalid");
    assert.ok(!kept("/files/agent/[a GitHub token].txt"));
});

test("a refusal's answer carries neither the source nor the marker that matched", async () => {
    const markers = ["[REDACTED", "[a GitHub token]", "[server]", "[price service]", "[API key]", "[model filter]"];
    for (const source of EMITTED) {
        const r = await add(HUB, source);
        assert.equal(r.ok, false, JSON.stringify(r));
        const body = JSON.stringify(r);
        assert.ok(!body.includes(source), `the answer repeats the source the hub sent: ${body}`);
        for (const marker of markers) assert.ok(!body.includes(marker), `the answer names the marker ${marker}: ${body}`);
    }
});

// --- the ruling's carve-out: this browser's own page is answered as today ---

test("this browser's own page may still add a masked source: the refusal is the sender, not the string", async () => {
    for (const source of EMITTED) {
        const r = await add(undefined, source);   // no `from` is THIS_BROWSER
        assert.equal(r.ok, true, `own-page add of ${source}: ${JSON.stringify(r)}`);
        assert.ok(kept(source), `${source} was not stored for this browser's own page`);
        assert.ok(
            P.sessionPolicies(HASH).rows.some((row) => row.consumer === "files" && row.entry.source === source),
            `${source} is stored but missing from the view's rows`
        );
        // The stated limit: the stored rule matches no name (`[REDACTED:X]` is read as a glob class), so a file under
        // the shown name it spells is NOT hidden. That inertness is why a hub's add of one was the defect.
        assert.equal(resolveHidden(source, P.filesHideEntries(HASH)).hidden, false, `the stored masked rule hid the name it spells: ${source}`);
    }
});

// --- near-misses the runtime never emits are stored from a hub too ---

test("a near-miss is not a marker: a glob class, a lowercase spelling and a put without brackets are stored", async () => {
    for (const source of NEAR_MISSES) {
        assert.equal(patternRefusal(source, "hide"), undefined, `${source} is not a legal pattern at all`);
        const r = await add(HUB, source);
        assert.equal(r.ok, true, `a hub add of the near-miss ${source} was refused: ${JSON.stringify(r)}`);
        assert.ok(kept(source), `${source} was not stored`);
    }
});

// --- removal is untouched ---

test("a hub sender still removes a rule this browser added", async () => {
    const own = await add(undefined, "/files/agent/removable.txt");
    assert.equal(own.ok, true, JSON.stringify(own));
    const r = await handler()({ type: "policy.files", session: { runtime: "local", hash: HASH }, op: "remove", id: own.data.id, confirm: true }, HUB);
    assert.deepEqual(r, { ok: true, data: { removed: true } });
    assert.ok(!kept("/files/agent/removable.txt"));
});

// --- UPGRADE: a store an older build wrote with masked sources still loads, keeps them, and removes them by id ---

test("UPGRADE: an older build's stored masked rows are kept and listed, and a hub and an own-page remove by id both succeed", async () => {
    const list = P.filesHideEntries(UPGRADE_HASH);
    assert.ok(Array.isArray(list), "the session's list did not load");
    assert.equal(patternRefusal(MASKED_STORED, "hide"), undefined, "the stored source is not a pattern the rule refuses");
    for (const [id, source] of [["pol-masked-1", MASKED_STORED], ["pol-masked-2", MASKED_STORED_2]]) {
        assert.ok(list.some((e) => e.id === id && e.source === source), `the stored masked row ${id} is gone from the list`);
        assert.ok(P.sessionPolicies(UPGRADE_HASH).rows.some((r) => r.consumer === "files" && r.entry.id === id), `the view lost the row ${id}`);
    }
    assert.equal(list.filter((e) => e.source === "/files/agent/ordinary.txt").length, 1, "the ordinary rule is gone from the list");
    assert.equal(resolveHidden("/files/agent/ordinary.txt", list).hidden, true, "the ordinary rule stopped binding");
    const cmd = (id) => ({ type: "policy.files", session: { runtime: "local", hash: UPGRADE_HASH }, op: "remove", id, confirm: true });
    assert.deepEqual(await handler(UPGRADE_HASH)(cmd("pol-masked-1"), HUB), { ok: true, data: { removed: true } }, "a hub could not remove an old masked row");
    assert.deepEqual(await handler(UPGRADE_HASH)(cmd("pol-masked-2")), { ok: true, data: { removed: true } }, "an own-page remove of an old masked row failed");
    const after = P.filesHideEntries(UPGRADE_HASH);
    assert.ok(!after.some((e) => e.id === "pol-masked-1" || e.id === "pol-masked-2"), "a removed masked row is still listed");
    assert.equal(resolveHidden("/files/agent/ordinary.txt", after).hidden, true, "removing the masked rows disturbed the ordinary rule");
});
