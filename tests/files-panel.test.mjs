// files-panel.test.mjs — the files panel (src/chat/files-panel.tsx) over the client store and the fake host: when a folder is
// asked for, what a row shows, what a `files-changed` hint re-lists, and what the header button says. The panel is a
// plain file tree first; the annotations (hidden, the model's name) are checked as a layer on top of it
// (docs/spec/FILE_ATTACHMENTS.md, "The files panel" and "The file browser shows the mounts").
import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";
import "./stub-css.mjs";
import { ChatStore } from "../src/chat/chat-store.ts";
import { FakeHost } from "../src/chat/fake-host.ts";
import { SESSION_CONTRACT_VERSION } from "../src/session/session-host.ts";

const dom = new JSDOM("<body></body>", { pretendToBeVisual: true });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, getComputedStyle: dom.window.getComputedStyle, HTMLElement: dom.window.HTMLElement, Node: dom.window.Node, Event: dom.window.Event, ShadowRoot: dom.window.ShadowRoot });
const { h, render } = createRequire(import.meta.url)("preact");
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
// An effect runs after paint, which jsdom's `requestAnimationFrame` puts a frame away.
const frame = () => new Promise((r) => setTimeout(r, 60));

let FilesPanel, FilesButton, filesOpen, loadFilesOpen, setFilesOpen, FILES_OPEN_KEY, cursorTip;
before(async () => {
    ({ FilesPanel, FilesButton, filesOpen, loadFilesOpen, setFilesOpen, FILES_OPEN_KEY } = await import("../src/chat/files-panel.tsx"));
    ({ cursorTip } = await import("../src/sidebar/ui-kit.tsx"));
});

const KEY = "r:aaaa0001";
const runtime = { id: "r", name: "r", kind: "browser", online: true, contractVersion: SESSION_CONTRACT_VERSION, capabilities: { chat: true, agent: true }, grants: [{ scope: "view" }, { scope: "drive" }] };
const summary = { id: { runtime: "r", hash: "aaaa0001" }, kind: "agent", status: "running", task: "t", createdTs: 1000, lastTs: 1000, pendingApprovals: 0, saved: true };
const file = (name, over = {}) => ({ name, size: 100, mtimeMs: 1795100000000, ...over });
const dir = (name, children, over = {}) => ({ name, children, ...over });

let host, store, root;
const listed = () => host.commands.filter((c) => c.type === "files.list" && c.limit !== 1).map((c) => `${c.path}${c.cursor ? "@" + c.cursor : ""}`);
async function setup(tree, pageSize, rt = runtime) {
    host = new FakeHost({ runtimes: [rt], sessions: [{ summary }] });
    if (pageSize) host.filesPageSize = pageSize;
    host.setFiles(KEY, tree);
    store = new ChatStore(host);
    store.start();
    await flush();
    store.open(KEY);
    await flush();
    root = document.createElement("div");
    document.body.innerHTML = "";
    document.body.appendChild(root);
    // what the page does with a `files-changed` hint the host delivers on the subscription: the store reacts to it
    return store;
}
const mountPanel = async () => { render(h(FilesPanel, { store, sessionKey: KEY, narrow: false }), root); await frame(); await flush(); };
const rows = () => [...root.querySelectorAll(".fp-row")];
const rowOf = (label) => rows().find((r) => r.querySelector(".fp-name")?.textContent === label);
const click = async (el) => { assert.ok(el, `no such row in: ${root.innerHTML.slice(0, 400)}`); el.dispatchEvent(new dom.window.Event("click", { bubbles: true })); await flush(); };
const prefs = (init = {}) => { const m = new Map(Object.entries(init)); return { get: (k) => m.get(k), set: (k, v) => m.set(k, v), m }; };
const TREE = [
    // `sub` holds two entries: a folder of one under `attached/` is drawn as its file (the section on handle folders, below)
    dir("attached", [file("a.txt"), file("b.txt"), file("c.txt"), dir("sub", [file("deep.txt"), dir("empty", [])])]),
    dir("agent", []),
];

// --- whether the panel is open: closed by default, remembered per device, never moved by an attach ---

beforeEach(() => { filesOpen.value = false; });

