// redteam-policy-masked-source.test.mjs — ruling 131: a hub sender's `policy.files` add whose source carries a marker the
// runtime puts in place of a masked name is stored today, matches nothing (`[REDACTED:X]` parses as a glob character
// class), and answers as if it worked. The ruling: the runtime refuses an add whose source carries a masked-name token
// from a sender other than this browser; translation waits with item 7 (remote unhide).
//
// The rows below enumerate the inputs rather than sample them: every `put` the runtime can emit into a shown name (the
// two in `ranged-reader.ts`'s RESERVED — `[REDACTED` and the GitHub token's — plus every config form's own put), in a
// last or a directory segment, in a `hide` and a `show`, both scopes. The near-misses are the shapes that merely look
// like a marker and that a person may legitimately write as a glob class; they must still be stored. The sender decides,
// never a field of the command (the same rule `files.list` already follows), and this browser's own page is the ruling's
// carve-out, pinned as today's behaviour. Finally an UPGRADE fixture: a store an older build wrote with a masked source
// still loads, and its other rules still bind — what becomes of the masked row itself is the builder's call, so it is
// not asserted.

import { test } from "node:test";
import assert from "node:assert/strict";

// The store an older build left: a session whose hiding rules include a masked source (what a hub add used to store)
// beside an ordinary rule that must keep binding. Seeded before the module reads storage.
const MASKED_STORED = "/files/agent/[REDACTED:OPENAI_API_KEY].txt";
const OLD_STORE = {
    ml_policies_global: [],
    ml_policies_run: {
        "h-upgrade-131": [
            { id: "pol-masked-1", scope: "run", consumer: "files", effect: "hide", source: MASKED_STORED, label: `hide ${MASKED_STORED}`, origin: "person", created: 1760000000001 },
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
await P.policiesReady;

const HASH = "c0de0001";
const HUB = { via: "hub", scopes: ["approve"] };

function handler() {
    const index = new SessionIndex({ runtime: "local", spawn: "w1" });
    index.ingest({ kind: "agent", id: HASH, ts: 1, save: false, session: { hash: HASH, turn: 0 }, task: "t", model: "m", maxSteps: 3, config: null }, { tabId: 1, trusted: true });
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
    for (const [i, source] of EMITTED.entries()) {
        for (const effect of ["hide", "show"]) {
            // A control for the first iteration: the same store answers an ordinary rule, so a refusal is the marker.
            if (i === 0 && effect === "hide") {
                const control = await add(HUB, "/files/agent/plain-control.txt");
                assert.equal(control.ok, true, JSON.stringify(control));
                assert.ok(kept("/files/agent/plain-control.txt"));
            }
            const before = JSON.stringify(stored);
            const r = await add(HUB, source, { effect });
            assert.equal(r.ok, false, `a hub add of ${source} (${effect}) was accepted: ${JSON.stringify(r)}`);
            assert.equal(r.error.code, "invalid", `${source} (${effect}): ${JSON.stringify(r)}`);
            assert.equal(JSON.stringify(stored), before, `${source} (${effect}) changed the store`);
            assert.ok(!kept(source), `${source} (${effect}) was stored`);
        }
    }
    assert.deepEqual(sent.filter((m) => m.type === "FILES_HIDE_CHANGED"), [], "a refused add told the reader its lists changed");
    off();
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

// --- the ruling's carve-out: this browser's own page is answered as today ---

test("this browser's own page may still add a masked source: the refusal is the sender, not the string", async () => {
    for (const source of EMITTED) {
        const r = await add(undefined, source);   // no `from` is THIS_BROWSER
        assert.equal(r.ok, true, `own-page add of ${source}: ${JSON.stringify(r)}`);
        assert.ok(kept(source), `${source} was not stored for this browser's own page`);
    }
    // The stored rule matches no name: `[REDACTED:X]` is read as a glob class, which is why a hub's add of one is the
    // defect the ruling refuses. Pinned once, on the first form.
    assert.equal(resolveHidden(EMITTED[0], P.filesHideEntries(HASH)).hidden, false, "the stored masked rule matched the name it spells");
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

// --- UPGRADE: a store an older build wrote with a masked source still loads and keeps binding its other rules ---

test("UPGRADE: an older build's stored masked source does not stop the session's list loading or its other rules binding", () => {
    const list = P.filesHideEntries("h-upgrade-131");
    assert.ok(Array.isArray(list), "the session's list did not load");
    assert.equal(patternRefusal(MASKED_STORED, "hide"), undefined, "the stored source is not a pattern the rule refuses");
    assert.equal(list.filter((e) => e.source === "/files/agent/ordinary.txt").length, 1, "the ordinary rule is gone from the list");
    assert.equal(resolveHidden("/files/agent/ordinary.txt", list).hidden, true, "the ordinary rule stopped binding");
    assert.ok(P.sessionPolicies("h-upgrade-131").rows.some((r) => r.consumer === "files" && r.entry.id === "pol-ordinary-1"), "the view lost the ordinary row");
    // What becomes of the masked row itself (dropped on load, or kept and inert) is the builder's call: not asserted.
});
