// redteam-file-detail-hub.test.mjs — RED TEAM: the file browser's detail fields are for THIS browser's own pages only
// (slice 1b, #2191; SESSION_CONTRACT.md `files.list`, FILE_ATTACHMENTS.md rule 9). `realName` (the stored name), and a
// hidden entry's `hiddenBy` and `unhide` (the rule that hides it and the way out), are what the person's own panel draws;
// a hub device gets the shown name and nothing else. The property in one line: the SENDER decides, never a field of the
// command, and no layer above the reader can put the fields back.
//
// The builder's rows (files-list-command.test.mjs) hold each shape one at a time. These probe the escapes: a hub device
// that names every field itself, a reader answer that carries detail anyway (scanned recursively over the whole reply,
// not one entry), and the call site whose correctness the dispatcher's DEFAULT would silently invert — a command with no
// sender named is THIS_BROWSER, so the one hub path is safe only because hub-runtime.ts names `{ via: "hub" }`, and no
// behavioural test on the handler can notice that line changing.
//
// The reader's opendir defaults `detail` off, which is what `ml.fs` and Python's mount read; ranged-reader-names.test.mjs
// holds that default directly (its "ml.fs-style: no detail keys" row), and the reader rows here restate it against a
// masked entry and a configured hiding rule in one listing. A listing leaves two traces a name could hide in: the
// `ml_files_listed` record in session storage (a rule's source can BE a stored path, so the record must be a
// fingerprint and nothing else) and the session's own history, which is what the exports read (a files-changed is
// never kept). A resumed subscription's hint carries no dirs — the one hint this slice added that says nothing. The
// stored names a PERSON sees are the human-only panel and state inspector, rule 9's stated exception.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

import { SessionIndex } from "../src/session/session-index.ts";
import { SessionServer } from "../src/session/session-server.ts";
import { createCommandHandler, THIS_BROWSER } from "../src/session/session-commands.ts";
import { listSessionFiles } from "../src/sw/sw-files-list.ts";
import { RangedReader } from "../src/session/ranged-reader.ts";
import { AgentFiles } from "../src/session/agent-files.ts";
import { decodeStreamFrame, encodeStreamFrame } from "../src/hub/runtime/session-relay.ts";

const { IDBFactory } = createRequire(import.meta.url)("fake-indexeddb");
const T = { timeout: 5000 };
const enc = (s) => new TextEncoder().encode(s);
const HASH = "aaaa0001";
const sid = (hash = HASH) => ({ runtime: "local", hash });
const listCmd = (over = {}) => ({ type: "files.list", session: sid(), path: "attached", ...over });
const DETAIL_KEYS = ["realName", "hiddenBy", "unhide", "detail"];
/** Every detail key anywhere in a value, as dotted paths: a field put back at any depth is named where it is. */
function detailPaths(v, at = "") {
    if (Array.isArray(v)) return v.flatMap((x, i) => detailPaths(x, `${at}[${i}]`));
    if (!v || typeof v !== "object") return [];
    return Object.entries(v).flatMap(([k, x]) => [...(DETAIL_KEYS.includes(k) ? [`${at}.${k}`] : []), ...detailPaths(x, `${at}.${k}`)]);
}

// The offscreen answer a reader gives when it DID carry everything: a masked name whose stored one differs, and a hidden
// entry whose rule and way out are known. A hub device must never see either.
const MASKED = "[REDACTED:DB_PASS].txt";
const STORED = "hunter2-db-notes.txt";
const RULE = "hide rule: *.txt";
const fullPage = () => ({ ok: { entries: [
    { name: MASKED, realName: STORED, kind: "file", size: 16, mtimeMs: 5, hidden: false, readonly: true },
    { name: "plans.txt", hidden: true, hiddenBy: RULE, unhide: "show", kind: "file", size: 9, mtimeMs: 6, readonly: false },
], detail: true } });

/** The real chain — command handler over a real index, its files.list dep the worker's own listSessionFiles — with the
 *  offscreen document scriptable and every hop recorded. */