test("the panel is closed by default", () => {
    loadFilesOpen(prefs());
    assert.equal(filesOpen.value, false);
});

test("open state survives a reload: the remembered key is read back, and a change is written", () => {
    const p = prefs({ [FILES_OPEN_KEY]: true });
    loadFilesOpen(p);
    assert.equal(filesOpen.value, true, "a reload reads the remembered state");
    setFilesOpen(false);
    assert.equal(p.m.get(FILES_OPEN_KEY), false);
    loadFilesOpen(prefs({ [FILES_OPEN_KEY]: false }));
    assert.equal(filesOpen.value, false);
});

test("an attach moves the count and does not open the panel", async () => {
    await setup(TREE);
    loadFilesOpen(prefs());
    render(h(FilesButton, { store, sessionKey: KEY }), root);
    await flush();
    assert.equal(root.querySelector(".chat-files-n").textContent, "4");
    host.setFiles(KEY, [TREE[0].children ? dir("attached", [...TREE[0].children, file("new.txt")]) : TREE[0], TREE[1]]);
    store.filesChanged(KEY);
    await flush();
    assert.equal(root.querySelector(".chat-files-n").textContent, "5", "the count moved");
    assert.equal(filesOpen.value, false, "and the panel stayed shut");
    assert.equal(root.querySelector(".chat-files-btn").getAttribute("aria-expanded"), "false");
});

// --- the header button: with the agent's count absent it never presents `attached` as the total ---

const hover = (el) => { for (const t of ["pointermove", "PointerMove"]) el.dispatchEvent(new dom.window.Event(t, { bubbles: true })); };

test("with `agent` absent the button's name and tip say \"N attached files\"; with it, the total", async () => {
    await setup(TREE);
    host.filesCountsAgent = false;
    await store.refreshFilesCount(KEY);
    render(h(FilesButton, { store, sessionKey: KEY }), root);
    await flush();
    const btn = root.querySelector(".chat-files-btn");
    assert.equal(btn.getAttribute("aria-label"), "4 attached files");
    cursorTip.value = null;
    hover(btn);
    assert.equal(cursorTip.value?.text, "4 attached files");
    host.filesCountsAgent = true;
    host.setFiles(KEY, [TREE[0], dir("agent", [file("out.json"), file("o2.json")])]);
    await store.refreshFilesCount(KEY);
    await flush();
    assert.equal(root.querySelector(".chat-files-btn").getAttribute("aria-label"), "6 files", "4 attached and 2 made by runs");
});

test("a runtime that does not list files has no button", async () => {
    await setup(TREE);
    host.filesListed = false;
    await store.refreshFilesCount(KEY);
    render(h(FilesButton, { store, sessionKey: KEY }), root);
    await flush();
    assert.equal(root.querySelector(".chat-files-btn"), null);
});

// --- listing: lazy, paged ---

test("a directory is fetched only when it is opened, once, and again after it was closed", async () => {
    await setup(TREE);
    await mountPanel();
    assert.deepEqual(listed(), [""], "only the root while nothing is open");
    assert.deepEqual(rows().map((r) => r.querySelector(".fp-name").textContent), ["attached", "agent"]);
    await click(rowOf("attached"));
    assert.deepEqual(listed(), ["", "attached"]);
    await click(rowOf("attached"));   // close
    assert.equal(rowOf("a.txt"), undefined, "a closed folder holds nothing");
    await click(rowOf("attached"));
    assert.deepEqual(listed(), ["", "attached", "attached"], "reopening asks again, so what it shows is not stale");
});

test("`next` fetches the next page, from a \"more\" row", async () => {
    await setup(TREE);
    host.filesPageSize = 2;
    await mountPanel();
    await click(rowOf("attached"));
    assert.deepEqual(rows().map((r) => r.querySelector(".fp-name").textContent), ["attached", "a.txt", "b.txt", "agent"]);
    const more = root.querySelector(".fp-more");
    assert.ok(more, "a more row");
    await click(more);
    assert.deepEqual(listed(), ["", "attached", "attached@2"]);
    assert.deepEqual(rows().map((r) => r.querySelector(".fp-name").textContent), ["attached", "a.txt", "b.txt", "c.txt", "sub", "agent"]);
    assert.equal(root.querySelector(".fp-more"), null, "none on the last page");
});

// --- rows ---

test("a hidden entry shows its name, a hidden mark, its size and time, and nothing to preview", async () => {
    await setup([dir("attached", [file("keys.env", { hidden: true, size: 2048 })]), dir("agent", [])]);
    await mountPanel();
    await click(rowOf("attached"));
    const r = rowOf("keys.env");
    assert.ok(r.querySelector(".fp-hidden"), "the hidden mark");
    assert.equal(r.querySelector(".fp-hidden").getAttribute("aria-label"), "Hidden", "named, not only drawn");
    assert.equal(r.querySelector(".fp-size").textContent, "2.00 KiB");
    assert.ok(r.querySelector(".fp-time").textContent.length > 0);
    assert.equal(r.tagName, "DIV", "a file row is not a button: there is nothing to open");
    assert.equal(root.querySelector("img, pre, iframe"), null, "no preview");
});

test("two entries with one shown label are two rows, each with its own size", async () => {
    await setup([dir("attached", [file("data.csv", { size: 10 }), file("data.csv", { size: 3000 })]), dir("agent", [])]);
    await mountPanel();
    await click(rowOf("attached"));
    const same = rows().filter((r) => r.querySelector(".fp-name").textContent === "data.csv");
    assert.equal(same.length, 2);
    assert.deepEqual(same.map((r) => r.querySelector(".fp-size").textContent), ["10 B", "2.93 KiB"]);
});

test("a folder whose shown name is shared is not openable and says why; a file of that name needs nothing", async () => {
    await setup([dir("attached", [dir("old", []), dir("old", [])]), dir("agent", [])]);
    await mountPanel();
    await click(rowOf("attached"));
    const olds = rows().filter((r) => r.querySelector(".fp-name").textContent === "old");
    assert.equal(olds.length, 2);
    for (const o of olds) { assert.equal(o.getAttribute("aria-disabled"), "true"); assert.notEqual(o.tagName, "BUTTON"); }
    await click(olds[0]);
    assert.deepEqual(listed(), ["", "attached"], "never asked for through the shared name");
    cursorTip.value = null;
    hover(olds[0]);
    assert.equal(cursorTip.value?.text, "Two entries share this name");
});

test("a row shows `realName` when there is one and carries the annotation; without it the masked name, no annotation", async () => {
    await setup([dir("attached", [file("upload-1.txt", { realName: "quarterly report.txt" }), file("plain.txt")]), dir("agent", [])]);
    await mountPanel();
    await click(rowOf("attached"));
    const r = rowOf("quarterly report.txt");
    assert.ok(r, "the stored name is shown");
    assert.equal(rowOf("upload-1.txt"), undefined);
    const note = r.querySelector(".fp-sees");
    assert.equal(note.getAttribute("aria-label"), "The model sees this as upload-1.txt");
    cursorTip.value = null;
    hover(note);
    assert.equal(cursorTip.value?.text, "The model sees this as upload-1.txt");
    assert.equal(rowOf("plain.txt").querySelector(".fp-notes").children.length, 0, "a row with no annotation is a plain row");
});

test("an empty folder says so, and a failed listing says why where the rows would be", async () => {
    await setup(TREE);
    await mountPanel();
    await click(rowOf("agent"));
    assert.match(root.textContent, /Nothing here yet/);
    host.handlers["files.list"] = (c) => (c.path === "attached" ? { ok: false, error: { code: "unavailable", message: "the runtime is unreachable" } } : undefined);
    await click(rowOf("attached"));
    assert.match(root.querySelector(".fp-error").textContent, /unreachable/);
});

// --- a `files-changed` hint ---

test("a hint naming an open folder re-lists it; one naming a closed folder does not; with no `dirs` every open one is re-listed", async () => {
    await setup(TREE);
    await mountPanel();
    await click(rowOf("attached"));
    await click(rowOf("agent"));
    const before = listed().length;
    store.filesChanged(KEY, { dirs: ["attached"] });
    await flush();
    assert.deepEqual(listed().slice(before), ["attached"], "the named open folder");
    const b2 = listed().length;
    store.filesChanged(KEY, { dirs: ["attached/sub"] });
    await flush();
    assert.deepEqual(listed().slice(b2), [], "a closed folder is left alone");
    const b3 = listed().length;
    store.filesChanged(KEY, {});
    await flush();
    assert.deepEqual(listed().slice(b3).sort(), ["", "agent", "attached"], "every open folder, the root included");
});