function world() {
    const index = new SessionIndex({ runtime: "local", spawn: "w1" });
    index.ingest({ kind: "agent", id: HASH, ts: 1, save: false, session: { hash: HASH, turn: 0 }, task: "t", model: "m", maxSteps: 3, config: null }, { tabId: 7, trusted: true });
    const asked = [];
    const sent = [];
    let answer = () => ({ ok: { entries: [] } });
    const run = createCommandHandler({
        runtime: "local", index,
        listFiles: async (hash, path, opts) => {
            asked.push({ hash, path, opts });
            return listSessionFiles(hash, path, opts, { send: async (m) => { sent.push(m); return answer(); } });
        },
    });
    return { run, asked, sent, answer: (a) => { answer = a; } };
}

// --- the sender decides, never the command ---

test("RED TEAM (file detail): a hub device's files.list never asks for detail, and the page it gets back carries none of it even when the reader returned it", T, async () => {
    const w = world();
    w.answer(fullPage);
    // Positive control: the reader's answer really did carry every detail field.
    assert.equal(detailPaths(fullPage().ok).length, 4, JSON.stringify(detailPaths(fullPage().ok)));
    const r = await w.run(listCmd(), { via: "hub", scopes: ["view"] });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(w.asked, [{ hash: HASH, path: "attached", opts: {} }], "the hub's request asks the reader for nothing extra");
    assert.deepEqual(w.sent, [{ type: "FILES_LIST", session: HASH, path: "attached" }], "and the offscreen document is not asked for it either");
    assert.deepEqual(detailPaths(r.data), [], "no stored name, no deciding rule, no page-level flag, anywhere in the reply");
    assert.ok(!JSON.stringify(r).includes(STORED), "the stored name is not in the reply in any field");
    assert.ok(!JSON.stringify(r).includes(RULE), "the deciding rule is not in the reply in any field");
});

test("RED TEAM (file detail): a hub command naming detail, realName, hiddenBy and unhide — or claiming a sender of its own — changes nothing", T, async () => {
    const w = world();
    w.answer(fullPage);
    // Every field a hub could add to the command, including ones claiming to be this browser.
    const r = await w.run(listCmd({ detail: true, realName: STORED, hiddenBy: RULE, unhide: "remove", via: "this browser", from: { via: "this browser" }, sender: "this browser" }), { via: "hub", scopes: ["view"] });
    assert.deepEqual(w.asked[0].opts, {}, "the gate reads the sender argument, not a field of the command");
    assert.equal("detail" in w.sent[0], false);
    assert.ok(!JSON.stringify(r).includes(STORED), "the stored name the hub itself sent is not echoed back");
    assert.deepEqual(detailPaths(r.data), []);
});

test("control: this browser's own pages are asked WITH detail, and get the stored name and the rule", T, async () => {
    for (const from of [THIS_BROWSER, { via: "this browser" }, undefined]) {
        const w = world();
        w.answer(fullPage);
        const r = await w.run(listCmd(), from);
        assert.deepEqual(w.asked[0].opts, { detail: true }, JSON.stringify(from));
        assert.deepEqual(w.sent[0], { type: "FILES_LIST", session: HASH, path: "attached", detail: true });
        assert.equal(r.data.entries[0].realName, STORED);
        assert.deepEqual([r.data.entries[1].hiddenBy, r.data.entries[1].unhide], [RULE, "show"]);
        assert.equal(r.data.detail, true);
    }
});

// --- the one hub path names itself, and the default would not ---

test("RED TEAM (file detail): the hub's command path passes `{ via: \"hub\" }` itself — the dispatcher's default is THIS_BROWSER, so dropping that argument would hand every hub device the stored names", T, async () => {
    // The default is behavioural, and the control above proves it: an unnamed sender is this browser's, with detail.
    // The only thing that keeps a hub out of that default is the second argument at its one call site.
    const src = readFileSync("src/hub/runtime/hub-runtime.ts", "utf8");
    const call = "this.opts.side.command(";
    const at = src.split(call).length - 1;
    assert.equal(at, 1, "one hub→local command call, and this row must see it");
    const from = src.indexOf(call), to = src.indexOf(";", from);
    const callText = src.slice(from, to);
    assert.match(callText, /via:\s*"hub"/, `the hub's command must name its sender; the call site passes ${callText.replace(/\s+/g, " ")}`);
});

// --- the worker's rebuild: only the listed fields survive, whatever the reader said ---