test("the hint arrives over the host's subscription and reaches the store through the feed; the panel shows what changed", async () => {
    await setup(TREE);
    await mountPanel();
    await click(rowOf("attached"));
    host.setFiles(KEY, [dir("attached", [file("a.txt"), file("fresh.txt")]), dir("agent", [])]);
    host.filesChanged(KEY, ["attached"]);
    await flush();
    assert.ok(rowOf("fresh.txt"), "listed again");
});

test("a re-list keeps as many pages as were showing", async () => {
    await setup(TREE);
    host.filesPageSize = 2;
    await mountPanel();
    await click(rowOf("attached"));
    await click(root.querySelector(".fp-more"));
    assert.ok(rowOf("sub"));
    store.filesChanged(KEY, { dirs: ["attached"] });
    await flush();
    assert.ok(rowOf("sub"), "the second page is read back, so the list does not shrink under the person");
});

test("the read-only mark shows only where a row differs from its folder", async () => {
    const ro = (n) => ({ ...n, readonly: true, ...(n.children ? { children: n.children.map(ro) } : {}) });
    await setup([ro(dir("attached", [dir("3fa91c2", [file("report.pdf")])])), dir("agent", [file("mine.txt"), file("pinned.txt", { readonly: true })])]);
    await mountPanel();
    await click(rowOf("attached"));
    await click(rowOf("agent"));
    assert.ok(rowOf("attached").querySelector(".fp-ro"), "attached/ differs from the root, which is writable");
    assert.equal(rowOf("report.pdf").querySelector(".fp-ro"), null, "a file inside a read-only folder says nothing more, drawn as its handle folder's one row");
    assert.equal(rowOf("mine.txt").querySelector(".fp-ro"), null);
    assert.ok(rowOf("pinned.txt").querySelector(".fp-ro"), "a read-only file in a writable folder is marked");
});

test("a folder row's size cell is empty", async () => {
    await setup(TREE);
    await mountPanel();
    assert.equal(rowOf("attached").querySelector(".fp-size").textContent, "");
});

// --- the row menu: what fileAction offers, and the stored path the panel builds for it ---

const { fileAction, showWords } = await import("../src/chat/files-menu.tsx");
const entry = (over = {}) => ({ name: "n", kind: "file", size: 1, mtimeMs: 1, hidden: false, readonly: false, ...over });

test("fileAction: no detail, no stored path, or a glob character in any segment: none", () => {
    assert.equal(fileAction(entry(), "agent/a.txt", false), null, "a hub listing");
    assert.equal(fileAction(entry(), null, true), null, "a parent's stored path was not known");
    assert.equal(fileAction(entry(), "", true), null, "the root itself");
    for (const stored of ["agent/a*.txt", "agent/a?.txt", "agent/[x]/a.txt", "a*/b.txt", "agent/a[.txt"]) assert.equal(fileAction(entry(), stored, true), null, stored);
    assert.deepEqual(fileAction(entry({ name: "ok" }), "agent/a.b-c d.txt", true), { kind: "hide", source: "/files/agent/a.b-c d.txt" }, "positive control: other characters are literal");
});

test("fileAction: a shown row hides its stored path; a hidden one removes its rule, shows a file, and offers a directory nothing", () => {
    assert.deepEqual(fileAction(entry(), "agent/a.txt", true), { kind: "hide", source: "/files/agent/a.txt" });
    assert.deepEqual(fileAction(entry({ kind: "dir" }), "agent/d", true), { kind: "hide", source: "/files/agent/d" });
    const hidden = (over) => entry({ hidden: true, ...over });
    assert.deepEqual(fileAction(hidden({ unhide: "remove", hiddenBy: "pol-9" }), "agent/a.txt", true), { kind: "remove", id: "pol-9" });
    assert.deepEqual(fileAction(hidden({ unhide: "remove", hiddenBy: "pol-9", kind: "dir" }), "agent/d", true), { kind: "remove", id: "pol-9" }, "the rule on exactly the folder is removable");
    assert.deepEqual(fileAction(hidden({ unhide: "show", hiddenBy: "default:dotenv" }), "agent/.env", true), { kind: "show", source: "/files/agent/.env" });
    assert.equal(fileAction(hidden({ unhide: "show", hiddenBy: "pol-1", kind: "dir" }), "agent/d", true), null, "a show releases the row and nothing under it");
    assert.equal(fileAction(hidden({}), "agent/a.txt", true), null, "the runtime did not say which rule");
    assert.equal(fileAction(hidden({ unhide: "remove" }), "agent/a.txt", true), null, "a removal with no rule id");
    assert.equal(fileAction(hidden({ unhide: "delete", hiddenBy: "x" }), "agent/a.txt", true), null);
});

test("showWords: a folder's wording does not claim only the folder", () => {
    assert.equal(showWords(entry(), "a.txt"), "The model can read a.txt from its next cell.");
    const d = showWords(entry({ kind: "dir" }), "docs");
    assert.match(d, /everything in it that no other rule hides/);
    assert.match(d, /^The model can read docs and everything in it/);
});

/** The `⋮` button of the row labelled `label`, among rows that have a menu. */
const menuBtn = (label) => [...root.querySelectorAll(".fp-row-wrap")].find((w) => w.querySelector(".fp-name")?.textContent === label)?.querySelector(".fp-more-btn");

test("the panel builds a subfolder's stored path from realName: the hide it sends names the stored folder and file", async () => {
    await setup([dir("attached", [dir("up-1", [file("x.txt"), file("y.txt")], { realName: "real dir" })]), dir("agent", [])]);
    await mountPanel();
    await click(rowOf("attached"));
    assert.ok(menuBtn("real dir"), "the folder row has a menu");
    await click(rowOf("real dir"));
    assert.deepEqual(listed(), ["", "attached", "attached/up-1"], "listed by the shown path");
    await click(menuBtn("x.txt"));
    await click(root.querySelector(".fp-menu [role=menuitem]") ?? [...root.querySelectorAll(".fp-menu *")].find((n) => /Hide from the model/.test(n.textContent)));
    const sent = host.commands.filter((c) => c.type === "policy.files");
    assert.deepEqual(sent.map((c) => [c.op, c.effect, c.source, c.scope]), [["add", "hide", "/files/attached/real dir/x.txt", "session"]]);
});

test("with the host listing as for a hub client (no detail), no row has a menu, and the page carries no detail", async () => {
    await setup(TREE);
    host.filesDetail = false;
    await mountPanel();
    await click(rowOf("attached"));
    await click(rowOf("sub"));
    const page = await host.send({ type: "files.list", session: { runtime: "r", hash: "aaaa0001" }, path: "attached" });
    assert.equal("detail" in page.data, false);
    assert.equal(root.querySelectorAll(".fp-more-btn").length, 0);
    assert.ok(rowOf("deep.txt"), "positive control: the rows are there");
    host.filesDetail = true;
    host.filesChanged(KEY);
    await flush();
    assert.ok(root.querySelectorAll(".fp-more-btn").length > 0, "the same tree with detail offers menus");
});

// --- a one-file handle folder is drawn as its file (`only`) ---

/** `attached/` as the reader lays it out: a folder per handle, each holding one file, and one folder holding two. */
const HANDLES = () => [
    dir("attached", [
        dir("3fa91c2", [file("report.pdf", { size: 4000 })]),
        dir("9b20e11", [file("upload-1.txt", { realName: "quarterly report.txt", size: 880 })]),
        dir("c41d7a0", [file("one.txt"), file("two.txt")]),
    ].map((n) => ({ ...n, readonly: true }))),
    dir("agent", []),
];

test("a one-file handle folder is one row: the file's label, the handle dim after it, the file's size; never listed as a folder", async () => {
    await setup(HANDLES());
    await mountPanel();
    await click(rowOf("attached"));
    const report = rowOf("report.pdf");
    assert.ok(report, "the file's row");
    assert.equal(report.querySelector(".fp-handle")?.textContent, "3fa91c2");
    assert.equal(report.querySelector(".fp-size").textContent, "3.91 KiB");
    assert.equal(report.tagName, "DIV", "a file's row, not a folder's button");
    assert.equal(rowOf("3fa91c2"), undefined, "no folder row for it");
    assert.ok(rowOf("quarterly report.txt")?.querySelector(".fp-sees"), "the file's stored name and the model's name, as any file row");
    assert.ok(rowOf("c41d7a0")?.matches("button.fp-dir"), "a folder of two stays a folder");
    assert.deepEqual(listed(), ["", "attached"], "no handle folder was listed");
});