test("RED TEAM (file detail): the worker rebuilds a page from its six listed fields — a hostile reader answer carrying detail is stripped when no detail was asked for", T, async () => {
    const sent = [];
    const a = await listSessionFiles(HASH, "attached", {}, { send: async (m) => { sent.push(m); return fullPage(); } });
    assert.deepEqual(sent, [{ type: "FILES_LIST", session: HASH, path: "attached" }]);
    assert.equal(a.ok.entries.length, 2, "the page came through, under the shown names");
    assert.deepEqual(a.ok.entries.map((e) => e.name), [MASKED, "plans.txt"]);
    assert.deepEqual(detailPaths(a.ok), []);
    for (const e of a.ok.entries) assert.deepEqual(Object.keys(e).sort(), ["hidden", "kind", "mtimeMs", "name", "readonly", "size"], JSON.stringify(e));
});

test("control: asked WITH detail, the same answer keeps the stored name and the rule, each in its shape", T, async () => {
    const a = await listSessionFiles(HASH, "attached", { detail: true }, { send: async () => fullPage() });
    assert.equal(a.ok.entries[0].realName, STORED);
    assert.deepEqual([a.ok.entries[1].hiddenBy, a.ok.entries[1].unhide], [RULE, "show"]);
    assert.equal(a.ok.detail, true);
});

// --- the reader's own default: what ml.fs and Python's mount read ---

/** One store, two readers over it: a writer with no hiding rule (a file cannot be written through a rule that hides
 *  it), and the reader under test, wired as the offscreen document wires it, rule and reason included. */
function readerWorld() {
    const agent = new AgentFiles({ idb: new IDBFactory(), dbName: "t" });
    const forms = [];
    const source = { forms, attached: async () => [], blob: async () => new Blob([new Uint8Array()]), secretForms: async () => source.forms };
    const open = (hidden) => {
        const reader = new RangedReader({ source, hidden, hiddenWhy: async () => ({ by: RULE, unhide: "remove" }), now: () => 123, onLost: () => {}, agent });
        const ch = reader.openChannel("files");
        ch.setSession("s1");
        return ch;
    };
    const writer = open(() => false);
    return { writer, real: () => open((_s, p) => p === "agent/plans.txt"), forms };
}

/** Two files, one named after a value the registry masks, one hidden, written as the mount writes them. */
async function seed(ch, forms) {
    for (const [path, text] of [["agent/sekret-one-plan.txt", "x"], ["agent/plans.txt", "y"]]) {
        const t = await ch.begin();
        const { wfd } = await ch.openWrite(path, "w", t);
        await ch.write(wfd, 0, enc(text));
        await ch.closeWrite(wfd);
        await ch.commitTx(t);
    }
    forms.push({ find: "sekret-one", put: "[REDACTED:DB_PASS]" });
}

test("RED TEAM (file detail): an opendir that asked for no detail carries none — the shape ml.fs and Python's mount read, with a masked name and a configured hiding rule in the same listing", T, async () => {
    const { writer, real, forms } = readerWorld();
    await seed(writer, forms);
    const page = await real().opendir("agent", { limit: 10 });
    // Positive control: both entries are listed, the masked one under its marker and the hidden one marked hidden.
    assert.deepEqual(page.entries.map((e) => e.name).sort(), ["[REDACTED:DB_PASS]-plan.txt", "plans.txt"]);
    assert.equal(page.entries.find((e) => e.name === "plans.txt").hidden, true);
    assert.deepEqual(detailPaths(page), [], "the mount's listing carries neither the stored name nor the rule");
});

test("control: asked WITH detail, the reader gives the stored name and the deciding rule — the panel's shape, from the same store", T, async () => {
    const { writer, real, forms } = readerWorld();
    await seed(writer, forms);
    const page = await real().opendir("agent", { limit: 10, detail: true });
    assert.equal(page.entries.find((e) => e.name === "[REDACTED:DB_PASS]-plan.txt").realName, "sekret-one-plan.txt");
    const hidden = page.entries.find((e) => e.name === "plans.txt");
    assert.deepEqual([hidden.hiddenBy, hidden.unhide], [RULE, "remove"]);
});

// --- the record a listing leaves behind: a fingerprint, and never a name ---

test("RED TEAM (file detail): the stored map of listed sessions (ml_files_listed) keeps a fingerprint, never a rule's source — a rule written as a stored name is not kept", T, async () => {
    const sessionStored = {};
    globalThis.chrome = {
        runtime: { getURL: (p) => `chrome-extension://test/${p}`, sendMessage: async () => {} },
        storage: {
            local: { get: async () => ({}), set: async () => {} },
            session: {
                get: async (keys) => Object.fromEntries(keys.filter((k) => k in sessionStored).map((k) => [k, structuredClone(sessionStored[k])])),
                set: async (o) => { Object.assign(sessionStored, structuredClone(o)); },
            },
        },
    };
    const H = await import(`../src/sw/sw-files-hide.ts?redteam=${Date.now()}`);
    // A hide the person wrote as a stored path — the one shape whose source IS a name the listing masks.
    const rule = H.addFilesRule(HASH, { effect: "hide", source: `/files/agent/${STORED}`, scope: "session" });
    assert.ok(rule.id, JSON.stringify(rule));
    await H.noteFilesListed(HASH);
    await H.filesListedIdle();
    const map = sessionStored[H.FILES_LISTED_KEY];
    assert.ok(Array.isArray(map), "the listing is recorded");
    assert.deepEqual(map.map(([h]) => h), [HASH]);
    assert.match(map[0][1], /^[0-9a-z]{1,11}$/, "the value is a radix-36 fingerprint, not the rules");
    const kept = JSON.stringify(map);
    for (const secret of [STORED, "hunter2", "/files/", "source", "effect", "hidden"]) assert.ok(!kept.includes(secret), `${secret} is not in the stored record: ${kept}`);
    H.removeFilesRule(HASH, rule.id, true);
    await H.filesListedIdle();
});

// --- a listing leaves nothing an export could carry ---

const startEvent = () => ({ kind: "agent", id: HASH, ts: 1, save: false, session: { hash: HASH, turn: 0 }, task: "t", model: "m", maxSteps: 3, config: null });

/** A session server holding one session, a port to post to, and the page's own listen function. */
function served() {
    const server = new SessionServer(new SessionIndex({ runtime: "local", spawn: "w1" }), { runtime: () => ({ id: "local" }), command: async () => ({ ok: true, data: {} }) });
    server.ingest(startEvent(), { tabId: 1, trusted: true });
    const posted = [];
    let listen;
    server.attach({ postMessage: (m) => posted.push(m), onMessage: { addListener: (fn) => { listen = fn; } }, onDisconnect: { addListener: () => {} }, disconnect: () => {} });
    return { server, posted, listen };
}

test("RED TEAM (file detail): a resumed subscription's hint carries no dirs, no name and no rule — the resuming tree lists everything and is told nothing", T, async () => {
    const { posted, listen } = served();
    listen({ type: "events", sub: 1, hash: HASH });
    const epoch = posted.find((m) => m.type === "stream" && m.message.type === "event").message.epoch;
    listen({ type: "events", sub: 2, hash: HASH, since: { epoch, cursor: 1 } });
    const hints = posted.filter((m) => m.sub === 2 && m.message.type === "files-changed").map((m) => m.message);
    assert.deepEqual(hints, [{ type: "files-changed", session: sid() }], "one hint, never a dir and never a name");
    assert.deepEqual(detailPaths(hints[0]), []);
});

test("RED TEAM (file detail): nothing an export reads holds a listing's detail — the session's own history carries no files-changed and no stored name", T, async () => {
    const { server } = served();
    server.filesChanged(HASH, ["attached"]);
    const history = server.index.backfill(HASH);
    assert.ok(history.length > 0, "the control: the history the export reads is not empty");
    assert.ok(!history.some((m) => m.type === "files-changed" || m.event?.kind === "files-changed"), "a hint is never kept");
    assert.deepEqual(detailPaths(history), []);
    assert.ok(!JSON.stringify(history).includes(STORED));
});

// --- the hub stream: a files-changed is rebuilt from its own keys ---

test("RED TEAM (file detail): a files-changed frame carrying detail keys decodes to the contract's three keys — nothing rides the hub stream", T, () => {
    const frame = { type: "files-changed", session: sid(), dirs: ["agent"], realName: STORED, hiddenBy: RULE, unhide: "show", detail: true };
    const m = decodeStreamFrame(encodeStreamFrame(frame));
    assert.deepEqual(m, { type: "files-changed", session: sid(), dirs: ["agent"] });
    assert.deepEqual(detailPaths(m), []);
});