test("a one-file handle folder's menu acts on the file's stored path", async () => {
    await setup(HANDLES());
    await mountPanel();
    await click(rowOf("attached"));
    await click(menuBtn("quarterly report.txt"));
    await click([...root.querySelectorAll(".fp-menu *")].find((n) => /Hide from the model/.test(n.textContent)));
    const sent = host.commands.filter((c) => c.type === "policy.files");
    assert.deepEqual(sent.map((c) => [c.op, c.effect, c.source, c.scope]), [["add", "hide", "/files/attached/9b20e11/quarterly report.txt", "session"]]);
});

test("UPGRADE: a runtime from before `only` lists handle folders as folders, and the panel opens them as before", async () => {
    await setup(HANDLES());
    host.filesOnly = false;
    await mountPanel();
    await click(rowOf("attached"));
    assert.equal(rowOf("report.pdf"), undefined);
    assert.equal(root.querySelector(".fp-handle"), null);
    await click(rowOf("3fa91c2"));
    assert.ok(rowOf("report.pdf"), "the file, inside its opened folder");
    assert.deepEqual(listed(), ["", "attached", "attached/3fa91c2"]);
});

test("UPGRADE: a handle folder an older build hid by a rule on exactly its path stays a folder, and its menu removes that rule", async () => {
    // `approve` is the scope `policy.files` needs: the rule is made, then removed, for real
    await setup(HANDLES(), undefined, { ...runtime, grants: [...runtime.grants, { scope: "approve" }] });
    const session = { runtime: "r", hash: "aaaa0001" };
    const added = await host.send({ type: "policy.files", session, op: "add", effect: "hide", source: "/files/attached/3fa91c2", scope: "session" });
    assert.equal(added.ok, true, "the older build's rule is stored");
    await mountPanel();
    await click(rowOf("attached"));
    assert.ok(rowOf("3fa91c2")?.matches("button.fp-dir"), "drawn as the folder its rule is on");
    assert.ok(rowOf("3fa91c2").querySelector(".fp-hidden"), "marked hidden");
    assert.equal(rowOf("report.pdf"), undefined, "not drawn as its file while the folder's rule stands");
    assert.ok(rowOf("quarterly report.txt"), "positive control: an unruled handle folder is still one row");
    await click(menuBtn("3fa91c2"));
    await click([...root.querySelectorAll(".fp-menu *")].find((n) => /Show to the model/.test(n.textContent)));
    const show = async () => { await frame(); await flush(); return [...document.querySelectorAll(".chat-dialog button")].find((b) => b.textContent === "Show"); };
    await click(await show());
    await click(await show());
    const sent = host.commands.filter((c) => c.type === "policy.files" && c.op === "remove");
    assert.deepEqual(sent.map((c) => [c.id, c.confirm === true]), [[added.data.id, false], [added.data.id, true]], "the folder's own rule, removed after the confirm");
    await flush();
    assert.ok(rowOf("report.pdf"), "with the rule gone the folder is drawn as its file");
    assert.equal(rowOf("report.pdf").querySelector(".fp-hidden"), null, "and shown");
});

test("an `only` that is not a file is drawn as the folder it is on", async () => {
    const page = { entries: [{ name: "h1", kind: "dir", size: 0, mtimeMs: 1, hidden: false, readonly: true, only: { name: "inner", kind: "dir", size: 0, mtimeMs: 1, hidden: false, readonly: true } }] };
    await setup(HANDLES());
    const { FilesPanelView } = await import("../src/chat/files-panel.tsx");
    render(h(FilesPanelView, { dirs: { "": page } }), root);
    await flush();
    assert.ok(rowOf("h1")?.matches("button.fp-dir"));
    assert.equal(rowOf("inner"), undefined);
});
