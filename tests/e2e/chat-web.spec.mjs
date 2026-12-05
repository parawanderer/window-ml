// THE CHAT PAGE AS A PLAIN WEB PAGE: dist-web/ served over http, in a browser with NO extension loaded, against the
// fake host's demo world (src/chat/demo-world.ts). Run at a phone's width and a desktop's, because the layout is the
// thing that differs and the transcript is the thing that must not (docs/spec/CHAT_PAGE.md §Testing both places).
//
// The page is driven through its own UI, and the fake host is read back through `window.__chatFake`: what command
// did the approve button send, and did the transcript change because the runtime said so.
import { test, expect, chromium } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { serveStatic } from "./static-server.mjs";
import { pointerOnlyInfo, newPointerOnly } from "./touch-probe.mjs";

const ROOT = path.resolve(process.env.E2E_DIST_WEB || "dist-web");

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };
const WAITING = "laptop:3f9a0c21", CHAT = "laptop:7b21d4e8", WATCHED = "lab-box:1d2e3f40", CAPPED = "laptop:c0ffee12", POINTERS = "laptop:5e6f7a80";
// A capped run whose tab is still OPEN, against CAPPED, whose page has gone: the two offer different things.
const CAPPED_HERE = "laptop:beef1234";

let server, browser;
test.beforeAll(async () => {
    test.skip(!fs.existsSync(path.join(ROOT, "chat.js")), `no web build at ${ROOT} (npm run build)`);
    server = await serveStatic(ROOT);
    browser = await chromium.launch({ channel: "chromium" });
});
test.afterAll(async () => { await browser?.close(); server?.close(); });

/** A fresh page at a viewport, failing the test on any page error. `prefs` seeds this device's stored view
 *  preferences before the first paint (the web adapter keeps them in localStorage under `wml-chat:`), which is
 *  how a test says which READING RULES it is about rather than inheriting whatever the defaults happen to be. */
async function open(viewport, hash = "", prefs = null) {
    const page = await browser.newPage({ viewport });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    if (prefs) await page.addInitScript((p) => {
        for (const [k, v] of Object.entries(p)) { try { localStorage.setItem("wml-chat:" + k, JSON.stringify(v)); } catch { /* no storage */ } }
    }, prefs);
    await page.goto(server.url + hash);
    await page.locator(".chat").waitFor();
    return { page, errors };
}
/** The demo runtime as one from before step 4 (TABLESS_RUN.md) reports itself: every capability but `detachedResume`, so
 *  a run whose tab closed gets the closed-tab bar and the "Resume this run" dialog, as such a runtime and the phone do. */
async function beforeDetachedResume(page) {
    await page.evaluate(() => globalThis.__chatFake.setRuntime("laptop", { capabilities: { chat: true, agent: true, tabs: true, detached: true, screenshots: true, highlight: true, sideCalls: true, persistence: true, switchModel: true, attachFiles: true, attachPdf: true } }));
}
/** The reading view with the ORDINARY fold rule — the conservative one, which groups only a run of the same tool.
 *  Named because five tests are about that rule and none of them should break the day its default moves again:
 *  "group all tool calls" is ON by default now, and these are the tests of what it replaced. */
const ORDINARY_FOLD = { "view.groupAll": false };
/** Open the gear menu, where Calm view is a top-level row (the folding toggle is in Settings → This page). */
async function reading(page) {
    await page.locator(".chat-gear-btn").first().click();
}
const calmRow = (page) => page.getByRole("menuitemcheckbox", { name: /^Calm view/ });
// The row in the session's OWN runtime group. A session waiting on you is also listed in "Needs you" at the top, so
// this matches twice; `.last()` is the one where it lives, which is the one every assertion here means.
const row = (page, key) => page.locator(`.chat-row[data-session="${key}"]`).last();
// Without `files.list`: opening a session asks its runtime for the file count, and the assertions here are about what the
// person did. The files panel's own tests read every command.
const commands = (page) => page.evaluate(() => globalThis.__chatFake.commands.filter((c) => c.type !== "files.list"));
/** Choose Agent or Chat on the start page. One pill at every width now — the segmented control is gone. */
async function pickKind(page, name) {
    await page.getByRole("button", { name: /^Kind:/ }).click();
    await page.getByRole("listbox", { name: "Kind" }).getByRole("option", { name: new RegExp(`^${name}`) }).click();
}

test("it runs with no extension: no chrome global, and the bundle loaded nothing that needs one", async () => {
    const { page, errors } = await open(DESKTOP);
    expect(await page.evaluate(() => typeof globalThis.chrome?.runtime)).toBe("undefined");
    await expect(row(page, WAITING)).toBeVisible();
    expect(errors).toEqual([]);
    await page.close();
});

test("phone: nothing says its piece only on hover @mobile", async () => {
    // The sibling of the tap-target checks above: those ask whether a finger can REACH a control, this asks whether
    // anything the page only says on hover is still sayable with no pointer at all. A web-only affordance is a
    // defect here rather than a difference, because this page IS the phone app's transcript (mobile/AGENTS.md).
    const { page, errors } = await open(PHONE);
    const onList = await pointerOnlyInfo(page);
    expect(onList.scanned, "the list draws tips at all, so a clean result means something").toBeGreaterThan(0);
    expect(newPointerOnly(onList.unreachable), "a new hover-only explanation on the phone's list").toEqual([]);

    // And inside a session, where the approval card, the steps and the page chip are drawn.
    await row(page, WAITING).click();
    await expect(page.locator(".astep-approve")).toBeVisible();
    const inSession = await pointerOnlyInfo(page);
    expect(inSession.scanned, "the session draws tips at all").toBeGreaterThan(0);
    expect(newPointerOnly(inSession.unreachable), "a new hover-only explanation inside a session").toEqual([]);

    expect(errors).toEqual([]);
    await page.close();
});

test("phone: the list first, a session on its own, approve through the runtime, and back @mobile", async () => {
    const { page, errors } = await open(PHONE);
    // One pane: the list, grouped by runtime, with the open approval badged.
    await expect(page.locator(".chat-main")).toHaveCount(0);
    await expect(page.locator(".chat-rt", { hasText: "Lab box" }).locator(".chat-chip")).toHaveText("view only");
    await expect(row(page, WAITING).locator(".chat-appr-badge")).toHaveText("1 pending");

    await row(page, WAITING).click();
    await expect(page.locator(".chat-list")).toHaveCount(0);
    await expect(page).toHaveURL(/#\/s\/laptop%3A3f9a0c21$/);
    // `.yes` is TWO buttons on a gate that can be remembered — Approve and Keep — and a thumb needs both.
    const approve = page.locator(".astep-approve .appr-btn.yes:not(.remember)");
    await expect(approve).toBeVisible();
    expect((await page.locator(".astep-approve .appr-btn.remember").boundingBox()).height).toBeGreaterThanOrEqual(40);
    // Touch-sized, at a phone's width.
    const box = await approve.boundingBox();
    expect(box.height).toBeGreaterThanOrEqual(40);

    await approve.click();
    await expect.poll(() => commands(page)).toContainEqual({ type: "approval.answer", session: { runtime: "laptop", hash: "3f9a0c21" }, seq: 2, decision: "approve" });
    // The gate closes because the runtime sent the resolved step, not because the button assumed it would.
    await expect(page.locator(".astep-approve")).toHaveCount(0);
    await expect(page.locator(".chat-waiting")).toHaveCount(0);

    // The back button returns to the list, and the list has caught up with the index.
    await page.getByRole("button", { name: "Back to sessions" }).click();
    await expect(page.locator(".chat-main")).toHaveCount(0);
    await expect(row(page, WAITING).locator(".chat-appr-badge")).toHaveCount(0);
    // No horizontal scroll anywhere at this width.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
    await page.close();
});

test("phone: a runtime this device may only watch gets no composer, and says why @mobile", async () => {
    const { page } = await open(PHONE, `#s=${encodeURIComponent(WATCHED)}`);
    await expect(page.locator(".chat-readonly")).toContainText("watch sessions on Lab box");
    await expect(page.locator(".composer")).toHaveCount(0);
    await page.close();
});

test("desktop: both panes, a message becomes a turn from the runtime, and a refused command says so", async () => {
    const { page, errors } = await open(DESKTOP);
    await expect(page.locator(".chat-list")).toBeVisible();
    await expect(page.locator(".chat-start-box")).toBeVisible();
    await row(page, CHAT).click();
    await expect(page.locator(".chat-list")).toBeVisible();
    await expect(row(page, CHAT)).toHaveClass(/active/);
    await expect(page.locator(".chat-transcript .katex").first()).toBeVisible();

    await page.locator(".composer .cinput").fill("and at 128k?");
    await page.locator(".composer .cinput").press("Enter");
    await expect(page.locator(".chat-transcript")).toContainText("You said: and at 128k?");

    // The runtime refuses: the page says why, in words, rather than doing nothing.
    await page.evaluate(() => { globalThis.__chatFake.handlers["session.send"] = () => ({ ok: false, error: { code: "forbidden", message: "that grant was revoked" } }); });
    await page.locator(".composer .cinput").fill("again");
    await page.locator(".composer .cinput").press("Enter");
    await expect(page.locator(".chat-notice.error")).toContainText("Not allowed from this device: that grant was revoked");
    expect(errors).toEqual([]);
    await page.close();
});

test("phone: what was typed survives leaving the session, a reload, and a send that fails @mobile", async () => {
    const { page, errors } = await open(PHONE, `#/s/${encodeURIComponent(CHAT)}`);
    const box = page.locator(".composer .cinput");
    await box.fill("half a thought");
    // Back to the list and in again, then a reload: the draft is still there.
    await page.locator(".chat-sheet-back").click();
    await row(page, CHAT).click();
    await expect(box).toHaveValue("half a thought");
    // The address follows after the paint; reloading before it would land on the list.
    await expect(page).toHaveURL(/#\/s\//);
    await page.reload();
    await expect(box).toHaveValue("half a thought");

    // The network fails the send: the box empties at once, then the message comes back, with the notice.
    await page.evaluate(() => { globalThis.__chatFake.handlers["session.send"] = () => ({ ok: false, error: { code: "unavailable", message: "network down" } }); });
    await box.fill("a long message I do not want to type twice");
    await box.press("Enter");
    await expect(page.locator(".chat-notice.error")).toContainText("network down");
    await expect(box).toHaveValue("a long message I do not want to type twice");
    // And it is saved, not just shown: a reload keeps it.
    await page.reload();
    await expect(box).toHaveValue("a long message I do not want to type twice");

    // Once it goes through, it is gone from the box and from storage.
    await box.press("Enter");
    await expect(page.locator(".chat-transcript")).toContainText("You said: a long message I do not want to type twice");
    await expect(box).toHaveValue("");
    await page.reload();
    await expect(box).toHaveValue("");
    expect(errors).toEqual([]);
    await page.close();
});

test("desktop: a runtime that lost a session's history keeps what is shown and says so; a deleted one closes", async () => {
    const { page } = await open(DESKTOP, `#s=${encodeURIComponent(CHAT)}`);
    await expect(page.locator(".chat-transcript")).toContainText("Quantising the cache");
    await page.evaluate((k) => globalThis.__chatFake.restart(k, false), CHAT);
    await expect(page.locator(".chat-truncated")).toBeVisible();
    await expect(page.locator(".chat-transcript")).toContainText("Quantising the cache");

    await page.evaluate((k) => globalThis.__chatFake.deleteSession(k), CHAT);
    await expect(page.locator(".chat-start-box")).toBeVisible();
    await expect(row(page, CHAT)).toHaveCount(0);
    await expect(page.locator(".chat-notice")).toContainText("deleted");
    await page.close();
});

test("calm view is what the page opens in, and the toggle hands the panel's detail back", async () => {
    const { page } = await open(DESKTOP, `#s=${encodeURIComponent(WAITING)}`, ORDINARY_FOLD);
    await expect(page.locator(".chat")).toHaveClass(/calm/);
    // Calm rides the shared reading attribute, so the step counters the panel draws are quiet here…
    expect(await page.evaluate(() => document.documentElement.hasAttribute("data-focus"))).toBe(true);
    await expect(page.locator(".step-pill").first()).toBeHidden();
    // …but nothing has left the document: the toggle brings all of it back, and the approval never quiets.
    await expect(page.locator(".astep-approve")).toBeVisible();
    // The page's tools live in the gear's menu at the bottom-left, rather than in a band across the top.
    await reading(page);
    await calmRow(page).click();
    await expect(page.locator(".chat")).not.toHaveClass(/calm/);
    await expect(page.locator(".step-pill").first()).toBeVisible();
    // The choice is this device's, so it survives a reload.
    await page.reload();
    await expect(page.locator(".chat")).not.toHaveClass(/calm/);
    await page.close();
});

test("notifications: the row says what it will put on a lock screen before it asks, and what a web page cannot do", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CHAT)}`);
    const openSettings = async () => {
        await page.locator(".chat-gear-btn").first().click();
        await page.getByRole("menuitem", { name: "Settings" }).click();
    };
    await openSettings();
    // Not asked yet: the promise, both halves of it, and the one press that asks. A prompt nobody opened is answered
    // "no" and then cannot be asked again, so nothing here asks on its own (docs/spec/NOTIFICATIONS.md).
    const row = page.locator(".chat-set-row", { hasText: "Notifications" });
    await expect(row).toContainText("access to the account runs out");
    await expect(row).toContainText("Never what a session is doing");
    await expect(row.getByRole("button", { name: "Allow" })).toBeVisible();
    // Allowed: the row says so, and names the limit that is the web's and not the phone app's. A page cannot be woken
    // at a date, so with the app closed nothing fires and a missed reminder waits.
    await page.context().grantPermissions(["notifications"]);
    await page.reload();
    await page.locator(".chat").waitFor();
    await openSettings();
    const after = page.locator(".chat-set-row", { hasText: "Notifications" });
    await expect(after).toContainText("cannot wake itself");
    await expect(after.getByRole("button", { name: "Allow" })).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

test("the page's code size is a setting of its own, and the prose keeps its size", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CHAT)}`);
    const size = () => page.evaluate(() => getComputedStyle(document.querySelector(".chat")).getPropertyValue("--code-fs").trim());
    expect(await size()).toBe("12.5px");
    // Settings is on every build: this page's display settings need no runtime behind them.
    await page.locator(".chat-gear-btn").click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    await page.getByRole("radio", { name: "Large", exact: true }).first().click();
    expect(await size()).toBe("14px");
    // The docked panels' base size is its own setting, beside it.
    const panelFs = () => page.evaluate(() => getComputedStyle(document.querySelector(".chat")).getPropertyValue("--panel-fs").trim());
    expect(await panelFs()).toBe("12px");
    await page.getByRole("radiogroup", { name: "Panel text size" }).getByRole("radio", { name: "Small" }).click();
    expect(await panelFs()).toBe("11px");
    await expect(page.locator(".chat-set-sample")).toHaveCSS("font-size", "14px");
    // A device preference, so it survives a reload; Escape takes the sheet away.
    await page.reload();
    expect(await size()).toBe("14px");
    // Runtimes: each runtime's own facts, read-only, over the contract: what it offers and the models it lists.
    await page.locator(".chat-gear-btn").click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    await page.getByRole("tab", { name: "Runtimes" }).click();
    await page.getByRole("radiogroup", { name: "Runtime" }).getByRole("radio", { name: "Work laptop" }).click();
    await expect(page.locator(".rt-caps")).toContainText("Agent runs");
    // The default first, then A→Z, each tagged with where it runs; an ⓘ says the model access filter is on (and how
    // much it hid), never what the filter is.
    await expect(page.locator(".rt-models li")).toHaveText([/qwen3:32b\s*default\s*local/, /gemma3:27b\s*local/, /litellm\.google\/gemini-flash-latest\s*cloud/, /nomic-embed-text\s*local/]);
    await expect(page.locator(".chat-set-row", { hasText: "Archive folder" })).toContainText("Needs reconnecting in that browser's Settings, 2 months waiting");
    await page.locator(".rt-filtered").hover();
    await expect(page.locator(".cursor-tip")).toContainText("2 of this backend's models are hidden");
    await expect(page.getByRole("region", { name: "Storage" }).or(page.locator("section[aria-label=Storage]"))).toContainText(/keeps no saved sessions|Saved sessions/);
    await page.keyboard.press("Escape");
    expect(errors).toEqual([]);
    await page.close();
});

test("desktop: the session list hides to a rail and comes back, and is out of the tab order while hidden", async () => {
    const { page } = await open(DESKTOP, `#s=${encodeURIComponent(CHAT)}`);
    const list = page.locator(".chat-list");
    await expect(list).toBeVisible();
    await expect(page.locator(".chat-rail")).toHaveCount(0);
    await page.locator(".chat-list .head .chat-list-btn").click();
    await expect(list).toBeHidden();
    // What stays at the edge is a rail: the list, a new session, search, and the gear.
    const rail = page.locator(".chat-rail");
    await expect(rail.getByRole("button", { name: "Search sessions" })).toBeVisible();
    await expect(rail.getByRole("button", { name: "Page menu" })).toBeVisible();
    await rail.getByRole("button", { name: "Show the session list" }).click();
    await expect(list).toBeVisible();
    await expect(page.locator(".chat-rail")).toHaveCount(0);
    await page.close();
});

test("a reload keeps the open session", async () => {
    const { page } = await open(PHONE);
    await row(page, CHAT).click();
    await expect(page.locator(".chat-transcript")).toContainText("Quantising the cache");
    await page.reload();
    await expect(page.locator(".chat-transcript")).toContainText("Quantising the cache");
    // Wide display math scrolls in its own box; the page itself never scrolls sideways at a phone's width.
    await expect(page.locator(".katex-display").first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await page.locator(".katex-display").first().evaluate((el) => getComputedStyle(el).overflowX)).toBe("auto");
    await page.close();
});

test("phone: starting a chat from the list, and the start page asks only what it must @mobile", async () => {
    const { page, errors } = await open(PHONE);
    // The compose button opens the start page, on Agent: a run on a page is what this page is for.
    await page.locator(".chat-start").click();
    const box = page.locator(".chat-start-box textarea");
    await expect(box).toBeFocused();
    // On a phone the kind is a pill like the tab and the model, not two segments: the start row fits on one line.
    await expect(page.getByRole("radio", { name: "Agent" })).toHaveCount(0);
    const kind = page.getByRole("button", { name: "Kind: Agent" });
    await kind.click();
    const kinds = page.getByRole("listbox", { name: "Kind" });
    await expect(kinds.getByRole("option")).toHaveCount(2);
    await expect(kinds.getByRole("option", { name: /^Chat/ })).toHaveText(/^\s*Chat\s*$/);   // the label alone, no hint line under it
    await kinds.getByRole("option", { name: /^Chat/ }).click();
    await expect(page.getByRole("button", { name: "Kind: Chat" })).toBeVisible();

    // One runtime can hold a chat here — the lab box and the desk PC have `agent` and no `chat`, the old Mac is
    // offline — so there is nothing to choose between and the page does not ask; a chat has no "where" either.
    // Named by the DEVICE pill rather than by the `<select>` this used to be: asserting the absence of a control that
    // no longer exists anywhere would pass whatever the page did.
    await expect(page.getByRole("button", { name: /^Device/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Where it runs/ })).toHaveCount(0);

    await box.fill("what is a shared worker?");
    await box.press("Enter");

    // The page opens the session the runtime answered with, and the transcript is the runtime's, not the form's.
    await expect(page).toHaveURL(/#\/s\/laptop%3A/);
    await expect(page.locator(".chat-main")).toContainText("You said: what is a shared worker?");
    expect(errors).toEqual([]);
    await page.close();
});

test("desktop: with nothing open the page is a start box; an agent run picks a tab, or a new one", async () => {
    const { page, errors } = await open(DESKTOP);
    // No "Pick a session.": the empty page is somewhere to start the next one.
    await expect(page.locator(".chat-pick")).toHaveCount(0);
    const box = page.locator(".chat-start-box textarea");
    await expect(box).toBeVisible();

    // The tab picker is filled from the runtime's own `tabs.list`, so the titles are the runtime's, and it starts on
    // the tab showing in the first window.
    const pill = page.getByRole("button", { name: /^Where it runs/ });
    await expect(pill).toContainText("The front page");
    await pill.click();
    const list = page.getByRole("listbox", { name: "Where it runs" });
    // "New tab" first, then a rule, then the tabs window by window, in the browser's order.
    const options = list.getByRole("option");
    await expect(options.first()).toHaveText("New tab");
    await expect(list.locator(".tp-rule")).toHaveCount(1);
    await expect(options).toHaveText([/New tab/, /No tab/, /The front page.*news\.example/, /Tables — API reference/, /Pointers — the pipe dialect/, /Your cart/, /Inbox \(3\)/, /Flights AMS → LIS/]);
    await expect(list.locator(".tp-window")).toHaveCount(3);
    // A group the runtime can name has a coloured heading; one it cannot (no tabGroups grant) is a plain rule. Both
    // indent their tabs. A runtime-made icon is drawn; a tab without one gets its site's letter.
    await expect(list.locator(".tp-group")).toHaveText([/Research\s*2/]);
    await expect(list.locator(".tp-group-rule")).toHaveCount(1);
    await expect(list.locator(".tp-row.indent")).toHaveCount(3);
    await expect(list.getByRole("option", { name: /The front page/ }).locator("img.tp-fav")).toHaveCount(1);
    await expect(list.getByRole("option", { name: /Inbox/ }).locator(".tp-letter")).toHaveText("M");
    // The host is what fits; hovering it shows the whole address, over the list.
    await list.getByRole("option", { name: /Flights AMS/ }).locator(".tp-host").hover();
    const tip = page.locator(".cursor-tip");
    await expect(tip).toHaveText("https://flights.example/search?from=AMS&to=LIS");
    expect(await tip.evaluate((el) => Number(getComputedStyle(el).zIndex))).toBeGreaterThan(await list.evaluate((el) => Number(getComputedStyle(el).zIndex)));
    // The keyboard walks it: Escape closes without leaving the start page.
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Escape");
    await expect(list).toHaveCount(0);
    await expect(page.locator(".chat-start-box")).toBeVisible();
    // Choosing a new tab adds a URL box, because a tab that does not exist has no title to choose.
    await pill.click();
    await list.getByRole("option", { name: "New tab" }).click();
    await expect(pill).toContainText("New tab");
    await expect(page.locator(".chat-pick-url")).toBeVisible();

    // The model is the chosen runtime's list: its default first and by name, an embedding model left out (it
    // cannot run an agent), and picking another one sends it; the default sends no model at all.
    // It is the tab picker's popover: a filter, the rows A→Z, and where each model runs as a quiet mark (`WhereMark`).
    const modelPill = page.getByRole("button", { name: /^Model:/ });
    await expect(modelPill).toHaveText("qwen3:32b");
    await expect(modelPill).toHaveAccessibleName("Model: Default · qwen3:32b");
    await modelPill.click();
    const models = page.getByRole("listbox", { name: "Model" });
    await expect(models.getByRole("option")).toHaveText(["qwen3:32bdefault", "gemma3:27b", "litellm.google/gemini-flash-latest"]);
    await expect(models.getByRole("option", { name: /gemini-flash-latest/ }).getByLabel("cloud model")).toHaveCount(1);
    await expect(models.getByRole("option", { name: /gemma3:27b/ }).getByLabel("cloud model")).toHaveCount(0);
    await models.getByRole("searchbox", { name: "Filter models" }).fill("gem");
    await expect(models.getByRole("option")).toHaveText(["gemma3:27b", "litellm.google/gemini-flash-latest"]);
    await page.keyboard.press("Enter");
    await expect(models).toHaveCount(0);
    await expect(modelPill).toContainText("gemma3:27b");

    await box.fill("summarise the front page");
    await box.press("Enter");
    await expect(page).toHaveURL(/#\/s\/laptop%3A/);
    await expect.poll(async () => (await commands(page)).at(-1)).toMatchObject({ type: "agent.start", task: "summarise the front page", target: { kind: "blank" }, model: "gemma3:27b" });

    // The compose button brings it back from an open session.
    await page.locator(".chat-list .chat-start").click();
    await expect(page.locator(".chat-start-box textarea")).toBeFocused();
    expect(errors).toEqual([]);
    await page.close();
});

// The device is what decides which models there are, so it is picked FIRST and the model list follows it. It was a
// bare `<select>` in a row of pills until the phone's own start screen had had a proper device pill for months, which
// is the drift AGENTS.md's one-design-language rule exists to catch.
// --- the start page: which device a new session starts on ---

test("the start page opens on THIS browser's own runtime when it is one, though another is listed first", async () => {
    // The demo lists the laptop first; this page is in the desk PC, which is itself a runtime.
    const page = await browser.newPage({ viewport: DESKTOP });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(() => { globalThis.__chatFakeLocal = "desk-pc"; });
    await page.goto(server.url);
    await expect(page.locator(".chat-start-box")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Device:/ })).toHaveAccessibleName("Device: Desk PC");
    // The laptop is still there to pick.
    await page.getByRole("button", { name: /^Device:/ }).click();
    await expect(page.getByRole("option", { name: /Work laptop/ }).or(page.getByRole("menuitemradio", { name: /Work laptop/ })).first()).toBeVisible();
    expect(errors).toEqual([]);
    await page.close();
});

test("the start page picks a device before a model, and starts the run on the one picked", async () => {
    const { page, errors } = await open(DESKTOP);
    // Nothing open IS the start page on a desktop; no compose button to press first.
    await expect(page.locator(".chat-start-box")).toBeVisible();

    // Two machines can run an agent here (the laptop and the desk PC), so there is something to ask.
    const devicePill = page.getByRole("button", { name: /^Device:/ });
    await expect(devicePill).toHaveAccessibleName("Device: Work laptop");
    // It sits BEFORE the model pill in the row, not after it.
    const order = await page.locator(".chat-start-row .tp-pill").evaluateAll((els) => els.map((e) => e.className));
    expect(order.findIndex((c) => c.includes("tp-pill-device"))).toBeLessThan(order.findIndex((c) => c.includes("tp-pill-model")));

    await devicePill.click();
    const devices = page.getByRole("listbox", { name: "Device" });
    await expect(devices.getByRole("option")).toHaveText(["Work laptopA browser: a run works on its tabs.", "Desk PCA desktop machine."]);
    await devices.getByRole("option", { name: /^Desk PC/ }).click();
    await expect(devicePill).toHaveAccessibleName("Device: Desk PC");

    // The model list is the CHOSEN device's, not the one the page opened on.
    await expect(page.getByRole("button", { name: /^Model:/ })).toBeVisible();

    await page.locator(".chat-start-box textarea").fill("check the build");
    await page.locator(".chat-start-box textarea").press("Enter");
    await expect.poll(async () => (await commands(page)).at(-1)).toMatchObject({ type: "agent.start", runtime: "desk-pc", task: "check the build" });
    expect(errors).toEqual([]);
    await page.close();
});

test("No tab is offered where the runtime starts runs with no page, says what such a run cannot do, and starts one", async () => {
    const { page, errors } = await open(DESKTOP);
    await expect(page.locator(".chat-start-box")).toBeVisible();
    const where = page.getByRole("button", { name: /^Where it runs:/ });
    await where.click();
    await page.getByRole("option", { name: /^No tab/ }).click();
    await expect(where).toHaveAccessibleName("Where it runs: no tab");
    // Said in the form, not only in a tip: what it cannot do, and that ml.sh asks on every call.
    const note = page.locator('[data-field="no-tab"]');
    await expect(note).toContainText("cannot read or act on a page");
    await expect(note).toContainText("asks you on every call");
    await page.locator(".chat-start-box textarea").fill("sum the logs");
    await page.locator(".chat-start-box textarea").press("Enter");
    await expect.poll(async () => (await commands(page)).at(-1)).toMatchObject({ type: "agent.start", runtime: "laptop", task: "sum the logs", target: { kind: "detached" } });
    expect(errors).toEqual([]);
    await page.close();
});

test("No tab is not offered by a runtime without capabilities.detached", async () => {
    const { page, errors } = await open(DESKTOP);
    await page.getByRole("button", { name: /^Device:/ }).click();
    await page.getByRole("listbox", { name: "Device" }).getByRole("option", { name: /^Desk PC/ }).click();
    const where = page.getByRole("button", { name: /^Where it runs:/ });
    await where.click();
    await expect(page.getByRole("option", { name: /^New tab/ })).toBeVisible();
    await expect(page.getByRole("option", { name: /^No tab/ })).toHaveCount(0);
    await expect(page.locator('[data-field="no-tab"]')).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

// A choice of one is not a choice: asking which device to run on when only one can is a control that reads as
// configurable and is not. The boundary is the whole rule, so it is tested by CROSSING it rather than by opening two
// different worlds — the pill is on screen, a device goes away, and it goes with it.
test("the device pill is drawn only where there is more than one device to choose", async () => {
    const { page, errors } = await open(DESKTOP);
    const devicePill = page.getByRole("button", { name: /^Device:/ });
    await expect(devicePill).toHaveCount(1);

    // The desk PC drops off, so the laptop is the only machine that can start an agent.
    await page.evaluate(() => globalThis.__chatFake.setRuntime("desk-pc", { online: false }));
    await expect(devicePill).toHaveCount(0);
    // The rest of the row is untouched: losing the choice does not lose the start box.
    await expect(page.locator(".chat-start-box textarea")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Model:/ })).toBeVisible();

    // And it comes back with the machine, rather than needing the page reopened.
    await page.evaluate(() => globalThis.__chatFake.setRuntime("desk-pc", { online: true }));
    await expect(devicePill).toHaveCount(1);
    expect(errors).toEqual([]);
    await page.close();
});

// Two rows of prose differing in one word are told apart by READING; a robot beside a speech bubble is told apart at
// a glance. The pair is drawn wherever the kinds appear, and the phone app draws the same two — one design language.
test("the kind is marked by a glyph, and the pills that come and go arrive the same way", async () => {
    const { page, errors } = await open(DESKTOP);
    // ONE control at every width now: the segmented pair spent the room of two pills permanently showing the option
    // you did not pick, which the tab, the device and the model then paid for in truncated names.
    await expect(page.getByRole("radio", { name: "Agent" })).toHaveCount(0);
    const kind = page.getByRole("button", { name: /^Kind:/ });
    await expect(kind.locator("svg")).toHaveCount(2, "the glyph and the caret");

    // The device pill ARRIVES rather than appearing: it is drawn only where there is a choice, so switching kind
    // mounts and unmounts it, and popping in beside a tab pill that fades read as the row jolting.
    await pickKind(page, "Chat");
    await expect(page.getByRole("button", { name: /^Device:/ })).toHaveCount(0);
    await pickKind(page, "Agent");
    await expect(page.getByRole("button", { name: /^Device:/ })).toBeVisible();
    // EVERY pill that comes and goes with the kind arrives the same way. The model pill is the catch: its list is per
    // RUNTIME, not per kind, so it never unmounts on this switch and a one-shot animation only plays on mount — it
    // popped while its neighbours glided until it was keyed to arrive with them.
    for (const name of [/^Device:/, /^Where it runs/, /^Model:/]) {
        expect(await page.getByRole("button", { name }).evaluate((e) => getComputedStyle(e).animationName), `${name} should arrive`).toBe("chat-pill-in");
    }
    // …and the KIND pill does not: it is the control you just pressed, and a button that flies away from under the
    // pointer that chose it reads as a mis-click.
    expect(await kind.evaluate((e) => getComputedStyle(e).animationName)).toBe("none");

    // The pair is in the list too, one glyph each.
    await kind.click();
    for (const name of [/^Agent/, /^Chat/]) {
        // The GLYPH's own slot: the chosen row also carries a check, so counting every svg in the row counts that too.
        await expect(page.getByRole("listbox", { name: "Kind" }).getByRole("option", { name }).locator(".tp-kind-icon svg")).toHaveCount(1);
    }
    expect(errors).toEqual([]);
    await page.close();
});

// A new-tab run opens a real page, and a browser with limited site access will not let the extension run there. The
// runtime answers that (`blankStart`), so the choice is blocked BEFORE send rather than refused after it — and what
// is offered depends on who could actually fix it, which is the reason this is a state machine and not a warning.
test("a new tab that cannot be opened blocks the start and offers the routes that exist @mobile", async () => {
    const { page, errors } = await open(PHONE);
    await page.locator(".chat-start").first().click();
    await page.getByRole("button", { name: /^Where it runs/ }).click();
    await page.getByRole("listbox", { name: "Where it runs" }).getByRole("option", { name: "New tab" }).click();

    // REMOTE and holding other sites: those sites are the offer, because nothing here can grant anything there.
    await page.evaluate(() => globalThis.__chatFake.setRuntime("laptop", {
        capabilities: { chat: true, agent: true, tabs: true, screenshots: true, highlight: true, sideCalls: true, persistence: true, switchModel: true,
            blankStart: { url: "https://pages.example/agent-start.html", granted: false, origins: ["https://a.example/*"], browser: "Brave", extensionId: "zz9" } },
    }));
    const chip = page.getByRole("button", { name: /New tab needs permission/ });
    await expect(chip).toBeVisible();
    // The start is stopped here, not after send: the dead end is what this replaces.
    await page.locator(".chat-start-box textarea").fill("go and look");
    await expect(page.locator(".chat-start-send")).toBeDisabled();

    await chip.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("https://pages.example/agent-start.html");
    // The web client is not the runtime, so there is no prompt it could raise.
    await expect(dialog.getByRole("button", { name: "Grant access" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "https://a.example/" }).click();
    await expect(dialog).toHaveCount(0);
    // Picking one sets the page the run will actually use.
    await page.locator(".chat-start-box textarea").press("Enter");
    await expect.poll(async () => (await commands(page)).at(-1)).toMatchObject({ type: "agent.start", target: { kind: "blank", url: "https://a.example/" } });
    expect(errors).toEqual([]);
    await page.close();
});

test("a runtime that holds no other site is explained in ITS browser, not the reader's @mobile", async () => {
    const { page, errors } = await open(PHONE);
    await page.locator(".chat-start").first().click();
    await page.evaluate(() => globalThis.__chatFake.setRuntime("laptop", {
        capabilities: { chat: true, agent: true, tabs: true, screenshots: true, highlight: true, sideCalls: true, persistence: true, switchModel: true,
            blankStart: { url: "https://pages.example/agent-start.html", granted: false, browser: "Brave", extensionId: "zz9" } },
    }));
    await page.getByRole("button", { name: /^Where it runs/ }).click();
    await page.getByRole("listbox", { name: "Where it runs" }).getByRole("option", { name: "New tab" }).click();
    await page.getByRole("button", { name: /New tab needs permission/ }).click();

    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Work laptop");
    await expect(dialog).toContainText("brave://extensions/?id=zz9");
    // A run's own tabs need no page opened, so that route is always offered.
    await expect(dialog.getByRole("button", { name: /Use one of its tabs/ })).toBeVisible();
    expect(errors).toEqual([]);
    await page.close();
});

// A runtime's heading is where the thought "on THIS machine" happens, so starting from there should not then ask
// which machine. The `+` is drawn by capability, which also makes its absence the honest signal: the machines showing
// one are the machines that can take work.
test("a runtime's + starts a session on that runtime, and only the ones that can take work have one", async () => {
    const { page, errors } = await open(DESKTOP);
    const head = (id) => page.locator(`.chat-rt-head:has(.chat-rt[data-runtime="${id}"])`);

    // The laptop and the desk PC can start; the lab box is view-only and the old Mac is offline.
    await expect(head("laptop").locator(".chat-rt-add")).toHaveCount(1);
    await expect(head("desk-pc").locator(".chat-rt-add")).toHaveCount(1);
    await expect(head("lab-box").locator(".chat-rt-add")).toHaveCount(0);
    await expect(head("old-mac").locator(".chat-rt-add")).toHaveCount(0);

    // Pressing it arrives with that machine already chosen — the whole point of starting from the heading.
    await head("desk-pc").locator(".chat-rt-add").click();
    await expect(page.getByRole("button", { name: /^Device:/ })).toHaveAccessibleName("Device: Desk PC");
    // And on a kind THAT machine can start: the desk PC runs agents and not chats, so it must not open on Chat.
    await expect(page.getByRole("button", { name: /^Kind:/ })).toHaveAccessibleName("Kind: Agent");

    await page.locator(".chat-start-box textarea").fill("check the build");
    await page.locator(".chat-start-box textarea").press("Enter");
    await expect.poll(async () => (await commands(page)).at(-1)).toMatchObject({ type: "agent.start", runtime: "desk-pc" });
    expect(errors).toEqual([]);
    await page.close();
});

// A tab id means nothing on another machine, so changing device drops the target rather than carrying it. It used to
// keep it, and the pill then said "That tab closed · pick another" about a tab that is open and fine on the machine
// you just left — and on a device with no tabs, no list was ever coming that could clear it.
test("changing device goes back to a new tab, rather than keeping a tab the new one never had @mobile", async () => {
    const { page, errors } = await open(PHONE);
    await page.locator(".chat-start").first().click();
    // It starts on the laptop's own foreground tab.
    const tabPill = page.getByRole("button", { name: /^Where it runs/ });
    await expect(tabPill).toContainText("The front page");

    await page.getByRole("button", { name: /^Device:/ }).click();
    await page.getByRole("listbox", { name: "Device" }).getByRole("option", { name: /^Desk PC/ }).click();

    // A new tab, not the laptop's tab and not a complaint about it.
    await expect(tabPill).toContainText("New tab");
    await expect(page.getByText("That tab closed")).toHaveCount(0);
    // "New tab" is the target that actually gets sent, not merely what the pill says.
    await page.locator(".chat-start-box textarea").fill("check the build");
    await page.locator(".chat-start-box textarea").press("Enter");
    await expect.poll(async () => (await commands(page)).at(-1)).toMatchObject({ type: "agent.start", runtime: "desk-pc", target: { kind: "blank" } });
    expect(errors).toEqual([]);
    await page.close();
});

// The start page's top bar IS a session's top bar: same markup, same rule under it, the model as the heading. It had
// been a lone solid pill on an otherwise empty page, which read as a control someone had left behind rather than as
// the bar's title (AGENTS.md: the phone app and the calm view are one design language).
test("the phone start page's bar is the same bar a session has, with the model as its heading @mobile", async () => {
    const { page, errors } = await open(PHONE);
    await page.locator(".chat-start").first().click();
    const bar = page.locator(".chat-start-top");
    await expect(bar).toHaveClass(/(^|\s)head(\s|$)/);
    await expect(bar).toHaveClass(/chat-head/);
    // The model is the heading, drawn the way a session's header draws it: no pill surface under it.
    const model = bar.getByRole("button", { name: /^Model:/ });
    await expect(model).toHaveClass(/chat-head-model/);
    expect(await model.evaluate((el) => getComputedStyle(el).backgroundImage === "none" && getComputedStyle(el).backgroundColor)).toMatch(/rgba\(0, 0, 0, 0\)|transparent/);

    // And it is the same bar a real session draws: same classes, same back button beside it.
    await expect(bar.locator(".chat-sheet-back")).toHaveCount(1);
    await page.goto(server.url + `#/s/${encodeURIComponent(CHAT)}`);
    const real = page.locator(".chat-head").first();
    await expect(real.locator(".chat-sheet-back")).toHaveCount(1);
    await expect(real.getByRole("button", { name: /^Model:/ })).toHaveClass(/chat-head-model/);
    expect(errors).toEqual([]);
    await page.close();
});

test("a transcript that arrives from a short ring pages back to its start as you reach the top, and says when it cannot", async () => {
    const RUN = "laptop:5e6f7a80";
    // The whole history, for comparison.
    const full = await open(DESKTOP, `#s=${encodeURIComponent(RUN)}`);
    await expect(full.page.locator(".answer-rendered").first()).toBeVisible();
    // The demo's clock starts at page load, so two pages a second apart differ in their times and nothing else.
    const text = (p) => p.locator(".chat-transcript").innerText().then((t) => t.replace(/\d{1,2}:\d{2}:\d{2}( [AP]M)?/g, "T"));
    const whole = await text(full.page);
    await full.page.close();

    // The same session through a ring that holds only its last few events, as a hub's does.
    const { page, errors } = await open(DESKTOP);
    await page.evaluate(() => { globalThis.__chatFake.ringLimit = 3; });
    await row(page, RUN).click();
    // The edge at the top is on screen in a short transcript, so the earlier pages come in on their own, until the
    // transcript is the whole one and there is no edge left.
    await expect.poll(async () => (await commands(page)).filter((c) => c.type === "session.backfill").length).toBeGreaterThan(0);
    await expect(page.locator(".chat-earlier")).toHaveCount(0);
    await expect.poll(() => text(page)).toBe(whole);
    expect(errors).toEqual([]);
    await page.close();

    // A page the runtime cannot serve says why where the page would have been, and offers it again.
    const failing = await open(DESKTOP);
    await failing.page.evaluate(() => {
        globalThis.__chatFake.ringLimit = 3;
        globalThis.__chatFake.handlers["session.backfill"] = () => ({ ok: false, error: { code: "unavailable", message: "the box is asleep" } });
    });
    await row(failing.page, RUN).click();
    await expect(failing.page.locator(".chat-earlier.err")).toContainText("the box is asleep");
    await expect(failing.page.locator(".chat-notice")).toHaveCount(0);
    await failing.page.evaluate(() => { delete globalThis.__chatFake.handlers["session.backfill"]; });
    await failing.page.getByRole("button", { name: "Try again" }).click();
    await expect(failing.page.locator(".chat-earlier")).toHaveCount(0);
    await failing.page.close();
});

test("the tab list ends inside the window however short it is, and scrolls instead", async () => {
    for (const height of [360, 460, 700]) {
        const { page, errors } = await open({ width: 1000, height });
        await page.getByRole("button", { name: /^Where it runs/ }).click();
        const list = page.getByRole("listbox", { name: "Where it runs" });
        await expect(list).toBeVisible();
        const box = await list.boundingBox();
        expect(box.y, `top inside at ${height}px`).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height, `bottom inside at ${height}px`).toBeLessThanOrEqual(height);
        // Whatever did not fit is still reachable: the last tab scrolls into view.
        await list.getByRole("option", { name: /Flights AMS/ }).scrollIntoViewIfNeeded();
        await expect(list.getByRole("option", { name: /Flights AMS/ })).toBeInViewport();
        expect(errors).toEqual([]);
        await page.close();
    }
});

test("an answer that cites its own steps renders the tool's output, not a retyping of it", async () => {
    const { page, errors } = await open(DESKTOP, "#s=laptop%3A5e6f7a80");
    const answer = page.locator(".answer-rendered").first();
    // Every form the renderer has, in one answer: a value quoted mid-sentence, a table and an image embedded as
    // blocks with the model's caption under them, and a link that jumps to the step instead of showing it.
    await expect(answer.locator(".tok-inline > .tok-val")).toHaveText("3");
    await expect(answer.locator(".tok-block .r-df-table")).toBeVisible();
    await expect(answer.locator(".tok-block img")).toBeVisible();
    await expect(answer.locator(".tok-link")).toHaveText("the survey step");
    // What a person reads on the caption: its tip (`.tt-pop`, drawn by the shared layer) is in the DOM but never shown here.
    await expect(answer.locator(".tok-anno").first()).toHaveText("Every fare, cheapest first", { useInnerText: true });
    // The mark that says this came from a tool and not from the model is a COLOUR, and the inline form carries it
    // too — an inline `code` background over the tint is what made a citation read as something typed in backticks.
    const tint = await answer.locator(".tok-inline").evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(tint).not.toBe("rgba(0, 0, 0, 0)");
    expect(await answer.locator(".tok-inline > .tok-val").evaluate((el) => getComputedStyle(el).backgroundColor)).toBe("rgba(0, 0, 0, 0)");
    expect(errors).toEqual([]);
    await page.close();
});

test("a citation takes you to the step on the FIRST click, not the second", async () => {
    const { page, errors } = await open(DESKTOP, "#s=laptop%3A5e6f7a80");
    const scroller = page.locator(".chat-transcript");
    await expect(page.locator(".tok-link")).toBeVisible();
    // The transcript follows its newest event, so it opens at the bottom, which is the case this regressed in:
    // clicking a citation opened the step, the step's growth fired the resize handler, and the pin to the bottom
    // overwrote the scroll that was already under way. The second click found the step open, nothing grew, and it
    // worked — which is what made it look like a flaky animation rather than a fight between two behaviours.
    const bottom = await scroller.evaluate((el) => el.scrollTop);
    expect(bottom).toBeGreaterThan(50);
    await page.locator(".tok-link").click();
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeLessThan(bottom - 40);
    await expect(page.locator('[data-astep-seq="1"]')).toHaveClass(/open/);
    expect(errors).toEqual([]);
    await page.close();
});

test("desktop: the list folds a runtime away, and marks what moved while you were elsewhere", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CHAT)}`);
    // Visible rows: a folded group stays mounted so it can slide, hidden once it has.
    const rows = page.locator(".chat-list .chat-row:visible");
    await expect(rows).toHaveCount(8);

    // Calm: the heading's chevron sits after the name and shows only while the pointer is on the heading.
    const head = page.locator(".chat-rt[data-runtime='laptop']");
    const tri = head.locator(".tri");
    const opacity = () => tri.evaluate((e) => getComputedStyle(e).opacity);
    const after = await head.evaluate((h) => h.querySelector(".tri").getBoundingClientRect().left > h.querySelector(".chat-rt-name").getBoundingClientRect().right);
    expect(after, "the chevron follows the name").toBe(true);
    await page.mouse.move(0, 0);
    await expect.poll(opacity).toBe("0");
    await head.hover();
    await expect.poll(opacity).toBe("1");

    await head.click();
    // Three, not two: folding a machine tidies its group away, and the "Needs you" row survives it. Folding is about
    // what you want to look at; a gate is about what has stopped until you come back to it, and one you have hidden
    // is one you forget. The phone computes its own needs-you list from every session, with no fold filter either.
    await expect(rows).toHaveCount(3);
    await expect(tri).not.toHaveClass(/open/);
    await page.mouse.move(0, 0);
    await expect.poll(opacity).toBe("0");
    await expect(page.locator(".chat-rt[data-runtime='laptop']")).toHaveAttribute("aria-expanded", "false");
    // …and it is this device's choice, so it survives a reload.
    await page.reload();
    await expect(rows).toHaveCount(3);
    await page.locator(".chat-rt[data-runtime='laptop']").click();
    await expect(rows).toHaveCount(8);

    // A session that moves after this device's baseline is unread (a bold title); opening it is catching up with it.
    const unread = page.locator(`.chat-row-wrap.unread:has(.chat-row[data-session="${WAITING}"])`);
    await expect(unread).toHaveCount(0);
    await page.evaluate((k) => globalThis.__chatFake.emit(k, {
        kind: "agent-step", id: `${k}-9`, ts: Date.now(), save: true, session: { hash: k.split(":")[1], turn: 9 },
        step: 3, seq: 9, tool: "exec", arguments: { js: "1" }, result: "1",
    }), WAITING);
    await expect(unread.last()).toBeVisible();
    await row(page, WAITING).click();
    await expect(unread).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

test("desktop: a run says which tab it is driving, and peeks at it", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(WAITING)}`);
    // The header names the page, not only the machine and the model.
    await expect(page.locator(".chat-lede-sub .chat-page")).toHaveText("flights.example");
    // In the LIST, on a row in its own runtime group. WAITING is not one: it sits in "Needs you", where a row names
    // the machine instead, because out of its group that is the thing it has lost.
    await expect(row(page, CAPPED).locator(".chat-page")).toHaveText("flights.example");
    await expect(row(page, WAITING).locator(".chat-row-rt")).toHaveText("Work laptop");
    // A plain chat is on no page at all, and says nothing rather than something empty.
    await expect(row(page, CHAT).locator(".chat-page")).toHaveCount(0);
    // The chip asks the RUNTIME to bring the tab forward, so it works the same over a hub.
    await page.locator(".chat-lede-sub .chat-page").click();
    await expect.poll(() => commands(page)).toContainEqual({ type: "tab.focus", runtime: "laptop", tabId: 41 });

    await page.locator(".chat-lede .chat-peek").click();
    await expect.poll(() => commands(page)).toContainEqual({
        type: "tab.screenshot", runtime: "laptop", target: { session: { runtime: "laptop", hash: "3f9a0c21" } },
    });
    await expect(page.locator(".chat-lightbox img")).toBeVisible();
    await page.locator(".chat-lightbox").click();

    // The browser can only capture the tab its window is showing, so a refusal is a sentence rather than nothing.
    await page.evaluate(() => {
        globalThis.__chatFake.handlers["tab.screenshot"] = () => ({ ok: false, error: { code: "conflict", message: "that tab is not in front in its window, so it cannot be captured" } });
    });
    await page.locator(".chat-lede .chat-peek").click();
    await expect(page.locator(".chat-notice")).toContainText("not in front in its window");
    expect(errors).toEqual([]);
    await page.close();
});

test("desktop: a run whose tab has closed still says which page it was on", async () => {
    const { page } = await open(DESKTOP, `#s=${encodeURIComponent(CAPPED)}`);
    await beforeDetachedResume(page);
    await expect(page.locator(".chat-lede-sub .chat-page")).toHaveText("flights.example");
    // No tab to capture, so nothing offers to look at one.
    await expect(page.locator(".chat-peek")).toHaveCount(0);
    await expect(page.locator(".chat-resume")).toBeVisible();
    await page.close();
});

test("desktop: a run whose page has gone offers a resume instead of a composer, and picks where", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CAPPED)}`);
    await beforeDetachedResume(page);

    // The capped run has no open tab, so sending to it would end at a tab that is closed. The page offers the one
    // thing that would work instead, and not both.
    await expect(page.locator(".chat-resume")).toContainText("The tab this run worked in has closed");
    await expect(page.locator(".composer")).toHaveCount(0);

    await page.locator(".chat-resume").click();
    // A DIALOG over the session, not a screen replacing it: the transcript is still behind it.
    await expect(page.locator(".chat-dialog-back")).toBeVisible();
    await expect(page.locator(".chat-transcript")).toBeVisible();
    // The SAME where-picker a fresh run uses — the real one, with the page's own icon — and no message box:
    // resuming takes no turn.
    await expect(page.locator(".chat-dialog .tp-pill-tab")).toContainText("The front page");
    await expect(page.locator('[data-field="text"]')).toHaveCount(0);
    // What it will lose is one press away BEFORE it happens, not drawn by default: the info control opens it.
    await expect(page.locator('[data-field="lost"]')).toBeHidden();
    const info = page.locator(".chat-dialog-title .appr-info");
    await expect(info).toHaveAttribute("aria-expanded", "false");
    await info.click();
    await expect(info, "the control says it is open, for a screen reader as well as the eye").toHaveAttribute("aria-expanded", "true");
    await expect(page.locator('[data-field="lost"]')).toBeVisible();
    await expect(page.locator('[data-field="lost"]')).toContainText("approval grants");

    await page.locator(".chat-dialog .tp-pill-tab").click();
    await page.locator(".tp-pop .tp-title", { hasText: "New tab" }).click();
    await page.locator(".chat-dialog .chat-pick-url").fill("https://plots.example/");
    await page.locator(".chat-dialog-actions .btn.primary").click();

    await expect.poll(async () => (await commands(page)).at(-1)).toMatchObject({
        type: "session.resume",
        session: { runtime: "laptop", hash: "c0ffee12" },
        target: { kind: "blank", url: "https://plots.example/" },
    });
    // The runtime answered, so the form closes and the transcript gains the seam — and the composer is back, because
    // the run has a page again.
    await expect(page.locator(".resume-divider")).toContainText("resumed on plots.example");
    await expect(page.locator(".chat-resume")).toHaveCount(0);
    await expect(page.locator(".composer")).toBeVisible();
    expect(errors).toEqual([]);
    await page.close();
});

/** WCAG relative luminance of an `rgb(r, g, b)` string. */
function luminance(css) {
    const [r, g, b] = css.match(/[\d.]+/g).slice(0, 3).map(Number)
        .map((v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** The WCAG contrast ratio between two `rgb()` strings, 1:1 (identical) to 21:1 (black on white). */
function contrast(a, b) {
    const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
    return (x + 0.05) / (y + 0.05);
}

test("the two answers to an approval are both legible, measured rather than eyeballed", async () => {
    // Deny is the OUTLINED half of a consent control, and an outline at `--border` sits near 1.4:1 against the card
    // — drawn, and effectively invisible. That is the wrong thing for one of two answers to a question about what an
    // agent may do, and it is the kind of wrong that looks fine to whoever chose the colour. So it is measured:
    // WCAG wants 3:1 for a non-text UI boundary and 4.5:1 for body-sized text.
    // EVERY answer, not the one that was wrong once. Keep is the third, and it was unreadable in this view for the
    // same class of reason the outline was: `html[data-focus] .appr-btn.yes` outranks the `.remember` rule that
    // clears the filled background, so Keep kept a solid `--fg` pill and drew `--fg` text on it. Contrast 1:1 —
    // a button with nothing on it. Measuring one of three is what let that through, so this measures all three
    // against the ground each actually sits on (its own background when it has one, else the card's).
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(WAITING)}`);
    const seen = await page.evaluate(() => {
        const card = document.querySelector(".astep-approve");
        const cardBg = getComputedStyle(card).backgroundColor;
        return [...card.querySelectorAll(".appr-btn")].map((btn) => {
            const cs = getComputedStyle(btn);
            const own = cs.backgroundColor;
            const filled = !/rgba\(.*,\s*0\)$/.test(own) && own !== "transparent";
            // A FILLED button's edge is its fill; an outlined one's is its border. Asking the same question of both
            // would fail Approve, whose border is its own fill by design and so is 1:1 against itself.
            return { label: btn.textContent.trim() || btn.getAttribute("aria-label") || "(icon)", text: cs.color, edge: filled ? own : cs.borderTopColor, ground: filled ? own : cardBg, card: cardBg };
        });
    });
    // The three answers are all there: without the fixture's `grants` there is no Keep, and a measurement that
    // cannot see a button cannot report it as invisible.
    expect(seen.map((b) => b.label)).toContain("Keep");
    for (const b of seen) {
        expect(contrast(b.edge, b.card), `${b.label}: edge against the card`).toBeGreaterThanOrEqual(3);
        expect(contrast(b.text, b.ground), `${b.label}: label against its own ground`).toBeGreaterThanOrEqual(4.5);
    }
    expect(errors).toEqual([]);
    await page.close();
});

// A DISCLOSURE THAT EASES OPEN AND SNAPS SHUT reads as two different controls. Three of them had their own copy
// of "keep the body mounted for as long as the surface animates it", one had none, and deciding on a gate had none
// either — so the card you had just read to approve it blinked out from under you. Recorded with an observer
// rather than polled: the window is 200ms, and a poll that lands either side of it reports the opposite of what
// it measured. What is asserted is the MECHANISM — the node carried `closing` before it was removed — not a
// duration, which would be a flake on a loaded machine.
test("what eases open eases shut: a think block, and the gate you just answered", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CAPPED)}`, ORDINARY_FOLD);
    await page.addInitScript(() => {
        globalThis.__closed = [];
        new MutationObserver((rs) => {
            for (const r of rs) for (const n of r.removedNodes) {
                if (n.nodeType !== 1) continue;
                for (const el of [n, ...n.querySelectorAll?.("*") ?? []]) {
                    if (el.matches?.(".astep-body, .astep-approve")) globalThis.__closed.push(`${el.classList.contains("astep-approve") ? "gate" : "body"}:${el.classList.contains("closing")}`);
                }
            }
        }).observe(document, { childList: true, subtree: true });
    });
    await page.reload();
    const think = page.locator(".athought .astep-head").first();
    await think.waitFor();
    await think.click();
    await expect(page.locator(".athought .astep-body")).toHaveCount(1);
    await think.click();
    await expect(page.locator(".athought .astep-body")).toHaveCount(0);
    expect(await page.evaluate(() => globalThis.__closed)).toContain("body:true");

    // The gate: open the step as a reader would, answer it, and watch the card leave rather than vanish.
    const gated = await open(DESKTOP, `#s=${encodeURIComponent(WAITING)}`);
    await gated.page.addInitScript(() => {
        globalThis.__closed = [];
        new MutationObserver((rs) => {
            for (const r of rs) for (const n of r.removedNodes) {
                if (n.nodeType !== 1) continue;
                for (const el of [n, ...n.querySelectorAll?.("*") ?? []]) {
                    if (el.matches?.(".astep-approve")) globalThis.__closed.push(`gate:${el.classList.contains("closing")}`);
                }
            }
        }).observe(document, { childList: true, subtree: true });
    });
    await gated.page.reload();
    await gated.page.locator(".astep-approve").waitFor();
    await gated.page.locator(".astep-approve .appr-btn.yes:not(.remember)").click();
    await expect(gated.page.locator(".astep-approve")).toHaveCount(0);
    expect(await gated.page.evaluate(() => globalThis.__closed)).toContain("gate:true");
    expect(errors).toEqual([]);
    expect(gated.errors).toEqual([]);
    await page.close();
    await gated.page.close();
});

// A GATE THE RUNTIME NO LONGER HOLDS still had live buttons. `approval.answer` does not refuse one it has
// forgotten — it resolves nothing and reports `resolved: false` — so pressing Approve did nothing at all and said
// nothing, which is worse than being told no. The step's own `awaitingApproval` is this client's reduction of an
// event stream that never got a terminal event, so it stays true for ever; the runtime's status is the other
// reading, and it is the one that decides whether the controls are drawn.
test("a gate the run ended without answering keeps what was asked and loses the buttons", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(WAITING)}`);
    await expect(page.locator(".astep-approve .appr-btn.yes")).toHaveCount(2);   // Approve and Keep, while it is live
    await expect(page.locator(".appr-dead")).toHaveCount(0);

    // The runtime settles the session without ever resolving the gate — a run that died with its host.
    await page.evaluate((k) => globalThis.__chatFake.updateSummary(k, { status: "interrupted", pendingApprovals: 0 }), WAITING);

    await expect(page.locator(".astep-approve .appr-btn")).toHaveCount(0);
    await expect(page.locator(".appr-dead")).toHaveText(/nothing left to approve/);
    // What was ASKED is still on screen: the card is the only place the intent sentence lives.
    await expect(page.locator(".astep-approve")).toContainText("transavia.com");
    // AND NOTHING IS STILL IN FLIGHT. A step stays `pending` until a terminal event for it arrives and a run that
    // died never sends one, so the rail went on pulsing and the row went on saying "running…" beside a card saying
    // the run had ended — two claims about one step, one of them from a clock that stopped.
    await expect(page.locator(".astep.tool.pending")).toHaveCount(0);
    await expect(page.locator(".pending-note")).toHaveCount(0);
    // …NOR WAITING ON ANYONE. The amber gate rail is the third voice saying the same stopped clock, and it sat
    // beside the sentence saying there was nothing left to approve.
    await expect(page.locator(".astep.tool.awaiting")).toHaveCount(0);
    // AND THE DOT IS NOT GREEN. With nothing in flight the status falls through to `ok`, which drew a call that
    // never ran as one that had succeeded — the one cue here a reader takes at a glance. It is not a failure
    // either, so: warn.
    await expect(page.locator(".astep.tool .dot.warn")).toHaveCount(1);
    await expect(page.locator(".astep.tool .dot.ok")).toHaveCount(1);   // the step that DID run keeps its own
    // And the TRANSCRIPT says how it ended, not only the row in the list: a history and a state cannot be
    // reconciled from each other by someone reading one of them.
    await expect(page.locator(".arun-cut")).toHaveText(/interrupted/);
    expect(errors).toEqual([]);
    await page.close();
});

// A RUN OF THE SAME TOOL FOLDS INTO ONE ROW in the reading view. The rule itself is unit-tested
// (step-streak.test.mjs); what is here is that the fold reaches the screen and opens again. The REVEAL half — a
// citation landing on a step inside a folded streak — is in sidebar-agent-step.test.js, where `revealSeq` can be
// set directly; that is the hazard, because a citation that silently did nothing would be a new way to break the
// thing `scrollToStepSeq` exists to prevent.
test("a run of the same tool folds into one row, and opens again", async () => {
    const { page, errors } = await open(DESKTOP, "", ORDINARY_FOLD);
    await page.evaluate(() => {
        const key = "laptop:5e6f7a80", hash = "5e6f7a80", now = Date.now();
        // Six more `exec` turns after the run's own steps: adjacent, one tool each, nothing said between them.
        for (let i = 0; i < 6; i++) {
            globalThis.__chatFake.emit(key, {
                kind: "agent-step", id: `${hash}-run${i}`, ts: now + i, save: true, session: { hash, turn: 0 },
                step: 10 + i, seq: 300 + i, tool: "exec", arguments: { js: `${i}` },
                result: i === 1 ? "Error: nope" : `${i}`, toolMs: 100,
            });
        }
    });
    await page.goto(`${server.url}#s=laptop%3A5e6f7a80`);
    const streak = page.locator(".astreak");
    await expect(streak).toHaveCount(1);
    // It says what the six rows could not: how many, how many failed, how long.
    await expect(streak.locator(".astreak-n")).toHaveText("× 6");
    await expect(streak.locator(".astreak-bad")).toHaveText("1 failed");
    // ...but the calm view, which this page opens in, does not draw the failure count: the model usually recovers.
    await expect(streak.locator(".astreak-bad")).toBeHidden();
    // The members are NOT drawn while it is folded — that is the whole point.
    await expect(page.locator('[data-astep-seq="303"]')).toHaveCount(0);

    await streak.locator(".astreak-head").click();
    await expect(page.locator('[data-astep-seq="303"]')).toHaveCount(1);
    await streak.locator(".astreak-head").click();
    await expect(page.locator('[data-astep-seq="303"]')).toHaveCount(0);

    // THE RAIL CLOSES IT TOO. It is the one thing on screen saying where the group ends, so it is what a reader
    // points at to be rid of it — and it was a `border`, which takes no clicks.
    await streak.locator(".astreak-head").click();
    await expect(page.locator('[data-astep-seq="303"]')).toHaveCount(1);
    await streak.locator(".astreak-body > .fold-rail").click();
    await expect(page.locator('[data-astep-seq="303"]')).toHaveCount(0);

    // AND NONE OF IT REACHES THE BUSY VIEW. That is the developer's whole trace, where a collapsed row shows the
    // value the call RETURNED — so the rows there are distinguishable, the argument for folding them never applies,
    // and the fold is asked for behind `focusMode` rather than styled away. Turning calm off must restore every row.
    await reading(page);
    await calmRow(page).click();
    await expect(page.locator(".astreak")).toHaveCount(0);
    await expect(page.locator('[data-astep-seq="303"]')).toHaveCount(1);
    // …and the preview that makes them distinguishable is on screen, which is the reason the rule differs at all.
    await expect(page.locator('[data-astep-seq="303"] .astep-preview')).toBeVisible();

    expect(errors).toEqual([]);
    await page.close();
});

// "GROUP ALL TOOL CALLS" — the ⋮ menu's toggle, off by default. The ordinary rule above is conservative because it
// is GUESSING at which rows a reader can tell apart; this one was asked for, so almost every clause goes. What is
// here is the two that do NOT, because neither is about legibility: a gate is a decision waiting on a human, and a
// citation must still reach a step the toggle has just hidden. The rule itself is unit-tested (step-streak).
test("group all tool calls: a mixed run becomes one row, a pending gate does not join it, and a citation still reaches inside", async () => {
    const { page, errors } = await open(DESKTOP);
    await page.evaluate(() => {
        const key = "laptop:5e6f7a80", hash = "5e6f7a80", now = Date.now();
        const step = (i, tool, over = {}) => globalThis.__chatFake.emit(key, {
            kind: "agent-step", id: `${hash}-g${i}`, ts: now + i, save: true, session: { hash, turn: 0 },
            step: 40 + i, seq: 400 + i, tool, arguments: {}, result: "ok", toolMs: 100, ...over,
        });
        // Three different tools in a row, which the ordinary rule refuses outright.
        step(0, "exec"); step(1, "look"); step(2, "python_exec", { token: "beef123" });
        // An answer CITING the last of them, so the jump below has something real to resolve. Emitted before the
        // gate: a terminal result clears every pending flag, which would otherwise take the gate with it.
        globalThis.__chatFake.emit(key, {
            kind: "agent-result", id: `${hash}-gans`, ts: now + 10, save: true, session: { hash, turn: 0 },
            steps: 43, hitCap: false, summary: "I read [the airlines](@tool:beef123) off the page.",
        });
        // Then a gate, and two ordinary calls after it.
        step(3, "fetch_url", { pending: true, awaitingApproval: true, result: undefined,
                               renderIn: { type: "action", verb: "fetch", target: "https://ex.example/x" } });
        step(4, "exec"); step(5, "exec");
    });
    await page.goto(`${server.url}#s=laptop%3A5e6f7a80`);

    // In Settings → This page, with the page's other display preferences (not the ⋮ menu: it is the fine half of
    // Calm view's choice, and a row there could not say it only applies inside calm view).
    const openGroupAllSettings = async () => {
        await page.locator(".chat-gear-btn").first().click();
        await page.getByRole("menuitem", { name: "Settings" }).click();
        await page.getByRole("tab", { name: "This page" }).click();
    };
    await openGroupAllSettings();
    const row = page.getByRole("radiogroup", { name: "Group all tool calls" });
    await expect(row.getByRole("radio", { name: "On" })).toHaveAttribute("aria-checked", "true");   // ON by default in the reading view

    // TURNED OFF, the ordinary rule produces no MIXED group at all — it cannot, by construction — which is what
    // the toggle is for and what makes the assertions after it mean something.
    await row.getByRole("radio", { name: "Off" }).click();
    await page.getByRole("button", { name: "Close settings" }).click();
    await expect(page.locator(".astreak-calls")).toHaveCount(0);
    await openGroupAllSettings();
    await row.getByRole("radio", { name: "On" }).click();
    await page.getByRole("button", { name: "Close settings" }).click();

    // The mixed run is one row now, counted in CALLS and naming every tool, because it can no longer name one.
    // Found BY that — "N tool calls" is what a multi-tool row says and a single-tool one never does, so this
    // cannot drift onto one of the session's own same-tool groups the way `hasText: "python_exec"` did.
    // Picked by `look`, which only this test emits: the demo session's own first turn (a remark plus an `exec`, then
    // two `python_exec`) folds into a "3 tool calls" row of its own, now that a turn's remark no longer blocks its calls.
    const mixed = page.locator(".astreak").filter({ has: page.locator(".astreak-tools", { hasText: "look" }) });
    await expect(mixed.locator(".astreak-calls")).toContainText("3 tool calls");
    await expect(mixed.locator(".astreak-tools")).toHaveText("exec, look, python_exec");

    // THE GATE IS NOT IN ANY OF THEM. A decision waiting on a human is not machinery, whatever the toggle says.
    await expect(page.locator(".astep-approve")).toHaveCount(1);
    await expect(page.locator(".astreak .astep-approve")).toHaveCount(0);
    await expect(page.locator('[data-astep-seq="403"]')).toHaveCount(1);
    // …while an ordinary call beside it IS hidden, or the assertion above would mean nothing.
    await expect(page.locator('[data-astep-seq="401"]')).toHaveCount(0);

    // AND A CITATION STILL REACHES INSIDE. The step it names is in a closed group; clicking must open it, or we
    // have built a new way to make a citation silently do nothing.
    await page.locator(".tok-link").filter({ hasText: "the airlines" }).first().click();
    await expect(page.locator('[data-astep-seq="402"]')).toHaveCount(1);

    // The preference is this DEVICE's, like Calm view, and the menu says so rather than the row having to.
    // (The round trip through storage is `tests/chat-view-prefs.test.mjs`; a reload here would lose the steps
    // this test emitted, since the fake host's history lives in the page.)
    await openGroupAllSettings();
    await expect(row.getByRole("radio", { name: "On" })).toHaveAttribute("aria-checked", "true");
    expect(errors).toEqual([]);
    await page.close();
});

// TWO THINGS CLAIM THE TOP-RIGHT CORNER of a wide calm page. There is no header band there, so the session's ⋮ is a
// floating button in the corner — and the approval bar, when the gate has scrolled out of reach, is the first
// in-flow element of the same pane. The ⋮ landed on the band, a pixel from "Review ›". Both are still reachable, so
// nothing fails and nothing throws: it is only wrong to look at, which is why it is measured.
test("the ⋮ and the approval bar share the corner without landing on each other", async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 400 } });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${server.url}#/s/${encodeURIComponent(WAITING)}`);
    await page.locator(".chat-main").waitFor();
    // The bar's whole condition is the gate being out of reach, and the view opens parked on it — so scroll back to
    // the top of the run, which is what a person reading what it did before the gate would do.
    await page.locator(".astep-approve").waitFor();
    // The card opens from nothing over its entrance and the view follows it down while it does: scroll back once it has settled.
    await page.waitForFunction(() => document.querySelector(".astep-approve").getAnimations().every((a) => a.playState !== "running"));
    await page.evaluate(() => { document.querySelector(".chat-transcript").scrollTop = 0; });
    await page.locator(".chat-waiting").waitFor();
    const seen = await page.evaluate(() => {
        const box = (sel) => { const e = document.querySelector(sel); return e ? e.getBoundingClientRect().toJSON() : null; };
        return { bar: box(".chat-waiting"), go: box(".chat-waiting-go"), corner: box(".chat-more-corner .hbtn") || box(".chat-more-corner") };
    });
    expect(seen.corner).not.toBeNull();
    expect(seen.go.right, "Review sits clear of the ⋮").toBeLessThanOrEqual(seen.corner.left);
    // On the band's one line rather than hanging off it: a 36px button centred on a ~40px strip.
    expect(seen.corner.top).toBeGreaterThanOrEqual(seen.bar.top - 1);
    expect(seen.corner.bottom).toBeLessThanOrEqual(seen.bar.bottom + 1);
    expect(errors).toEqual([]);
    await page.close();
});

// The calm view SAVES A ROW by pulling the pointer chip up onto the `ran in 1.6s` line with a negative margin. That
// line is not always drawn — `RanFor` renders nothing without a tool time — and when it is missing the chip was
// pulled onto the output cell instead and sat over the last lines of the result. Geometry is the only way to ask
// this: both arrangements have exactly the same DOM, and the one that is wrong is wrong by 1.6em.
test("the pointer chip joins the footer line when there is one, and keeps its own row when there is not", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(POINTERS)}`, ORDINARY_FOLD);
    const steps = page.locator(".astep.tool");
    await steps.first().waitFor();
    const n = await steps.count();
    // Steps open collapsed, and nothing inside one is in the DOM until it is opened.
    for (let i = 0; i < n; i++) await steps.nth(i).locator(".astep-head").click();
    await expect(page.locator(".astep-token").first()).toBeVisible();
    const seen = await page.evaluate(() => [...document.querySelectorAll(".astep.tool")].map((s) => {
        const box = (e) => (e ? { top: e.getBoundingClientRect().top, bottom: e.getBoundingClientRect().bottom } : null);
        return { chip: box(s.querySelector(".astep-token")), out: box([...s.querySelectorAll(".io")].pop()), ran: box(s.querySelector(".r-ranfor")) };
    }));
    expect(seen.length).toBeGreaterThan(1);
    // Both arrangements are on this page, or the test is only checking one of them.
    expect(seen.some((x) => x.ran)).toBe(true);
    expect(seen.some((x) => !x.ran)).toBe(true);
    for (const x of seen) {
        if (!x.chip) continue;
        if (x.ran) expect(Math.abs(x.chip.top - x.ran.top)).toBeLessThan(6);          // tucked onto that line
        else expect(x.chip.top).toBeGreaterThanOrEqual(x.out.bottom - 1);             // clear of the output cell
    }
    expect(errors).toEqual([]);
    await page.close();
});

test("desktop: a picker inside a dialog opens against its own pill, not somewhere else on the page", async () => {
    // The pickers place their popovers in VIEWPORT coordinates (position: fixed). Any ancestor with a transform —
    // including the identity one an `animation-fill-mode: both` leaves behind after a dialog's entrance — becomes
    // their containing block instead, and the list lands a whole card away from the pill that opened it. Nothing
    // about that is visible in the markup, so it is asserted geometrically.
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CAPPED)}`);
    await beforeDetachedResume(page);
    await page.locator(".chat-resume").click();
    const pill = page.locator(".chat-dialog .tp-pill-tab");
    await pill.click();
    const pop = page.locator(".tp-pop");
    await expect(pop).toBeVisible();
    const [p1, p2] = [await pill.boundingBox(), await pop.boundingBox()];
    expect(Math.abs(p2.x - p1.x)).toBeLessThan(8);                       // lined up with the pill's left edge
    expect(p2.y - (p1.y + p1.height)).toBeGreaterThanOrEqual(0);         // directly below it…
    expect(p2.y - (p1.y + p1.height)).toBeLessThan(24);                  // …by the anchor's small gap, not a card
    expect(errors).toEqual([]);
    await page.close();
});

test("desktop: the copy button on your own prompt stays lit while you reach for it", async () => {
    // The row holding these buttons hangs BELOW the bubble, outside it, so `:hover` on the message alone went false
    // the moment the pointer set off towards them: they faded to nothing while staying clickable, which reads as
    // buttons that run away. The reach is the test — hovering them is not enough, because that always worked.
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CHAT)}`);
    const msg = page.locator(".msg.user").first();
    const acts = msg.locator(".umsg-acts");
    const copy = acts.locator('button[aria-label="Copy this message"]');
    await expect(acts).toHaveCSS("opacity", "0");
    await msg.hover();
    // Over the bubble they show at the row's resting brightness; the row itself under the pointer lights them fully.
    await expect(acts).toHaveCSS("opacity", "0.75");
    // Now leave the message for the buttons, which is where it broke.
    await copy.hover();
    await expect(acts).toHaveCSS("opacity", "1");
    // The timestamp shares the row with them and is a third of it, so crossing it must not count as leaving either.
    await msg.locator(".mrow .time").hover();
    await expect(acts).toHaveCSS("opacity", "1");
    await copy.click();
    await expect(msg.locator(".umsg-acts svg")).toHaveCount(2);   // still there, and the tick swapped in
    expect(errors).toEqual([]);
    await page.close();
});

test("desktop: a run whose tab is still open gets its composer, not a resume", async () => {
    // The distinction is the tab, not the status: two ways to continue one run is one too many.
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(WAITING)}`);
    await expect(page.locator(".composer")).toBeVisible();
    await expect(page.locator(".chat-resume")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

// --- pinned sessions: the Pinned section's order, and a row's menu ---

test("desktop: pinned rows are put in order by dragging them or with Alt+arrows, and keep it across a reload", async () => {
    const { page, errors } = await open(DESKTOP);
    const pinnedKeys = () => page.locator(".chat-pinned .chat-row").evaluateAll((els) => els.map((e) => e.dataset.session));
    for (const key of [CHAT, CAPPED, POINTERS]) {
        await page.locator(`.chat-row-wrap:has(.chat-row[data-session="${key}"]) .chat-row-more`).first().click();
        await page.getByRole("menuitem", { name: "Pin to the top" }).click();
    }
    // A new pin goes on the end, and the section stays in the order pins were made, not in recency.
    await expect.poll(pinnedKeys).toEqual([CHAT, CAPPED, POINTERS]);

    // A mouse drag of the last row to the top: it moves, the others make room, and the release opens nothing.
    const row = (key) => page.locator(`.chat-pinned .chat-row[data-session="${key}"]`);
    await page.waitForFunction(() => !document.querySelector(".chat-pinned").getAnimations({ subtree: true }).some((a) => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity));
    const from = await row(POINTERS).boundingBox(), to = await row(CHAT).boundingBox();
    const before = page.url();
    await page.mouse.move(from.x + 40, from.y + from.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) await page.mouse.move(from.x + 40, from.y + from.height / 2 + (to.y - 4 - from.y) * i / 8);
    await expect(page.locator(".chat-pinned .chat-row-wrap.dragging")).toHaveCount(1);
    await page.mouse.up();
    await expect.poll(pinnedKeys).toEqual([POINTERS, CHAT, CAPPED]);
    await expect(page.locator(".chat-pinned .chat-row-wrap[style*=translate]")).toHaveCount(0);
    expect(page.url()).toBe(before);

    // A plain click still opens the chat.
    await row(CHAT).click();
    await expect(page).toHaveURL(new RegExp(encodeURIComponent(CHAT)));

    // The keyboard: Alt+ArrowDown moves the focused row and keeps the focus on it.
    await row(POINTERS).focus();
    await page.keyboard.press("Alt+ArrowDown");
    await expect.poll(pinnedKeys).toEqual([CHAT, POINTERS, CAPPED]);
    await expect(row(POINTERS)).toBeFocused();
    await page.keyboard.press("Alt+ArrowUp");
    await page.keyboard.press("Alt+ArrowUp");   // already first: nothing moves
    await expect.poll(pinnedKeys).toEqual([POINTERS, CHAT, CAPPED]);

    // A device pref: a reload keeps it.
    await page.reload();
    await expect.poll(pinnedKeys).toEqual([POINTERS, CHAT, CAPPED]);
    expect(errors).toEqual([]);
    await page.close();
});

test("phone (touch): a long press lifts a pinned row for a drag, and a quick swipe over the rows still scrolls @mobile", async () => {
    const ctx = await browser.newContext({ viewport: PHONE, hasTouch: true, isMobile: true });
    await ctx.addInitScript((pins) => { try { localStorage.setItem("wml-chat:view.pinned", JSON.stringify(pins)); } catch { /* no storage */ } }, [CHAT, CAPPED, POINTERS]);
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    try {
        await page.goto(server.url);
        const pinnedKeys = () => page.locator(".chat-pinned .chat-row").evaluateAll((els) => els.map((e) => e.dataset.session));
        await expect.poll(pinnedKeys).toEqual([CHAT, CAPPED, POINTERS]);
        await page.waitForFunction(() => !document.querySelector(".chat-pinned").getAnimations({ subtree: true }).some((a) => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity));
        // Real touch input, through the browser's own gesture pipeline: a tap() would never hold, and a pointer
        // event dispatched by hand would never scroll.
        const cdp = await ctx.newCDPSession(page);
        const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
        const box = async (key) => page.locator(`.chat-pinned .chat-row[data-session="${key}"]`).boundingBox();
        // Every row the gesture ever lifted, so a lift that came and went between two polls is still seen.
        await page.evaluate(() => {
            window.__lifted = 0;
            new MutationObserver(() => { if (document.querySelector(".chat-pinned .chat-row-wrap.dragging")) window.__lifted++; })
                .observe(document.querySelector(".chat-pinned"), { subtree: true, attributes: true, attributeFilter: ["class"] });
        });

        // A QUICK SWIPE is a scroll, never a lift: the finger is moving before the long press could land.
        const scroller = page.locator(".chat-list-scroll");
        const top0 = await scroller.evaluate((e) => e.scrollTop);
        const from = await box(CAPPED);
        await touch("touchStart", from.x + 60, from.y + from.height / 2);
        for (let i = 1; i <= 8; i++) await touch("touchMove", from.x + 60, from.y + from.height / 2 - i * 25);
        await touch("touchEnd");
        await page.waitForTimeout(300);
        expect(await page.evaluate(() => window.__lifted)).toBe(0);
        expect(await pinnedKeys()).toEqual([CHAT, CAPPED, POINTERS]);
        const scrolls = await scroller.evaluate((e) => e.scrollHeight > e.clientHeight);
        if (scrolls) expect(await scroller.evaluate((e) => e.scrollTop)).toBeGreaterThan(top0);
        // THE LIST MUST BE STILL before the press. A touch on a list the swipe's fling is still moving stops the fling
        // and starts no press, in the browser as on a phone: measured, every lift came LONG_PRESS_MS (+1 to 3 ms) after
        // the touch, a press during the fling never lifted at all, and the lift landed 4 of 10 times after the swipe
        // against 10 of 10 without it. A fixed wait was a guess at when the fling ends; this waits for it, and fails
        // if the list never comes to rest.
        const still = () => scroller.evaluate((e) => new Promise((resolve) => {
            const t0 = performance.now();
            let top = e.scrollTop, since = t0;
            const tick = () => {
                const now = performance.now();
                if (e.scrollTop !== top) { top = e.scrollTop; since = now; }
                if (now - since >= 200) resolve(true);
                else if (now - t0 >= 3000) resolve(false);
                else requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
        }));
        expect(await still(), "the list came to rest after the swipe").toBe(true);
        await scroller.evaluate((e) => { e.scrollTop = 0; });
        expect(await still(), "the list is still at the top").toBe(true);

        // A LONG PRESS lifts the row, and the drag that follows moves it, not the list.
        const last = await box(POINTERS), first = await box(CHAT);
        await touch("touchStart", last.x + 60, last.y + last.height / 2);
        await page.waitForTimeout(500);
        await expect(page.locator(".chat-pinned .chat-row-wrap.dragging")).toHaveCount(1);
        // Counted from the lift on, as scroll EVENTS: a fling left over from the swipe above may still be landing
        // before this, and a scrollTop compared across it was flaky by a pixel.
        await scroller.evaluate((e) => { window.__scrolled = 0; e.addEventListener("scroll", () => window.__scrolled++); });
        const steps = 8, dist = first.y - 4 - last.y;
        for (let i = 1; i <= steps; i++) await touch("touchMove", last.x + 60, last.y + last.height / 2 + dist * i / steps);
        expect(await page.evaluate(() => window.__scrolled)).toBe(0);
        await touch("touchEnd");
        await expect.poll(pinnedKeys).toEqual([POINTERS, CHAT, CAPPED]);
        // The release opened nothing.
        await expect(page.locator(".chat-pinned .chat-row.active")).toHaveCount(0);
        expect(errors).toEqual([]);
    } finally {
        await ctx.close();
    }
});

test("desktop: a row's menu pins a session to the top, and deletes one only after asking", async () => {
    const { page, errors } = await open(DESKTOP);
    const menuOf = (key) => page.locator(`.chat-row-wrap:has(.chat-row[data-session="${key}"]) .chat-row-more`);
    // Pin: the session moves out of its runtime's group into Pinned, and a reload keeps it there (a device pref).
    await menuOf(CHAT).click();
    await page.getByRole("menuitem", { name: "Pin to the top" }).click();
    await expect(page.locator(".chat-pinned").locator(`.chat-row[data-session="${CHAT}"]`)).toBeVisible();
    await expect(page.locator(".chat-group:not(.chat-pinned)").locator(`.chat-row[data-session="${CHAT}"]`)).toHaveCount(0);
    // …and the RUNTIME is told, because its pin is the one that keeps the session from being expired or evicted.
    await expect.poll(async () => (await commands(page)).find((c) => c.type === "session.pin")).toMatchObject({ pinned: true, session: { hash: CHAT.split(":")[1] } });
    await page.reload();
    await expect(page.locator(".chat-pinned").locator(`.chat-row[data-session="${CHAT}"]`)).toBeVisible();

    // A runtime past its pin limit refuses, says so, and the list does not keep a pin the runtime would not.
    await page.evaluate(() => { globalThis.__chatFake.handlers["session.pin"] = () => ({ ok: false, error: { code: "conflict", message: "at most 100 sessions can be pinned; unpin one first" } }); });
    await menuOf(CAPPED).click();
    await page.getByRole("menuitem", { name: "Pin to the top" }).click();
    await expect(page.locator(".chat-notice.error")).toContainText("at most 100 sessions can be pinned");
    await expect(page.locator(".chat-pinned").locator(`.chat-row[data-session="${CAPPED}"]`)).toHaveCount(0);
    await page.evaluate(() => { delete globalThis.__chatFake.handlers["session.pin"]; });

    // Rename: the runtime's title, so what the row shows is what the runtime stored, after its upsert.
    await menuOf(CHAT).click();
    await page.getByRole("menuitem", { name: "Rename…" }).click();
    const field = page.getByRole("textbox", { name: "Session name" });
    await expect(field).toBeFocused();
    await expect(page.locator(".chat-dialog-hint")).toHaveText("Clear to let the model name it.");
    await field.fill("  KV   cache sizing  ");
    await field.press("Enter");
    await expect.poll(async () => (await commands(page)).find((c) => c.type === "session.rename")).toMatchObject({ title: "  KV   cache sizing  " });
    await expect(page.locator(`.chat-row[data-session="${CHAT}"] .row-title`)).toHaveText("KV cache sizing");

    // A runtime this device may only watch offers no delete.
    await menuOf(WATCHED).click();
    await expect(page.getByRole("menuitem", { name: "Delete…" })).toHaveCount(0);
    await page.keyboard.press("Escape");

    // Delete asks first; Cancel sends nothing.
    await menuOf(CAPPED).click();
    await page.getByRole("menuitem", { name: "Delete…" }).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText("Plot the fare prices");
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    expect((await commands(page)).filter((c) => c.type === "session.delete")).toEqual([]);
    // Confirmed, the RUNTIME deletes it and the row goes because the runtime said so.
    await menuOf(CAPPED).click();
    await page.getByRole("menuitem", { name: "Delete…" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
    await expect(row(page, CAPPED)).toHaveCount(0);
    expect((await commands(page)).filter((c) => c.type === "session.delete").map((c) => c.session.hash)).toEqual(["c0ffee12"]);
    expect(errors).toEqual([]);
    await page.close();
});

test("desktop: the list shows the last month, and the search page holds every session with its date", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CHAT)}`);
    const list = page.locator(".chat-list");
    await expect(list.locator(".chat-row", { hasText: "Tokyo in four days" })).toHaveCount(0);
    await expect(list.locator(".chat-older-n")).toHaveText("48");

    // The HEADER's search button, not the runtime's "Older sessions" row: that row carries its runtime into the
    // device filter (its own test below), and this one is about the page holding every session there is.
    await list.getByRole("button", { name: "Search sessions" }).click();
    const search = page.locator(".chat-search");
    await expect(search.locator("input")).toBeFocused();
    await expect(search.locator(".chat-search-row")).toHaveCount(40);
    await expect(search.locator(".chat-search-row").first().locator(".chat-search-date")).toHaveText(/\S/);
    const toEnd = () => search.locator(".chat-sheet-scroll").evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await toEnd();
    await expect(search.locator(".chat-search-row")).toHaveCount(56);
    // Past what the page holds, the runtime's ARCHIVE: asked for a page at a time, and each of its rows marked.
    await expect(async () => { await toEnd(); expect(await search.locator(".chat-search-row").count()).toBe(86); }).toPass();
    await expect(search.locator(".chat-search-arch")).toHaveCount(30);
    // A runtime whose archive folder lost its permission says so at the foot: search still works, the copy is paused.
    await expect(search.locator(".chat-search-foot")).toContainText("Reconnect Work laptop's archive folder");
    await expect(search.locator(".chat-search-foot")).toContainText("2 months are not yet copied");
    expect((await commands(page)).some((c) => c.type === "sessions.list")).toBe(true);

    // A search matches the PAGE a run is on, not only its title, and reaches months back.
    await search.locator("input").fill("flights");
    await expect(search.locator(".chat-search-row")).toHaveCount(3);
    // …and into the archive, once typing pauses: 4 listed, 3 archived.
    await search.locator("input").fill("tokyo");
    await expect(search.locator(".chat-search-row")).toHaveCount(7);
    // A word only an archived session's ANSWER holds is found by the runtime, with the snippet that says why.
    await search.locator("input").fill("gluten");
    await expect(search.locator(".chat-search-row")).toHaveCount(2);
    await expect(search.locator(".chat-search-snip mark").first()).toHaveText("gluten");
    // Opening an archived row brings it back first, and then it is an ordinary session.
    await search.locator(".chat-search-row").first().click();
    await expect.poll(async () => (await commands(page)).some((c) => c.type === "session.unarchive")).toBe(true);
    await expect(page.locator(".chat-lede-title")).toHaveText("Why does my sourdough collapse? (again)");
    await page.getByRole("button", { name: "Search sessions" }).first().click();
    // Escape closes it from anywhere on the page, not only from inside the box.
    await search.locator(".chat-search-label").click();
    await page.keyboard.press("Escape");
    await expect(page.locator(".chat-search")).toHaveCount(0);
    await page.getByRole("button", { name: "Search sessions" }).first().click();
    await page.locator(".chat-search input").fill("tokyo");
    // Opening one puts the search page away.
    await search.locator(".chat-search-row").first().click();
    await expect(page.locator(".chat-search")).toHaveCount(0);
    await expect(page.locator(".chat-lede-title")).toHaveText("Tokyo in four days");
    expect(errors).toEqual([]);
    await page.close();
});

test("a runtime's older sessions open in place, and the way past them carries that device", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CHAT)}`);
    const list = page.locator(".chat-list");

    // UNDER THE RUNTIME, not at the foot of the whole list: the row counts that runtime's own history, so it is
    // inside the group whose heading names the machine, and a runtime with nothing older has no row at all.
    // Matched by its own HEADING, not by its text: "Needs you" holds a row that names the machine too, so a
    // hasText match lands on that group instead and quietly asserts nothing.
    const groupOf = (name) => list.locator(".chat-group").filter({ has: page.locator(".chat-rt", { hasText: name }) });
    await expect(groupOf("Work laptop").locator(".chat-older-n")).toHaveText("48");
    await expect(groupOf("Desk PC").locator(".chat-older")).toHaveCount(0);

    // IT OPENS IN PLACE. These sessions are already here — the index holds them and the list is simply not reaching
    // back far enough — so sending the reader to another view to look at a row five pixels away was a round trip to
    // nowhere.
    const laptop = groupOf("Work laptop");
    // Beside the counter the way out is a GLYPH, with its words in a tooltip and an accessible name, and it ARRIVES
    // WITH THE POINTER on the line it belongs to — permanently visible it was a third mark on the quietest line in
    // the group. It is also the size of the row's own `⋮`, since the two sit in one column an inch apart.
    const search = laptop.getByRole("button", { name: "Search all history on Work laptop" });
    await expect(search.locator(".tt-pop")).toHaveCount(1);
    await expect(search).toHaveCSS("opacity", "0");
    await laptop.locator(".chat-older").hover();
    await expect(search).toHaveCSS("opacity", "1");
    const [sBox, mBox] = [await search.boundingBox(), await laptop.locator(".chat-row-more").first().boundingBox()];
    expect([sBox.width, sBox.height]).toEqual([mBox.width, mBox.height]);

    const rows = () => laptop.locator(".chat-row-wrap").count();
    const before = await rows();
    await laptop.getByRole("button", { name: /^48 older$/ }).click();
    expect(await rows()).toBe(before + 10);
    await expect(laptop.locator(".chat-older-n")).toHaveText("38");
    await expect(page.locator(".chat-search")).toHaveCount(0, "and nothing navigated");
    // The rows that just arrived say so, once: the line is at the BOTTOM of the group, so the press moves nothing
    // within sight unless they do.
    await expect(laptop.locator(".chat-row-wrap.revealed")).toHaveCount(10);

    // And the way past what is held CARRIES its runtime: the search page opens already filtered to it, so finding
    // the session you were just looking at does not mean naming the device again under the heading that had just
    // named it. It appears once the reader has shown they are looking backwards, which is also the only point at
    // which "search all of this one's history" is the question — before that the line answers it.
    // Beside the counter it is a GLYPH, with its words in a tooltip and an accessible name; they become visible only
    // when it is the last control on the line, which is what stops a lone magnifying glass being unnameable. And it
    // is the size of the row's own `⋮`, since the two sit in one column an inch apart.
    await search.click();
    const devices = page.locator(".chat-search-devices");
    await expect(devices.getByRole("button", { name: "Work laptop" })).toHaveAttribute("aria-pressed", "true");
    await expect(devices.getByRole("button", { name: "All devices" })).toHaveAttribute("aria-pressed", "false");

    // The HEADER's search button asks about everything, and never inherits whichever row was clicked last.
    await list.getByRole("button", { name: "Search sessions" }).click();
    await expect(devices.getByRole("button", { name: "All devices" })).toHaveAttribute("aria-pressed", "true");
    expect(errors).toEqual([]);
    await page.close();
});

test("one session, one menu: the list's dots and the chat's offer the same things", async () => {
    // These drifted into two sets for the same object — the list's offered pin, rename and delete, the chat's
    // offered look, export and copy — so which options existed depended on which corner you had clicked. The phone
    // had one sheet for both (mobile/src/session-actions.tsx); this keeps the page from drifting back.
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CHAT)}`);
    const labels = async (sel) => page.locator(`${sel} .chat-menu-item .chat-menu-label`)
        .evaluateAll((els) => els.map((e) => e.firstChild?.textContent?.trim()));

    await page.locator(".chat-row-more").first().click();
    expect(await labels(".chat-row-menu")).toEqual(["Summary", "Pin to the top", "Rename…", "Look at the page", "Copy session id", "Delete…"]);
    await page.keyboard.press("Escape");

    // The open session's menu: the same list, plus the one thing that can only be done where a transcript is held.
    await row(page, WAITING).click();
    await page.locator(".chat-head-more").first().click();
    expect(await labels(".chat-head-menu")).toEqual(["Summary", "Pin to the top", "Rename…", "Look at the page", "Export chat…", "Copy session id", "Delete…"]);
    // CALM VIEW IS NOT AMONG THEM. It is how the page reads, not something done to this session, and it lives in the
    // gear with the other page-wide choices — it used to be here too, behind a condition on the window's width.
    await expect(page.locator(".chat-head-menu")).not.toContainText("Calm view");
    expect(errors).toEqual([]);
    await page.close();
});

test("Summary opens the session's summary page from a row's menu and from the open session's, over the transcript on a phone", async () => {
    // docs/spec/SESSION_SUMMARY.md: the page reads the index row live, draws a line only where a source answers it,
    // and on a phone is a dismissable overlay that leaves the transcript where it was.
    const { page, errors } = await open(DESKTOP);
    const lineOf = (field) => page.locator(`.sum-line[data-field="${field}"] dd`);
    await page.locator(`.chat-row-wrap:has(.chat-row[data-session="${WAITING}"]) .chat-row-more`).first().click();
    await page.getByRole("menuitem", { name: "Summary" }).click();
    const dialog = page.getByRole("dialog", { name: "Cheapest AMS → LIS fare" });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator(".sum-hash")).toHaveText(WAITING.split(":")[1]);
    await expect(lineOf("state")).toHaveText("waiting on you");
    await expect(lineOf("asks")).toHaveText("1 pending");
    await expect(lineOf("model")).toHaveText("qwen3:32b");
    await expect(lineOf("page")).toContainText("flights.example");
    // The tabs not built yet each say what they will hold, in one line.
    await dialog.getByRole("tab", { name: "Files" }).click();
    await expect(dialog.locator(".sum-empty")).toHaveText(/files/i);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await page.close();

    // A phone: the open session's ⋮, the page over the transcript, and closing it leaves the transcript as it was.
    const phone = await open(PHONE, `#s=${encodeURIComponent(WAITING)}`);
    const p = phone.page;
    await expect(p.locator(".chat-head-more").first()).toBeVisible();
    const at = p.url();
    await p.locator(".chat-head-more").first().click();
    await p.getByRole("menuitem", { name: "Summary" }).click();
    const sheet = p.getByRole("dialog", { name: "Cheapest AMS → LIS fare" });
    await expect(sheet).toBeVisible();
    await sheet.getByRole("button", { name: "Close" }).click();
    await expect(sheet).toHaveCount(0);
    // The page has an address now (`s/<key>/summary`, SESSION_SUMMARY.md): closing it puts the session's back, and the
    // transcript under it never moved.
    await expect.poll(() => p.url(), { message: "closing the summary returns the address to the session's" }).toBe(at);
    await expect(p.locator(".chat-transcript")).toBeVisible();
    expect([...errors, ...phone.errors]).toEqual([]);
    await p.close();
});

test("a thing that cannot be done stays on the menu and says why, in words, not a tooltip", async () => {
    // Dropping the row taught nothing and made the menu a different shape every time; a greyed row with a tooltip
    // would be worse again, since a disabled control is not hoverable and a phone has no hover at all. So the reason
    // is a second line, and `aria-disabled` keeps the row in the tab order to be read.
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CHAT)}`);
    const dots = page.locator(".chat-row-more");
    await dots.nth((await dots.count()) - 1).click();
    const look = page.locator(".chat-row-menu .chat-menu-item", { hasText: "Look at the page" });
    await expect(look).toHaveAttribute("aria-disabled", "true");
    await expect(look.locator(".chat-menu-note")).toHaveText(/not on a tab/);
    // And it does nothing when pressed, rather than being merely painted grey. FORCED, because Playwright honours
    // `aria-disabled` and will not click it otherwise — which is itself the evidence that the row is properly
    // marked rather than just dimmed. The menu staying open is what says no handler ran.
    await look.click({ force: true });
    await expect(page.locator(".chat-row-menu")).toBeVisible();
    expect(errors).toEqual([]);
    await page.close();
});

test("the attention list: an inbox above the gear, problems counted, each said for where it is fixed, suggestions dismissable", async () => {
    const { page, errors } = await open(DESKTOP);
    // Two problems (the laptop's lapsed archive folder, the box's code this page does not know) and one suggestion.
    const btn = page.locator(".chat-list-foot .chat-att-btn");
    await expect(btn).toContainText("Needs attention");
    await expect(btn.locator(".chat-att-n")).toHaveText("2");
    await btn.click();
    const sheet = page.getByRole("main", { name: "Needs attention" });
    const items = sheet.locator(".chat-att-item");
    await expect(items).toHaveCount(3);
    await expect(items.nth(0)).toContainText("The archive folder needs reconnecting");
    // Neither runtime's settings can be changed from here, so each says where it is fixed rather than offering a button.
    await expect(items.nth(0)).toContainText("It is fixed on Work laptop.");
    await expect(sheet.locator(".chat-att-fix")).toHaveCount(0);
    await expect(sheet).toContainText("does not know");
    const tip = items.filter({ hasText: "No utility model" });
    await tip.getByRole("button", { name: "Dismiss" }).click();
    await expect(items).toHaveCount(2);
    // Dismissed on this device: it stays away after a reload, and the count never included it. The list is in the
    // address (#/attention), so the reload reopens it rather than needing the button again.
    await page.reload();
    await expect(page).toHaveURL(/#\/attention$/);
    await expect(items).toHaveCount(2);
    await expect(btn.locator(".chat-att-n")).toHaveText("2");
    // Off any tooltip first: a first Escape over one only mutes it.
    await page.mouse.move(600, 300);
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

test("a tab group folds from its heading, starts as the browser's strip has it, and stays as it was left", async () => {
    const { page, errors } = await open(DESKTOP);
    // Folded in the browser's own strip: the picker starts it folded, its tabs out of the list and out of the arrows' way.
    await page.evaluate(() => { globalThis.__chatFake.tabGroups[0].collapsed = true; });
    const pill = page.getByRole("button", { name: /^Where it runs/ });
    await pill.click();
    const list = page.getByRole("listbox", { name: "Where it runs" });
    const research = list.getByRole("button", { name: /^Research, 2 tabs/ });
    await expect(research).toHaveAttribute("aria-expanded", "false");
    await expect(list.getByRole("option", { name: /Tables — API reference/ })).toHaveCount(0);
    // Typing opens every group: a match inside a fold is still found.
    await list.getByRole("searchbox", { name: "Filter tabs" }).fill("Tables");
    await expect(list.getByRole("option", { name: /Tables — API reference/ })).toHaveCount(1);
    await list.getByRole("searchbox", { name: "Filter tabs" }).fill("");
    // A click opens it, and the choice is this device's from then on, over the browser's.
    await research.click();
    await expect(research).toHaveAttribute("aria-expanded", "true");
    await expect(list.getByRole("option", { name: /Tables — API reference/ })).toHaveCount(1);
    // The arm: a line in the group's colour beside its tabs.
    expect(await list.locator(".tp-grp").first().evaluate((el) => getComputedStyle(el, "::before").backgroundColor)).toBe("rgb(138, 180, 248)");
    await page.reload();
    await page.evaluate(() => { globalThis.__chatFake.tabGroups[0].collapsed = true; });
    await pill.click();
    await expect(research).toHaveAttribute("aria-expanded", "true");
    await research.click();
    await expect(research).toHaveAttribute("aria-expanded", "false");
    expect(errors).toEqual([]);
    await page.close();
});

test("a chosen tab that closes is never swapped for another: the pill says so and starting waits for a new pick", async () => {
    const { page, errors } = await open(DESKTOP);
    const box = page.locator(".chat-start-box textarea");
    const pill = page.getByRole("button", { name: /^Where it runs/ });
    const list = page.getByRole("listbox", { name: "Where it runs" });
    const close = (title) => page.evaluate((t) => { const f = globalThis.__chatFake; f.tabs = f.tabs.filter((x) => x.title !== t); }, title);
    const starts = async () => (await commands(page)).filter((c) => c.type === "agent.start");

    // Chosen, then closed before the list is next asked for: the refresh keeps the choice and says it closed. It used
    // to move to the tab in front, which would have started the run on a page nobody picked.
    await pill.click();
    await list.getByRole("option", { name: /Your cart/ }).click();
    await expect(pill).toContainText("Your cart");
    await close("Your cart");
    await pill.click();
    await page.keyboard.press("Escape");
    await expect(pill).toContainText("That tab closed");
    await box.fill("check out");
    await box.press("Enter");
    await expect(page.locator(".chat-start-send")).toBeDisabled();
    expect(await starts()).toEqual([]);

    // Closed while the list is OPEN: the row is still there and can be picked, and the runtime refuses the start
    // rather than running it elsewhere. What was typed stays, to be sent again.
    await pill.click();
    await expect(list.getByRole("option", { name: /Inbox/ })).toHaveCount(1);
    await close("Inbox (3)");
    await list.getByRole("option", { name: /Inbox/ }).click();
    await box.press("Enter");
    await expect.poll(async () => (await starts()).length).toBe(1);
    await expect(page.locator(".chat-start-box textarea")).toHaveValue("check out");
    await expect(page).not.toHaveURL(/#\/s\//);
    // Picking a tab that is open starts there, and only there.
    await pill.click();
    await list.getByRole("option", { name: /Flights AMS/ }).click();
    await box.press("Enter");
    await expect(page).toHaveURL(/#\/s\/laptop%3A/);
    const last = (await starts()).at(-1);
    const flights = await page.evaluate(() => globalThis.__chatFake.tabs.find((t) => /Flights/.test(t.title)).tabId);
    expect(last.target).toEqual({ kind: "tab", tabId: flights });
    expect(errors).toEqual([]);
    await page.close();
});

test("the start row fits one line at the start box's full width, however long the tab title and the model name", async () => {
    const { page } = await open({ width: 1280, height: 800 });
    await page.evaluate(() => {
        const f = globalThis.__chatFake;
        f.tabs[0].title = "Verify TLS certificates, instead of disabling verification for the whole session, by default";
        f.models[0].id = "qwen3.8-flash-next-extra-long-name:vision";
    });
    // The page asked before the names changed: switch kinds to ask again.
    await pickKind(page, "Chat");
    await pickKind(page, "Agent");
    await page.getByRole("button", { name: /^Where it runs/ }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: /^Where it runs/ })).toContainText("Verify TLS");
    const tops = await page.locator(".chat-start-row > *").evaluateAll((els) => els.filter((e) => e.getBoundingClientRect().width > 0 && getComputedStyle(e).position !== "fixed").map((e) => Math.round(e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2)));
    expect(Math.max(...tops) - Math.min(...tops), `row items' centres: ${tops.join(", ")}`).toBeLessThanOrEqual(4);
    await page.close();
});

test("the model pill waits as a placeholder of its own size, then arrives like the pills beside it", async () => {
    const page = await browser.newPage({ viewport: DESKTOP });
    await page.addInitScript(() => { globalThis.__chatFakeLatencyMs = 700; });
    await page.goto(server.url);
    const wait = page.getByRole("status", { name: "Loading models" });
    await expect(wait).toBeVisible();
    const rowBox = () => page.locator(".chat-start-row").boundingBox();
    const before = await rowBox();
    const pill = page.getByRole("button", { name: /^Model:/ });
    await expect(pill).toBeVisible();
    await expect(wait).toHaveCount(0);
    await expect(pill).toHaveClass(/tp-pill-in/);
    // The row kept its height: the placeholder held the pill's place.
    expect(Math.abs((await rowBox()).height - before.height)).toBeLessThanOrEqual(1);
    // Away to a session and back: the LIST is remembered, so there is no placeholder to wait behind this time…
    await page.locator(".chat-row").first().click();
    await page.locator(".chat-list .chat-start").click();
    await expect(page.getByRole("status", { name: "Loading models" })).toHaveCount(0);
    // …but it still arrives the way the device and tab pills do. Whether its list had to be fetched is this pill's
    // private business; from outside the row they appear together, and one popping while the others glide is the
    // thing you notice. (This used to assert the opposite, on the reasoning that a cached list is simply there.)
    await expect(pill).toHaveClass(/tp-pill-in/);
    await page.close();
});

// The tab pill fills in the same way, because it sits next to the model pill and used to do something else: a pressable
// pill reading "Loading tabs…", which looks like a CHOSEN value and opens onto an empty list. One row, one idea of what
// "not ready" looks like. Unlike the model list, a tab list is not remembered across a remount — it is what the browser
// has open right now — so this asserts the first load only, and not that a second open skips it.
test("the tab pill waits as the same placeholder as the model pill, rather than as pressable text", async () => {
    const page = await browser.newPage({ viewport: DESKTOP });
    await page.addInitScript(() => { globalThis.__chatFakeLatencyMs = 700; });
    await page.goto(server.url);

    // Everything that must hold WHILE the pills wait is read in ONE snapshot, polled until it is the waiting state.
    // The fake answers 700 ms after mount, and one retrying assertion after another (five round trips on a loaded
    // runner) outlasts that: the last of them found the model pill already arrived and failed on "element not
    // found" (run 40643231355, both tries).
    const waiting = () => page.evaluate(() => {
        const status = (label) => document.querySelector(`.chat-start-row [role="status"][aria-label="${label}"]`);
        const shimmers = (el) => !!el && el.getClientRects().length > 0 && el.classList.contains("tp-pill-wait");
        return {
            // The shimmer, not the word: nothing to read and nothing to press while there is no list behind it.
            tabs: shimmers(status("Loading tabs")),
            pressable: document.querySelectorAll('button[aria-label^="Where it runs"]').length,
            word: document.body.textContent.includes("Loading tabs…"),
            // It waits as the same animation the model pill is waiting with, right beside it.
            models: shimmers(status("Loading models")),
        };
    });
    await expect.poll(waiting).toEqual({ tabs: true, pressable: 0, word: false, models: true });

    const wait = page.getByRole("status", { name: "Loading tabs" });
    const pill = page.getByRole("button", { name: /^Where it runs/ });
    await expect(pill).toBeVisible();
    await expect(wait).toHaveCount(0);
    await expect(pill).toHaveClass(/tp-pill-in/);
    await page.close();
});

test("tabs the runtime could not list are counted in a warning at the top of the list, with where to allow them", async () => {
    const { page, errors } = await open(DESKTOP);
    await page.evaluate(() => { globalThis.__chatFake.tabsWithheld = 7; });
    const pill = page.getByRole("button", { name: /^Where it runs/ });
    await pill.click();   // opening asks for the list again, which now reports them
    const list = page.getByRole("listbox", { name: "Where it runs" });
    const warn = list.getByRole("note");
    await expect(warn).toContainText("7 open tabs are not listed: the extension may only read the sites you allowed it.");
    // This device cannot grant for that runtime (the web build has no extension), so it says where it is allowed.
    await expect(warn).toContainText("Allowed in that browser's extension settings");
    await expect(warn.getByRole("button")).toHaveCount(0);
    // It is about the whole list: filtering hides it, and the listed tabs are all still there.
    await expect(list.getByRole("option")).toHaveCount(8);
    await list.getByRole("searchbox", { name: "Filter tabs" }).fill("cart");
    await expect(warn).toHaveCount(0);
    await list.getByRole("searchbox", { name: "Filter tabs" }).fill("");
    // One is said as one; none says nothing.
    await page.evaluate(() => { globalThis.__chatFake.tabsWithheld = 1; });
    await page.keyboard.press("Escape");
    await pill.click();
    await expect(warn).toContainText("1 open tab is not listed");
    await page.evaluate(() => { globalThis.__chatFake.tabsWithheld = 0; });
    await page.keyboard.press("Escape");
    await pill.click();
    await expect(list.getByRole("option").first()).toBeVisible();
    await expect(warn).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

test("this page's theme: chosen from the gear, applied at once, kept per device, and the same choice in Settings", async () => {
    const page = await browser.newPage({ viewport: DESKTOP, colorScheme: "dark" });
    await page.goto(server.url);
    await page.locator(".chat").waitFor();
    const theme = () => page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    expect(await theme()).toBe("dark");   // the system's, as the extension's Auto means
    await page.locator(".chat-list-foot .chat-gear-btn").click();
    const menu = page.getByRole("menu", { name: "Page menu" });
    // The choices are in a flyout of their own, which is not drawn until its row opens it.
    await expect(page.getByRole("menuitemradio")).toHaveCount(0);
    await menu.getByRole("menuitem", { name: /Theme for this page/ }).click();
    const fly = page.getByRole("menu", { name: "Theme for this page" });
    // The extension is on Auto here, so following it would mean the same as System: no fourth choice.
    await expect(fly.getByRole("menuitemradio")).toHaveText(["System", "Light", "Dark"]);
    await expect(fly.getByRole("menuitemradio", { name: "System" })).toHaveAttribute("aria-checked", "true");
    await fly.getByRole("menuitemradio", { name: "Light" }).click();
    expect(await theme()).toBe("light");
    // Picking closes the flyout and leaves the menu, whose row now names the choice.
    await expect(page.getByRole("menuitemradio")).toHaveCount(0);
    await expect(menu.getByRole("menuitem", { name: /Theme for this page/ })).toContainText("Light");
    await page.reload();
    await page.locator(".chat").waitFor();
    expect(await theme()).toBe("light");
    await page.locator(".chat-list-foot .chat-gear-btn").click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    const seg = page.getByRole("radiogroup", { name: "Theme" });
    await expect(seg.getByRole("radio", { name: "Light" })).toHaveAttribute("aria-checked", "true");
    await seg.getByRole("radio", { name: "System" }).click();
    expect(await theme()).toBe("dark");
    await page.close();
});

test("closing a step eases to a stop: nothing under it snaps once the body has gone", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(WAITING)}`);
    const step = page.locator(".astep.tool", { hasText: "exec" }).first();
    await step.waitFor();
    if (!/\bopen\b/.test(await step.getAttribute("class"))) { await step.locator(".astep-head").click(); await page.waitForTimeout(400); }
    // What sits under the step, frame by frame through the close. The body kept 16px of padding at `height: 0`, and the
    // step kept its open margins until the body unmounted, so the last frame jumped ~22px after an easing that had
    // slowed to 3px a frame.
    const ys = await step.evaluate(async (el) => {
        const next = el.nextElementSibling || el.parentElement.nextElementSibling;
        const out = [];
        el.querySelector(".astep-head").click();
        const t0 = performance.now();
        while (performance.now() - t0 < 450) { await new Promise(requestAnimationFrame); out.push(next.getBoundingClientRect().top); }
        return out;
    });
    const moves = ys.slice(1).map((y, i) => y - ys[i]).filter((d) => Math.abs(d) > 0.05);
    expect(moves.length, "it animated over several frames").toBeGreaterThan(4);
    const biggest = Math.max(...moves.map(Math.abs));
    expect(Math.abs(moves.at(-1)), `the last frame's move (${moves.map((d) => d.toFixed(1)).join(" ")})`).toBeLessThan(Math.max(4, biggest * 0.25));
    await expect(step).not.toHaveClass(/\bopen\b/);
    expect(errors).toEqual([]);
});

/** Settings → Devices, opened fresh (the panel reads the membership when it mounts). */
async function openDevices(page) {
    if (!(await page.getByRole("tab", { name: "Devices" }).count())) {
        await page.locator(".chat-list-foot .chat-gear-btn").click();
        await page.getByRole("menuitem", { name: "Settings" }).click();
    } else {
        await page.getByRole("tab", { name: "This page" }).click();
    }
    await page.getByRole("tab", { name: "Devices" }).click();
}

test("pairing a device: find it by its code, compare fingerprints, grant only what this device holds", async () => {
    const { page, errors } = await open(DESKTOP);
    // A label is the offering device's own word: markup in it is text, never HTML.
    await page.evaluate(() => globalThis.__pairFake.addOffer("HACK 0001", { label: "<img src=x onerror=window.__owned=1>", role: "client", fingerprint: "0000aaaa1111" }));
    await openDevices(page);
    await expect(page.locator(".pair-card").first()).toContainText("“Shane's phone”");
    await page.getByRole("button", { name: "Pair a device" }).click();

    // A code nobody is waiting under says so, rather than failing in general words.
    await page.getByLabel("Its code").fill("ZZZZ 9999");
    await page.getByRole("button", { name: "Find it" }).click();
    await expect(page.getByRole("alert")).toContainText("No device is waiting under that code");

    // Typed any old way: lower case, a hyphen.
    await page.getByLabel("Its code").fill("7k3m-q9xd");
    await page.getByRole("button", { name: "Find it" }).click();
    await expect(page.locator(".pair-h").first()).toHaveText("“Kitchen tablet” wants to join as a device");
    await expect(page.locator(".pair-fp")).toHaveText("a41c 9e07 d3b2");
    // This phone passes on only what it holds (view, drive, screen): no approve, no desktop, no install on offer.
    const boxes = page.locator(".pair-grant .pair-check");
    await expect(boxes).toHaveText([/See sessions/, /Start and steer/, /See its screen/]);
    await expect(page.getByRole("checkbox", { name: /See sessions/ })).toBeChecked();
    await expect(page.getByRole("checkbox", { name: /See its screen/ })).not.toBeChecked();
    await page.getByRole("checkbox", { name: /See its screen/ }).check();
    // The confirm is the answer to the question on screen, not an OK.
    await page.getByRole("button", { name: "They match: pair it" }).click();
    await expect(page.locator(".pair-h").first()).toHaveText("Paired");
    expect(await page.evaluate(() => globalThis.__pairFake.confirmed.map((c) => [c.label, c.grant.scopes.join(",")])))
        .toEqual([["Kitchen tablet", "view,drive,screen"]]);

    // "They don't match" pairs nothing and says why that matters.
    await page.getByRole("button", { name: "Pair another" }).click();
    await page.getByLabel("Its code").fill("HACK0001");
    await page.getByRole("button", { name: "Find it" }).click();
    await expect(page.locator(".pair-h").first()).toContainText("<img src=x onerror=window.__owned=1>");
    expect(await page.evaluate(() => globalThis.__owned)).toBeUndefined();
    await page.getByRole("button", { name: "They don't match" }).click();
    await expect(page.locator(".pair-h").first()).toHaveText("Nothing was paired");
    expect(await page.evaluate(() => globalThis.__pairFake.confirmed.length)).toBe(1);
    expect(errors).toEqual([]);
});

test("pairing a device: a named grant is one tap, and ticking a box by hand becomes Custom", async () => {
    // The question a person can actually answer while holding a phone is how much they trust the thing, not six
    // independent switches. The switches stay underneath; which profile is selected is DERIVED from them, so the two
    // cannot disagree.
    const { page, errors } = await open(DESKTOP);
    await openDevices(page);
    await page.getByRole("button", { name: "Pair a device" }).click();
    await page.getByLabel("Its code").fill("7K3M Q9XD");
    await page.getByRole("button", { name: "Find it" }).click();

    // This phone may pass on view, drive and screen, so both profiles it can grant in FULL are offered. There is no
    // row for one it could not complete: the hub would refuse that, as an error about a certificate, long after the tap.
    await expect(page.locator(".pair-profile")).toHaveText([/Watch only/, /Use it/]);
    await expect(page.locator(".pair-profile.on")).toHaveText(/Use it/, "the default grant is view + drive, which is Use it");

    await page.getByRole("radio", { name: /Watch only/ }).click();
    await expect(page.getByRole("checkbox", { name: /See sessions/ })).toBeChecked();
    await expect(page.getByRole("checkbox", { name: /Start and steer/ })).not.toBeChecked();

    // A box ticked by hand is no longer any named grant, and the row says so instead of staying on a stale name.
    await page.getByRole("checkbox", { name: /See its screen/ }).check();
    await expect(page.locator(".pair-profile.on")).toHaveText(/Custom/);
    await expect(page.locator(".pair-profile.custom")).toBeVisible();

    await page.getByRole("button", { name: "They match: pair it" }).click();
    await expect(page.locator(".pair-h").first()).toHaveText("Paired");
    expect(await page.evaluate(() => globalThis.__pairFake.confirmed.map((c) => c.grant.scopes.join(","))))
        .toEqual(["view,screen"]);
    // A profile names scopes and nothing else: pairing rights are their own question and revoking is not a choice.
    expect(await page.evaluate(() => globalThis.__pairFake.confirmed.map((c) => [c.grant.mayPair, c.grant.mayRevoke])))
        .toEqual([[false, false]]);
    expect(errors).toEqual([]);
});

test("joining an account: the code and this device's fingerprint, then the account once the other side confirms", async () => {
    const { page, errors } = await open(DESKTOP);
    await page.evaluate(() => globalThis.__pairFake.setMembership(null));
    await openDevices(page);
    await expect(page.locator(".pair-h").first()).toHaveText("This device is in no account");
    // Creating says where the root would live and what losing it costs, before anyone relies on it.
    await page.getByRole("button", { name: "Create an account" }).click();
    const warn = page.getByRole("note");
    await expect(warn).toContainText("The root key is kept only in this site's data in this browser.");
    await expect(warn).toContainText("nothing can be paired or renewed");
    await page.getByRole("button", { name: "Back" }).click();
    await page.getByRole("button", { name: "Join an account" }).click();
    await page.getByRole("button", { name: "Get a code" }).click();
    await expect(page.locator(".pair-code")).toHaveText("7K3M Q9XD");
    await expect(page.locator(".pair-fp")).toHaveText("3f9a 0c21 b7e4");
    // The QR carries the offer's text: what is drawn is exactly what the encoder makes of it, module for module.
    const qr = page.getByRole("img", { name: /Pairing QR code/ });
    await expect(qr).toBeVisible();
    const { encode } = await import("uqr");
    const want = encode(`WMLPAIR:1:7K3MQ9XD:3F9A0C21B7E4${"0".repeat(52)}`, { ecc: "M", border: 2 }).data.flat().filter(Boolean).length;
    expect(Number(await qr.getAttribute("data-modules"))).toBe(want);
    // …and it SCANS: where the browser has a barcode reader (macOS, Android; not Linux CI), the drawing decodes to it.
    const scanned = await page.evaluate(async () => {
        if (!("BarcodeDetector" in window)) return null;
        const img = new Image();
        img.src = "data:image/svg+xml;utf8," + encodeURIComponent(new XMLSerializer().serializeToString(document.querySelector(".pair-qr")));
        await img.decode();
        const c = document.createElement("canvas");
        c.width = c.height = 400;
        c.getContext("2d").drawImage(img, 0, 0, 400, 400);
        return (await new BarcodeDetector({ formats: ["qr_code"] }).detect(c)).map((g) => g.rawValue);
    });
    if (scanned) expect(scanned).toEqual([`WMLPAIR:1:7K3MQ9XD:3F9A0C21B7E4${"0".repeat(52)}`]);
    await expect(page.getByRole("status")).toContainText(/works for [0-9]:[0-5][0-9]/);

    // The hub gave up on it: said with what to do, and the form is back for another go.
    await page.evaluate(() => globalThis.__pairFake.fail("timed-out"));
    await expect(page.getByRole("alert")).toContainText("Nobody answered the code in time");
    // Cancelling withdraws the offer: nothing is left answerable under the code.
    await page.getByRole("button", { name: "Get a code" }).click();
    await expect(page.locator(".pair-code")).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    expect(await page.evaluate(() => globalThis.__pairFake.waiting)).toBeNull();

    // And answered from the other side: this device is in the account, as what it chose to be called.
    await page.getByRole("button", { name: "Join an account" }).click();
    await page.getByLabel("Call this device").fill("Kitchen tablet");
    await page.getByRole("button", { name: "Get a code" }).click();
    await expect(page.locator(".pair-code")).toBeVisible();
    await page.evaluate(() => globalThis.__pairFake.answer());
    await expect(page.locator(".pair-h").first()).toHaveText("“Kitchen tablet”, a device");
    await expect(page.getByRole("button", { name: "Pair a device" })).toHaveCount(0);
    await expect(page.locator(".pair-card").first()).toContainText("Pair new devices on the one that holds the account's root");
    expect(errors).toEqual([]);
});

test("the devices on the account: which is this one, when each was seen, and removing one only after saying what it costs", async () => {
    const { page, errors } = await open(DESKTOP);
    await openDevices(page);
    const list = page.getByRole("region", { name: "Devices on this account" });
    const rows = list.locator(".pair-dev");
    await expect(rows).toHaveCount(4);
    const row = (name) => rows.filter({ hasText: name });
    // The one in your hand says so, and cannot be removed from here.
    await expect(row("Shane's phone").locator(".pair-dev-self")).toHaveText("This device");
    await expect(row("Shane's phone").getByRole("button", { name: "Remove…" })).toHaveCount(0);
    // Last seen is on every row; what each may do is in words.
    await expect(row("Kitchen tablet").locator(".pair-dev-seen")).toContainText("Seen");
    await expect(row("Kitchen tablet")).toContainText("See sessions");
    await expect(row("Work laptop")).toContainText("No scopes: it drives nothing");
    await expect(row("Work laptop")).toContainText("Can pair other devices");
    await expect(row("Work laptop")).toContainText("Signs revocations for this account");
    // A certificate's end is when it needs renewing; a lapsed one says to pair again.
    await expect(row("Kitchen tablet")).toContainText(/needs renewing within \d+ days/);
    await expect(row("Old phone")).toContainText("expired: pair it again");
    await expect(list).toContainText("A device stays until it is removed");

    // The revocation signer: the cost first, and a button that says it is going ahead anyway.
    await row("Work laptop").getByRole("button", { name: "Remove…" }).click();
    await expect(row("Work laptop")).toContainText("unable to remove ANY device");
    await row("Work laptop").getByRole("button", { name: "Keep it" }).click();
    await expect(rows).toHaveCount(4);

    // An ordinary device: one confirmation, then it is gone and the list says so.
    await row("Kitchen tablet").getByRole("button", { name: "Remove…" }).click();
    await row("Kitchen tablet").getByRole("button", { name: "Remove it" }).click();
    await expect(rows).toHaveCount(3);
    await expect(list.getByRole("status")).toContainText("“Kitchen tablet” was removed");

    // The connection history is folded until asked for, newest first.
    const history = page.locator(".pair-history");
    await expect(history.locator(".pair-log")).toHaveCount(0);
    await history.locator("summary").click();
    await expect(history.locator(".pair-log li").first()).toContainText("revoked");
    expect(errors).toEqual([]);
});

test("opening the page at an address writes no history: the hash is never wiped and pushed back", async () => {
    const page = await browser.newPage({ viewport: DESKTOP });
    await page.addInitScript(() => {
        globalThis.__historyWrites = [];
        for (const f of ["pushState", "replaceState"]) { const o = history[f].bind(history); history[f] = (a, b, u) => { globalThis.__historyWrites.push(`${f} ${u}`); return o(a, b, u); }; }
    });
    for (const hash of [`#/s/${encodeURIComponent(CHAT)}`, "#/settings/devices", "#/search"]) {
        await page.goto(`${server.url}${hash}`);
        await expect(page.locator(".chat")).toBeVisible();
        await page.waitForTimeout(300);
        expect(await page.evaluate(() => globalThis.__historyWrites), hash).toEqual([]);
        expect(new URL(page.url()).hash).toBe(hash);
    }
    await page.close();
});

test("addresses: a link opens a view and its tab, the address follows what is on screen, and back undoes a step", async () => {
    // A path, as someone would type or paste it; the server sends it to its hash, where the page routes.
    const page = await browser.newPage({ viewport: DESKTOP });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${server.url}settings/devices`);
    await expect(page).toHaveURL(/#\/settings\/devices$/);
    await expect(page.getByRole("tab", { name: "Devices" })).toHaveAttribute("aria-selected", "true");

    // Another tab rewrites the address in place: back does not step through tabs.
    await page.getByRole("tab", { name: "Runtimes" }).click();
    await expect(page).toHaveURL(/#\/settings\/runtimes$/);

    // Closing Settings and opening it again from the gear: back from there closes it.
    await page.getByRole("button", { name: "Close settings" }).click();
    await expect(page).not.toHaveURL(/#\/settings/);
    await page.locator(".chat-list-foot .chat-gear-btn").click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    await expect(page).toHaveURL(/#\/settings\//);
    await page.goBack();
    await expect(page.getByRole("tablist", { name: "Settings" })).toHaveCount(0);

    // BACK, THEN A LINK, faster than a render: the address the link set must stand. The writer used to mirror the
    // state back's `hashchange` had just read over the newer address, so `#/search` came up as the list (CI's slower
    // runners lost this every time). A throttled CPU widens the gap between the render and its effect the same way.
    await page.locator(".chat-list-foot .chat-gear-btn").click();
    await page.getByRole("menuitem", { name: "Settings" }).click();
    await expect(page).toHaveURL(/#\/settings\//);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 20 });
    // The link lands as soon as back has (in back's own `hashchange`, after the router's reader has run), before
    // the render that reading scheduled has reached its effect.
    await page.evaluate(() => { addEventListener("hashchange", () => { queueMicrotask(() => { location.hash = "#/search"; }); }, { once: true }); history.back(); });
    await expect(page.getByRole("main", { name: /Search/ })).toBeVisible();
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    await expect(page).toHaveURL(/#\/search$/);

    // The other views have addresses too, and a reload keeps the one you are on.
    await page.goto(`${server.url}#/search`);
    await expect(page.getByRole("main", { name: /Search/ })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("main", { name: /Search/ })).toBeVisible();
    expect(errors).toEqual([]);
    await page.close();
});

test("the phone app's start page is the standalone client, not the demo @mobile", async () => {
    // `dist-app/index.html` is the standalone client, served as a site of its own. The demo world
    // (window.__chatFake) must never be what it opens.
    const { serveStatic } = await import("./static-server.mjs");
    const app = await serveStatic("dist-app");
    const page = await browser.newPage({ viewport: PHONE });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    try {
        await page.goto(app.url);
        await expect(page.locator(".pair-h").first()).toHaveText("This device is in no account");
        await expect(page.getByRole("button", { name: "Create an account" })).toBeVisible();
        expect(await page.evaluate(() => typeof globalThis.__chatFake)).toBe("undefined");
        expect(errors).toEqual([]);
    } finally {
        await page.close();
        await app.close();
    }
});

test("a waiting count is the accent in the calm view and the warning yellow outside it @mobile", async () => {
    // Something waiting on you is the app ASKING, not a warning that something went wrong, so in the reading view it
    // is the accent — the colour the phone app draws the same state in. The busy developer view keeps the yellow,
    // where it sits among the other machinery and a second accent would say nothing. It is the same at either
    // pointer size: the touch-only cyan existed because yellow read as an alarm in a phone's frame, which is not a
    // problem the accent has.
    const notice = async (opts) => {
        const ctx = await browser.newContext({ viewport: PHONE, ...opts });
        const page = await ctx.newPage();
        await page.goto(server.url);
        const v = await page.evaluate(() => {
            const mk = (host) => getComputedStyle(host.appendChild(Object.assign(document.createElement("span"), { className: "chat-appr-badge" }))).backgroundColor;
            return { calm: mk(document.querySelector(".chat.calm")), plain: mk(document.body) };
        });
        await ctx.close();
        return v;
    };
    const touch = { hasTouch: true, isMobile: true };
    expect(await notice({ colorScheme: "dark" })).toEqual({ calm: "rgb(99, 102, 241)", plain: "rgb(234, 179, 8)" });
    expect(await notice({ colorScheme: "dark", ...touch })).toEqual({ calm: "rgb(99, 102, 241)", plain: "rgb(234, 179, 8)" });
    expect(await notice({ colorScheme: "light" })).toEqual({ calm: "rgb(99, 102, 241)", plain: "rgb(202, 138, 4)" });
});

test("phone (touch): the tab picker opens without raising the keyboard, and stays open when the keyboard comes @mobile", async () => {
    // A touch phone, not a narrow desktop: a coarse pointer, touch input, and the keyboard as a window resize.
    const ctx = await browser.newContext({ viewport: PHONE, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    try {
        await page.goto(server.url);
        await page.locator(".chat").waitFor();
        await page.locator(".chat-start").tap();
        const pill = page.getByRole("button", { name: /^Where it runs/ });
        await pill.tap();
        const list = page.getByRole("listbox", { name: "Where it runs" });
        await expect(list).toBeVisible();
        // Nothing asked to type yet, so the filter does not have focus (which is what raises a phone's keyboard).
        expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe("INPUT");
        // Tapping the filter raises the keyboard, which reaches the page as a shorter window. The list used to close
        // on any resize, so on Android it opened, the keyboard came up, and both were gone. Now it re-fits.
        await list.locator("input").tap();
        await page.setViewportSize({ width: PHONE.width, height: 480 });
        await page.waitForTimeout(200);
        await expect(list).toBeVisible();
        await page.keyboard.type("docs");
        await expect(list.getByRole("option", { name: /Tables/ })).toBeVisible();
        const box = await list.boundingBox();
        expect(box.y + box.height, "the list fits the window the keyboard left").toBeLessThanOrEqual(480);
        expect(errors).toEqual([]);
    } finally { await ctx.close(); }
});

// THE MODEL'S OWN ACCOUNT OF A CALL — the reserved `title` argument — and WHERE it is allowed to be drawn. It is
// in the tool name's tip everywhere, and inline in the reading view in two places: inside an OPEN group, because
// expanding a folded run is the gesture that means "I am investigating what happened", and on a row no group holds,
// where nothing else says what the call was for. In the busy view the row already carries the value the call returned.
test("a call's own title: in the tip always, inline in the reading view on a lone row and inside an open group", async () => {
    const { page, errors } = await open(DESKTOP, "", ORDINARY_FOLD);
    await page.evaluate(() => {
        const key = "laptop:5e6f7a80", hash = "5e6f7a80", now = Date.now();
        for (let i = 0; i < 4; i++) {
            globalThis.__chatFake.emit(key, {
                kind: "agent-step", id: `${hash}-t${i}`, ts: now + i, save: true, session: { hash, turn: 0 },
                step: 60 + i, seq: 600 + i, tool: "exec", toolMs: 90,
                arguments: { js: `${i}`, title: `Read fare ${i}` }, result: `${i}`,
            });
        }
        // …and one call of another tool, which no group holds.
        globalThis.__chatFake.emit(key, {
            kind: "agent-step", id: `${hash}-lone`, ts: now + 9, save: true, session: { hash, turn: 0 },
            step: 70, seq: 700, tool: "fetch_url", toolMs: 90,
            arguments: { url: "https://example.com/fares", title: "Open the fares page" }, result: "ok",
        });
    });
    await page.goto(`${server.url}#s=laptop%3A5e6f7a80`);
    const streak = page.locator(".astreak").filter({ hasText: "exec" }).first();
    await expect(streak).toBeVisible();

    // FOLDED: nothing inline for the group's rows (they are not even drawn); the row no group holds says its own.
    await expect(streak.locator(".astep-said")).toHaveCount(0);
    await expect(page.locator('[data-astep-seq="700"] .astep-said')).toHaveText("“Open the fares page”", { useInnerText: true });

    await streak.locator(".astreak-head").click();
    const said = page.locator('[data-astep-seq="601"] .astep-said');
    await expect(said).toBeVisible();
    await expect(said).toHaveText("“Read fare 1”", { useInnerText: true });

    // It is in the TIP too, under the tool's own description, so it is readable without opening anything.
    await expect(page.locator('[data-astep-seq="601"] .astep-head .tt-said')).toHaveText("“Read fare 1”");

    // THE BUSY VIEW NEVER DRAWS IT INLINE. A collapsed row there carries the value the call RETURNED, which is
    // what a developer is reading; a model's claim about itself is not that.
    await reading(page);
    await calmRow(page).click();
    await expect(page.locator('[data-astep-seq="601"]')).toBeVisible();   // the row is back, unfolded
    await expect(page.locator('[data-astep-seq="601"] .astep-said')).toBeHidden();
    await expect(page.locator('[data-astep-seq="700"] .astep-said')).toBeHidden();
    expect(errors).toEqual([]);
    await page.close();
});

// A TIP A FINGER CAN READ. The jsdom test (tooltip-layer) owns the rule; what is here is that a real browser
// reports `pointerType: "touch"` for a tap, which is the single fact the rule turns on and the one thing no unit
// test can establish. Without it every tip on a phone flashes and goes, and its prose is unreachable.
test("phone (touch): tapping a step's dot opens its tip, and the tap still opens the step @mobile", async () => {
    const ctx = await browser.newContext({ viewport: PHONE, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    try {
        await page.goto(`${server.url}#/s/${encodeURIComponent(WAITING)}`);
        const step = page.locator(".astep.tool").first();
        await expect(step).toBeVisible();
        await expect(page.locator(".tt-layer")).toBeHidden();

        // PROBE (flaky: the tip never opens). "The tap missed a row that had moved under it" and "the tip opened and
        // something took it down" look identical a screenshot later, and the rule's last pointer (#2098) is one fact
        // short in both: it says the rule saw a touch, not whether the finger was on the dot or the row had shifted,
        // and nothing at all about a tip that came up and went. Recorded around the tap, dumped only when the
        // assertion fails.
        await page.evaluate(() => {
            const out = [];
            const at = () => {
                const r = document.querySelector(".astep.tool .astep-head .dot")?.getBoundingClientRect();
                return r ? [r.left, r.top, r.width, r.height].map(Math.round) : null;
            };
            const log = (ev, extra = {}) => out.push({ t: Math.round(performance.now()), ev, ...extra, box: at(), rows: document.querySelectorAll(".astep").length });
            window.__ttProbe = out;
            document.addEventListener("pointerdown", (e) => log("pointerdown", {
                type: e.pointerType,
                target: e.target?.getAttribute?.("class") ?? "",
                inTip: !!e.target?.closest?.(".tt"),
                xy: [Math.round(e.clientX), Math.round(e.clientY)],
                hit: (() => { const h = document.elementFromPoint(e.clientX, e.clientY); return h ? `${h.tagName.toLowerCase()}.${h.getAttribute("class") ?? ""}` : null; })(),
            }), true);
            document.addEventListener("scroll", (e) => log("scroll", {
                on: e.target === document ? "document" : (e.target.getAttribute?.("class") ?? e.target.nodeName),
                top: Math.round(e.target.scrollTop ?? -1),
            }), true);
            window.addEventListener("blur", () => log("blur"));
            new MutationObserver((ms) => {
                for (const m of ms) if (m.target.classList?.contains("tt-layer")) log("layer", { hidden: m.target.hidden, text: (m.target.textContent ?? "").slice(0, 40) });
            }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
            log("install");
            // The box every 50 ms, so a row that MOVES with no event to say so (a layout change, not a scroll) is in
            // the timeline rather than inferred from a tap that landed somewhere else.
            const tick = setInterval(() => log("box"), 50);
            setTimeout(() => clearInterval(tick), 3000);
        });
        await step.locator(".astep-head .dot").first().tap();
        const tip = page.locator(".tt-layer");
        // INSTRUMENT (flaky: the tip stays hidden): a failure carries the last pointer the tip rule saw.
        try {
            await expect(tip).toBeVisible();
        } catch (e) {
            const seen = await page.evaluate(() => ({
                last: window.__ttLastPointer ?? "the rule never ran",
                probe: window.__ttProbe ?? [],
                open: [...document.querySelectorAll(".astep.open")].map((s) => s.getAttribute("data-astep-seq")),
                layer: (() => { const l = document.querySelector(".tt-layer"); return l ? { hidden: l.hidden, text: l.textContent } : "no layer"; })(),
            }));
            throw new Error(`${e.message}\n the tip rule's last pointer: ${JSON.stringify(seen)}`);
        }
        await expect(tip).toContainText("Completed successfully");
        // AND IT IS STILL THERE A MOMENT LATER. This assertion is the whole reason the test is not a lie: the tap
        // that opens a tip is very often the same tap that SCROLLS — it opens the step, the transcript grows, its
        // stick-to-bottom scrolls, and a tip that hides on scroll was gone inside a hundred milliseconds. The
        // first `toBeVisible` polls, so it caught the tip before that and passed over a broken feature. A demo
        // found it, by looking a beat later than the test did.
        await page.waitForTimeout(500);
        await expect(tip).toBeVisible();
        // The figures the dot was given: when it happened and how long the TOOL took.
        await expect(tip.locator(".dot-when")).toContainText(/\d\d:\d\d:\d\d/);
        // AND THE TAP WAS NOT STOLEN — trading what someone meant to do for a tooltip they did not ask for would
        // be the wrong way to make this reachable.
        await expect(step).toHaveClass(/\bopen\b/);

        // The next tap anywhere puts it away, which is the gesture people already use.
        await page.locator(".chat-transcript").tap({ position: { x: 5, y: 5 } });
        await expect(tip).toBeHidden();
        expect(errors).toEqual([]);
    } finally { await ctx.close(); }
});

// NO POPUP IS CUT OFF, by the window OR by whatever clips it. This is a different failure from "off the screen",
// which the touch probe below already measures, and it is the quieter one: the gear's menu rises inside
// `.chat-list`, which sets `overflow: hidden` because the pane slides out from under the page — so a menu that
// outgrows the column is not merely untidy, its right-hand side is GONE, and that is the side a toggle's tick is
// on. It was found by a row whose gloss made the menu wider than the list, not by anything the menu itself did,
// which is why the check is general: any row added anywhere can cause it, in a place nobody was looking.
const popupCutoffs = (page) => page.evaluate(async () => {
    // Measured at rest: every menu here pops with a scale, and a menu mid-pop is smaller than the one that lands.
    await Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {})));
    const out = [], round = (n) => Math.round(n);
    for (const pop of document.querySelectorAll('[role=menu], .chat-menu, .chat-dialog')) {
        const r = pop.getBoundingClientRect();
        if (!r.width || !r.height || getComputedStyle(pop).visibility === "hidden") continue;
        const name = (pop.getAttribute("aria-label") || pop.className || "popup").trim().slice(0, 40);
        if (r.left < -1 || r.right > innerWidth + 1 || r.top < -1 || r.bottom > innerHeight + 1)
            out.push(`off the window: "${name}" at ${round(r.left)}..${round(r.right)} x ${round(r.top)}..${round(r.bottom)} in ${innerWidth}x${innerHeight}`);
        // A `fixed` popup is laid out against the window and is NOT clipped by an ancestor's overflow, so walking
        // them would report a cut that does not happen. (Strictly a transformed ancestor would make one a
        // containing block again; nothing here does, and a false NEGATIVE is the safe direction for a guard.)
        if (getComputedStyle(pop).position === "fixed") continue;
        for (let el = pop.parentElement; el; el = el.parentElement) {
            const cs = getComputedStyle(el);
            if (!/hidden|clip|auto|scroll/.test(cs.overflowX + " " + cs.overflowY)) continue;
            const b = el.getBoundingClientRect();
            if (r.right > b.right + 1 || r.left < b.left - 1 || r.bottom > b.bottom + 1 || r.top < b.top - 1)
                out.push(`"${name}" is cut off by .${String(el.className).split(" ")[0]} (${round(r.left)}..${round(r.right)} outside ${round(b.left)}..${round(b.right)})`);
        }
    }
    return out;
});

test("no menu is cut off — by the window or by the column it opens in", async () => {
    for (const viewport of [DESKTOP, PHONE]) {
        const page = await browser.newPage({ viewport, ...(viewport === PHONE ? { hasTouch: true, isMobile: true } : {}) });
        const errors = [];
        page.on("pageerror", (e) => errors.push(e.message));
        const where = viewport === PHONE ? "phone" : "desktop";
        try {
            // The PAGE's menu, from the list and from a session — on a wide screen it rises from the list's foot
            // and on a phone it drops from the list's header, which are two different sets of edges to be cut by.
            for (const hash of ["", `#/s/${encodeURIComponent(WAITING)}`]) {
                await page.goto(server.url + hash);
                await page.locator(".chat").waitFor();
                if (hash && viewport === PHONE) continue;   // the list (and its gear) is not on screen beside a session here
                await page.locator(".chat-gear-btn").first().click();
                await expect(page.locator(".chat-gear-menu")).toBeVisible();
                expect(await popupCutoffs(page), `${where}, the gear's menu on ${hash || "the list"}`).toEqual([]);
                // …and with its longest row open, which is where a sub-list can reach past the column.
                await page.getByRole("menuitem", { name: /Theme for this page/ }).click();
                expect(await popupCutoffs(page), `${where}, the gear's menu with Theme open`).toEqual([]);
                // The first Escape closes the flyout and the second the menu (the next `goto` only changes the hash).
                await page.keyboard.press("Escape");
                await page.keyboard.press("Escape");
                await expect(page.locator(".chat-gear-menu")).toBeHidden();
            }
            // A SESSION ROW's own menu, which opens against the list's right edge rather than rising from its foot.
            await page.goto(server.url);
            await page.locator(".chat-row").first().hover();
            const rowMenu = page.locator(".chat-row-wrap .hbtn, .chat-row-more").first();
            if (await rowMenu.count()) {
                await rowMenu.click();
                expect(await popupCutoffs(page), `${where}, a session row's menu`).toEqual([]);
            }
            expect(errors).toEqual([]);
        } finally {
            await page.close();
        }
    }
});

test("phone (touch): no view scrolls sideways, and everything a finger taps is at least 40px @mobile", async () => {
    // Measured, not eyeballed: every button, tab, option and menu row on every view, on a touch phone. Text fields and
    // links inside a sentence are exempt (a finger taps INTO a field; a link's target is its line). What this caught
    // the day it was written: 22px icon buttons in the headers and rows, 30px runtime headings, a 23px "Dismiss".
    const ctx = await browser.newContext({ viewport: PHONE, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const probe = () => page.evaluate(async () => {
        // Measured at rest: the list's rows slide in from the left as the page opens, and a row mid-slide is not a row
        // off the screen.
        // (Finite ones only: a loading shimmer runs forever.)
        await Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {})));
        const W = innerWidth, out = [];
        if (document.documentElement.scrollWidth > W + 1) out.push(`the page scrolls sideways (${document.documentElement.scrollWidth}px)`);
        const name = (e) => (e.getAttribute("aria-label") || e.textContent || e.className).trim().replace(/\s+/g, " ").slice(0, 40);
        for (const e of document.querySelectorAll("button, [role=button], [role=tab], [role=radio], [role=option], [role=menuitem], [role=menuitemradio], [role=menuitemcheckbox], summary")) {
            const r = e.getBoundingClientRect();
            if (!r.width || !r.height || getComputedStyle(e).visibility === "hidden" || e.closest("[inert],[aria-hidden=true]")) continue;
            // Sideways, anything; above or below, only what floats (a menu, a list): a page's content scrolls to it.
            const floats = e.closest("[role=menu], .chat-menu, .tp-pop");
            // For what floats, the POPUP must be on the screen; its rows may scroll inside it.
            const fr = floats?.getBoundingClientRect();
            if (r.right > W + 1 || r.left < -1 || (fr && (fr.top < -1 || fr.bottom > innerHeight + 1))) out.push(`off the screen: "${name(e)}"`);
            // A chip inside a line of text takes the finger with a hidden area around it (`::after`), so measure that.
            if (e.hasAttribute("data-inline-target")) {
                const a = getComputedStyle(e, "::after");
                const grow = (v) => -parseFloat(v) || 0;
                if (Math.min(r.width + grow(a.left) + grow(a.right), r.height + grow(a.top) + grow(a.bottom)) < 40) out.push(`${Math.round(r.width)}x${Math.round(r.height)} with no larger area: "${name(e)}"`);
                continue;
            }
            // A round button is round: as wide as it is tall, not stretched across a column.
            if (e.classList.contains("hbtn") && Math.abs(r.width - r.height) > 2) out.push(`a round button drawn ${Math.round(r.width)}x${Math.round(r.height)}: "${name(e)}"`);
            if (Math.min(r.width, r.height) < 40) out.push(`${Math.round(r.width)}x${Math.round(r.height)}: "${name(e)}"`);
        }
        return out;
    });
    try {
        for (const hash of ["", "#/s/laptop%3A3f9a0c21", "#/s/laptop%3A7b21d4e8", "#/settings/page", "#/settings/runtimes", "#/settings/devices", "#/search", "#/attention"]) {
            await page.goto(server.url + hash);
            await page.locator(".chat").waitFor();
            await page.waitForTimeout(300);
            expect(await probe(), `view ${hash || "(the list)"}`).toEqual([]);
        }
        // The gear's menu on a phone: it rose from a gear at the TOP of the screen, off the screen entirely.
        await page.goto(server.url);
        await page.locator(".chat").waitFor();
        await page.locator(".chat-list .head .chat-gear-btn").tap();
        await expect(page.getByRole("menu", { name: "Page menu" })).toBeVisible();
        expect(await probe(), "the gear's menu, open").toEqual([]);
        await page.goto(server.url);
        await page.locator(".chat-start").tap();
        expect(await probe(), "the start page").toEqual([]);
        await page.getByRole("button", { name: /^Where it runs/ }).tap();
        expect(await probe(), "the start page with the tab picker open").toEqual([]);
        expect(errors).toEqual([]);
    } finally { await ctx.close(); }
});

test("a session's model is at the top of its page and switches it; a runtime or session that cannot says why", async () => {
    for (const vp of [PHONE, DESKTOP]) {
        const { page, errors } = await open(vp, `#s=${encodeURIComponent(CHAT)}`);
        const pill = () => page.getByRole("button", { name: /^Model: / });
        const list = page.getByRole("listbox", { name: "Model" });
        await expect(pill()).toBeVisible();

        // The laptop switches: the pill shows what the runtime's index now says.
        await pill().click();
        await list.getByRole("option", { name: "gemma3:27b" }).click();
        await expect(pill()).toHaveAccessibleName("Model: gemma3:27b");
        const sent = (await commands(page)).filter((c) => c.type === "session.model");
        expect(sent.map((c) => c.model)).toEqual(["gemma3:27b"]);

        // A session whose loop is in a page: the runtime refuses, and the list says whose the model is from then on.
        await page.evaluate(() => { globalThis.__chatFake.handlers["session.model"] = () => ({ ok: false, error: { code: "unsupported", message: "the page script owns this session's model" } }); });
        await pill().click();
        await list.getByRole("option", { name: "qwen3:32b" }).click();
        await expect(page.locator(".chat-notice.error")).toContainText("the page script owns");
        await pill().click();
        await expect(list.getByRole("note")).toContainText("belongs to the page script");
        await expect(list.getByRole("option").first()).toHaveAttribute("aria-disabled", "true");
        await page.keyboard.press("Escape");
        await expect(list).toBeHidden();

        // A runtime that cannot switch at all: the same list, disabled, saying so.
        await page.evaluate(() => globalThis.__chatFake.setRuntime("laptop", { capabilities: { chat: true, agent: true } }));
        await pill().click();
        await expect(list.getByRole("note")).toContainText("cannot switch a session's model");
        expect(errors, `at ${vp.width}px`).toEqual([]);
        await page.close();
    }
});

test("the start page's model: in the box's row when the page is wide, at the top of the screen on a phone @mobile", async () => {
    for (const [vp, where] of [[DESKTOP, ".chat-start-row"], [PHONE, ".chat-start-top"]]) {
        const { page, errors } = await open(vp);
        if (vp === PHONE) await page.locator(".chat-start").click();
        const pill = page.getByRole("button", { name: /^Model: / });
        await expect(pill).toBeVisible();
        expect(await pill.evaluate((e, sel) => !!e.closest(sel), where), `at ${vp.width}px it sits in ${where}`).toBe(true);
        expect(errors).toEqual([]);
        await page.close();
    }
});

/** A Y4M video of one QR code, for Chromium's fake camera: raw 4:2:0 frames, the code's modules drawn black on white. */
async function qrVideo(text) {
    const { encode } = await import("uqr");
    const { writeFileSync, mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const q = encode(text, { ecc: "M", border: 4 });
    const W = 480, H = 480, cell = Math.floor(W / q.size), off = Math.floor((W - cell * q.size) / 2);
    const y = Buffer.alloc(W * H, 255);
    q.data.forEach((row, r) => row.forEach((on, c) => {
        if (!on) return;
        for (let dy = 0; dy < cell; dy++) y.fill(0, (off + r * cell + dy) * W + off + c * cell, (off + r * cell + dy) * W + off + (c + 1) * cell);
    }));
    const uv = Buffer.alloc((W / 2) * (H / 2), 128);
    const frame = Buffer.concat([Buffer.from("FRAME\n"), y, uv, uv]);
    const file = path.join(mkdtempSync(path.join(tmpdir(), "qr-")), "qr.y4m");
    writeFileSync(file, Buffer.concat([Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`), ...Array(10).fill(frame)]));
    return file;
}

/** A page whose camera films `video`, on the web build, opened at Settings → Devices → Pair a device. */
async function pairWithCamera(video, { noNativeReader = false } = {}) {
    const b = await chromium.launch({ channel: "chromium", args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-video-capture=${video}`] });
    const ctx = await b.newContext({ viewport: PHONE, permissions: ["camera"] });
    // WebKit has no BarcodeDetector, so an iPhone reads with jsQR: take the browser's reader away to read the same way.
    if (noNativeReader) await ctx.addInitScript(() => { delete globalThis.BarcodeDetector; });
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${server.url}#/settings/devices`);
    await page.getByRole("button", { name: "Pair a device" }).click();
    return { b, page, errors };
}

test("scanning the new device's QR code: a match needs no comparing, a code naming other keys is refused @mobile", async () => {
    // The right code: the demo's waiting tablet, with its fingerprint in full.
    const good = await pairWithCamera(await qrVideo(`WMLPAIR:1:7K3MQ9XD:A41C9E07D3B2${"0".repeat(52)}`));
    try {
        await good.page.getByRole("button", { name: "Scan its QR code" }).click();
        await expect(good.page.locator(".pair-checked")).toHaveText("Scanned: the QR code named this device's keys, and they match.", { timeout: 15_000 });
        // Nothing to compare by eye: no fingerprint, no "do these match?", just what it may do.
        await expect(good.page.locator(".pair-card .pair-fp")).toHaveCount(0);
        await good.page.getByRole("button", { name: "Pair it", exact: true }).click();
        await expect(good.page.locator(".pair-h").first()).toHaveText("Paired");
        expect(await good.page.evaluate(() => globalThis.__pairFake.confirmed.map((c) => c.label))).toEqual(["Kitchen tablet"]);
        // The camera is off once it has read the code.
        expect(await good.page.evaluate(() => document.querySelectorAll("video").length)).toBe(0);
        expect(good.errors).toEqual([]);
    } finally { await good.b.close(); }

    // The same code, but a fingerprint that is not the waiting device's: refused, with no way to go on. Read by jsQR,
    // the reader every WebKit (the iPhone app, Safari) uses.
    const bad = await pairWithCamera(await qrVideo(`WMLPAIR:1:7K3MQ9XD:${"F".repeat(64)}`), { noNativeReader: true });
    expect(await bad.page.evaluate(() => typeof globalThis.BarcodeDetector)).toBe("undefined");
    try {
        await bad.page.getByRole("button", { name: "Scan its QR code" }).click();
        await expect(bad.page.locator(".pair-h").first()).toHaveText("Nothing was paired", { timeout: 15_000 });
        await expect(bad.page.locator(".pair-card").first()).toContainText("named other keys");
        await expect(bad.page.getByRole("button", { name: /pair it/i })).toHaveCount(0);
        expect(await bad.page.evaluate(() => globalThis.__pairFake.confirmed.length)).toBe(0);
        expect(bad.errors).toEqual([]);
    } finally { await bad.b.close(); }
});

/** A session of `turns` chat turns on the laptop, added through the fake host; answers with its key. */
async function longThread(page, turns, hash = `long${turns}`) {
    return page.evaluate(({ turns, hash }) => {
        const now = Date.now();
        const events = [];
        for (let i = 0; i < turns; i++) {
            const base = { id: `${hash}-${i}`, ts: now - (turns - i) * 1000, save: true, session: { hash, turn: i } };
            events.push({ ...base, kind: "chat", streaming: false,
                request: { model: "qwen3:32b", extend: null, messages: [{ role: "user", content: `Question ${i}` }], images: null, toolIds: null, schema: false, think: null, maxTokens: null },
                config: { system: null, model: "qwen3:32b", think: null, schema: false, toolIds: null, maxTokens: null, save: true } });
            events.push({ ...base, ts: base.ts + 500, kind: "chat-result", model: "qwen3:32b", extend: null, reasoning: null,
                sources: null, structured: false, usage: null, content: `Answer ${i} to that question.` });
        }
        globalThis.__chatFake.addSession({ id: { runtime: "laptop", hash }, kind: "chat", status: "done",
            createdTs: now - turns * 1000, lastTs: now, pendingApprovals: 0, title: `${turns} turns`, model: "qwen3:32b" }, events);
        return `laptop:${hash}`;
    }, { turns, hash });
}

/** Scroll the open transcript to its top with a reader's own gesture (a bare scrollTop leaves the page following the newest turn). */
async function toTop(page) {
    await page.evaluate(() => { const t = document.querySelector(".chat-transcript"); t.dispatchEvent(new WheelEvent("wheel", { deltaY: -500, bubbles: true })); t.scrollTop = 0; });
}

// --- a long transcript: a window of the newest turns, drawn further up as the reader reaches the top ---

test("a long transcript draws its newest turns only, and reaching the top draws more", async () => {
    const { page, errors } = await open(PHONE);
    const key = await longThread(page, 400);
    await page.goto(`${server.url}#/s/${encodeURIComponent(key)}`);
    await page.locator(".chat-transcript").getByText("Answer 399").waitFor();

    // Bounded: a 400-turn session draws a window, not 400 turns. (Measured before this existed: 34k nodes at 1000.)
    const drawn = () => page.locator(".chat-transcript .msg.user").count();
    expect(await drawn()).toBeLessThan(120);
    expect(await drawn()).toBeGreaterThan(20);
    await expect(page.locator(".chat-window-rest")).toContainText("earlier in this session");
    // The oldest turns are NOT in the DOM: this is a window, not a CSS trick.
    await expect(page.locator(".chat-transcript").getByText("Answer 0", { exact: false })).toHaveCount(0);

    // Reaching the top draws more by itself (no button where IntersectionObserver exists); that the turn under the eye
    // does not move is chat-scroll.spec.mjs, which measures it.
    const was = await drawn();
    await toTop(page);
    await expect.poll(drawn).toBeGreaterThan(was);
    expect(errors).toEqual([]);
    await page.close();
});

test("growing the window adds to the TOP: the newest turn is still drawn, whatever was asked for", async () => {
    const { page, errors } = await open(PHONE);
    const key = await longThread(page, 300, "grow1");
    await page.goto(`${server.url}#/s/${encodeURIComponent(key)}`);
    await page.locator(".chat-transcript").getByText("Answer 299").waitFor();
    const drawn = () => page.locator(".chat-transcript .msg.user").count();
    const first = await drawn();
    for (let i = 0; i < 3; i++) {
        const was = await drawn();
        await toTop(page);
        await expect.poll(drawn).toBeGreaterThan(was);
    }
    expect(await drawn()).toBeGreaterThan(first);
    // The end of the conversation is what a transcript is anchored to: growing it must never push the newest out.
    await expect(page.locator(".chat-transcript").getByText("Answer 299")).toHaveCount(1);
    expect(errors).toEqual([]);
    await page.close();
});

test("a citation to a step the window no longer draws brings it back, rather than doing nothing", async () => {
    const { page, errors } = await open(DESKTOP);
    // Pad the cited run with enough later steps that its FIRST step falls outside what the transcript draws. Emitted
    // while the session is closed, so they are in its log when it is opened.
    await page.evaluate(() => {
        const key = "laptop:5e6f7a80", hash = "5e6f7a80", now = Date.now();
        // BETWEEN the cited step (1) and the answer (at step 3), so the answer carrying the citation stays drawn
        // while the step it names is pushed out of the window.
        for (let i = 0; i < 140; i++) {
            globalThis.__chatFake.emit(key, {
                kind: "agent-step", id: `${hash}-pad${i}`, ts: now + i, save: true, session: { hash, turn: 0 },
                step: 1 + (i + 1) / 200, seq: 100 + i, tool: "exec", arguments: { js: `${i}` }, result: `${i}`,
            });
        }
    });
    await page.goto(`${server.url}#s=laptop%3A5e6f7a80`);
    await expect(page.locator(".tok-link")).toBeVisible();
    // The cited step is NOT drawn: it is far enough back that the window holds it out.
    await expect(page.locator('[data-astep-seq="1"]')).toHaveCount(0);
    await expect(page.locator(".chat-window-rest")).toBeVisible();

    // Clicking the citation is what a reader does next, and it has to land on the step it names.
    await page.locator(".tok-link").click();
    await expect(page.locator('[data-astep-seq="1"]')).toHaveCount(1);
    await expect(page.locator('[data-astep-seq="1"]')).toHaveClass(/open/);
    expect(errors).toEqual([]);
    await page.close();
});

// A fade PROMISES there is more that way. Drawn at rest it promises it about nothing, and a dimmed first line with
// clear space above it reads as precisely the cut-off document the fade was added to soften — which is what the
// session list did, over its own first group heading, while sitting at the top of a list that fits on screen.
test("an edge fades only where the document continues past it", async () => {
    const { page, errors } = await open(PHONE);
    const alpha = (sel, pseudo) => page.evaluate(([s, p]) => {
        const el = document.querySelector(s);
        if (!el) return null;
        const cs = getComputedStyle(el, p);
        return cs.display === "none" ? 0 : parseFloat(cs.opacity);
    }, [sel, pseudo]);

    // The list, at its top: nothing continues above, so the top never fades; the bottom fades exactly when the list
    // is longer than the screen. Measured, not assumed: whether the demo world's list fits depends on the viewport and
    // on how many sessions it holds, and a test that assumed "fits" broke when one was added.
    const list = page.locator(".chat-list-scroll");
    await list.waitFor();
    await expect.poll(() => alpha(".chat-list-scroll", "::before")).toBe(0);
    const overflows = await list.evaluate((el) => el.scrollHeight > el.clientHeight + 1);
    await expect.poll(() => alpha(".chat-list-scroll", "::after")).toBe(overflows ? 1 : 0);
    if (overflows) {
        // At its end, the bottom no longer continues, so it stops fading and the top starts.
        await list.evaluate((el) => { el.scrollTop = el.scrollHeight; });
        await expect.poll(() => alpha(".chat-list-scroll", "::after")).toBe(0);
        await expect.poll(() => alpha(".chat-list-scroll", "::before")).toBe(1);
        await list.evaluate((el) => { el.scrollTop = 0; });
    }

    // A transcript long enough to scroll, which opens pinned to its newest turn: the end is reached, the start is
    // several screens up, so the top fades and the bottom does not.
    const key = await longThread(page, 30, "fade");
    await page.goto(`${server.url}#/s/${encodeURIComponent(key)}`);
    await page.locator(".chat-transcript").getByText("Answer 29").waitFor();
    await expect.poll(() => alpha(".chat-transcript", "::after")).toBe(0);
    await expect.poll(() => alpha(".chat-transcript", "::before")).toBe(1);

    // And the other way round once the reader is back at the start.
    await page.locator(".chat-transcript").evaluate((el) => { el.scrollTop = 0; });
    await expect.poll(() => alpha(".chat-transcript", "::before")).toBe(0);
    await expect.poll(() => alpha(".chat-transcript", "::after")).toBe(1);
    expect(errors).toEqual([]);
    await page.close();
});

// IN-CHAT OPTIONS ON A WIDE PAGE. The calm view has no header band by design, which left the session's own actions —
// looking at its page, exporting it — with no door at all on the view that is the default.
test("the wide chat's ⋮ carries the session's own options, and Export chat writes a file", async () => {
    const { page, errors } = await open(DESKTOP, `#/s/${encodeURIComponent(CHAT)}`);
    await page.locator(".chat-transcript").waitFor();
    await page.locator(".chat-more-float").click();
    const menu = page.locator(".chat-head-menu");
    await expect(menu).toContainText("Export chat");

    await menu.getByRole("menuitem", { name: /Export chat/ }).click();
    const dialog = page.locator(".chat-dialog");
    await expect(dialog.locator("h2")).toHaveText("Export chat");
    // Three shapes, and this page can print, so PDF is among them.
    await expect(dialog.locator(".chat-export-opt")).toHaveCount(3);

    // The file is really written: the export goes through the services seam to the platform's own saveFile, and
    // nothing before this checked that the chat page had one wired at all.
    const [download] = await Promise.all([
        page.waitForEvent("download"),
        dialog.getByRole("button", { name: "Export" }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^ml-(chat|agent)-.*\.(md|zip)$/);
    await expect(dialog).toHaveCount(0);   // and it closes behind itself
    expect(errors).toEqual([]);
    await page.close();
});

// The collapse chevron has no gutter to sit in at a phone's width, and on the left of the footer row it was the one
// control in the transcript lined up with nothing — under the paragraph's first character, as if it belonged to it.
test("the answer's collapse control sits in the gutter on a wide page and with the other controls on a phone @mobile", async () => {
    const x = async (page, sel) => (await page.locator(sel).first().boundingBox()).x;
    const wide = await open(DESKTOP, `#/s/${encodeURIComponent(CHAT)}`);
    await wide.page.locator(".msg.asst .who-toggle").waitFor();
    expect(await x(wide.page, ".msg.asst .who-toggle")).toBeLessThan(await x(wide.page, ".msg.asst .md"));
    expect(wide.errors).toEqual([]);
    await wide.page.close();

    const phone = await open(PHONE, `#/s/${encodeURIComponent(CHAT)}`);
    await phone.page.locator(".msg.asst .who-toggle").waitFor();
    expect(await x(phone.page, ".msg.asst .who-toggle")).toBeGreaterThan(await x(phone.page, ".msg.asst .mrow .icon-btn"));
    expect(phone.errors).toEqual([]);
    await phone.page.close();
});

// Continue is the ONE thing a capped run offers, and the panel's pill is sized for a 360px column where everything
// is small together. On a page this wide that same pill read as a footnote under the line that had just said the
// run stopped — a chip among the prose rather than the way onward.
test("the Continue pill is sized as an action on a wide page, not as a chip", async () => {
    // CAPPED_HERE, not CAPPED: Continue is only offered on a run whose page still holds it.
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CAPPED_HERE)}`);
    const wrap = page.locator(".continue-wrap");
    await expect(wrap).toBeVisible();
    const box = await wrap.boundingBox();
    expect(box.height).toBeGreaterThanOrEqual(34);
    // Both halves of the split control fill it: a chevron half shorter than the button leaves a seam down the pill.
    expect((await page.locator(".continue-more").boundingBox()).height).toBe(box.height);
    expect(errors).toEqual([]);
    await page.close();
});

// "waiting on you" beside "1 approval" is the same fact in two voices. The badge is the one that says how many and
// reads at a glance, so where there is a count the count IS the status.
test("a session waiting on you says so once, as one badge", async () => {
    const { page, errors } = await open(DESKTOP);
    const meta = row(page, WAITING).locator(".chat-row-meta");
    await expect(meta.locator(".chat-appr-badge")).toHaveText("1 pending");
    await expect(meta).not.toContainText("waiting on you");
    await expect(meta.locator(".chat-status")).toHaveCount(0);
    // A status with no count of its own still speaks: the badge only replaces what it can say better.
    await expect(row(page, CAPPED).locator(".chat-status")).toHaveText("stopped at its step cap");
    expect(errors).toEqual([]);
    await page.close();
});

// A GATE THAT HAS NOT BEEN DRAWN YET IS NOT A GATE THAT IS OUT OF REACH, and reading the two alike put the bar on
// screen for a few frames of every reload: the summary says an approval is pending before the transcript's events
// have arrived, so there was no card to find, and the bar announced a gate about to appear right under it.
// Recorded with an observer rather than polled, because a flash is exactly what a poll misses.
test("the approval bar does not flash on load when the gate is right there", async () => {
    const page = await browser.newPage({ viewport: DESKTOP });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(() => {
        globalThis.__barSeen = 0;
        new MutationObserver((records) => {
            for (const r of records) for (const n of r.addedNodes) {
                if (n.nodeType === 1 && (n.matches?.(".chat-waiting") || n.querySelector?.(".chat-waiting"))) globalThis.__barSeen++;
            }
        }).observe(document, { childList: true, subtree: true });
    });
    await page.goto(`${server.url}#/s/${encodeURIComponent(WAITING)}`);

    // The gate itself lands and is on screen, so the bar has nothing to say.
    await page.locator(".astep-approve").waitFor();
    await expect(page.locator(".astep-approve")).toBeInViewport();
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => globalThis.__barSeen)).toBe(0);
    await expect(page.locator(".chat-waiting")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

// A card with neither a fix nor a Dismiss reads as a message that ignored you. The answer — it clears when the
// machine it is about is put right, and not before — belongs in a corner, not on every card.
test("a card that cannot be dismissed says why, by pointer and by tap", async () => {
    const { page, errors } = await open(DESKTOP, "#/attention");
    const cards = page.locator(".chat-att-item");
    const stuck = cards.filter({ hasText: "archive folder needs reconnecting" });
    const dismissable = cards.filter({ hasText: "No utility model" });

    // Only where there is nothing to press: a card you CAN dismiss has no question to answer.
    await expect(stuck.locator(".chat-att-why")).toHaveCount(1);
    await expect(dismissable.locator(".chat-att-dismiss")).toHaveCount(1);
    await expect(dismissable.locator(".chat-att-why")).toHaveCount(0);

    // Tapping says it IN the card. The panel's tooltip cannot: a touch tap begins with the pointerdown that hides it.
    await expect(stuck.locator(".chat-att-why-note")).toHaveCount(0);
    await stuck.locator(".chat-att-why").click();
    await expect(stuck.locator(".chat-att-why-note")).toContainText("until it is put right on Work laptop");
    await stuck.locator(".chat-att-why").click();
    await expect(stuck.locator(".chat-att-why-note")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

// `width: 100%` is not redundant beside `margin: 0 auto`. The scroller is a flex COLUMN, so the column is a flex
// item, and auto side margins on one centre it at its CONTENT width rather than filling to the cap — which made
// every chat as wide as its own longest line, so the column moved when you changed session.
test("every session's column is the same width, whatever is in it", async () => {
    const { page, errors } = await open(DESKTOP);
    const widths = [];
    for (const key of [WAITING, CHAT, CAPPED]) {
        await page.goto(`${server.url}#/s/${encodeURIComponent(key)}`);
        await page.locator(".chat-transcript > div").waitFor();
        await page.waitForTimeout(100);
        widths.push(Math.round((await page.locator(".chat-transcript > div").boundingBox()).width));
    }
    expect(new Set(widths).size, `column widths differed: ${widths.join(", ")}`).toBe(1);
    // And it is the reading measure, not whatever the content happened to need.
    expect(widths[0]).toBeGreaterThan(600);
    expect(errors).toEqual([]);
    await page.close();
});

// The notes sit UNDER the results, so one about a machine the filter has excluded reads as being about the results
// above it: picking Lab box and being told to reconnect Work laptop's folder looks like Lab box is the one at fault.
test("the archive-folder note follows the device filter, rather than speaking for every machine", async () => {
    const { page, errors } = await open(DESKTOP, "#/search");
    const foot = page.locator(".chat-search-foot");
    const devices = page.locator(".chat-search-devices");

    // Across every device, the lapsed one is named.
    await expect(foot).toContainText("Work laptop's archive folder");

    // Narrowed to a machine that has no such problem, it says nothing at all.
    await devices.getByRole("button", { name: "Lab box" }).click();
    await expect(foot).toHaveCount(0);

    // Narrowed to the machine it IS about, it comes back.
    await devices.getByRole("button", { name: "Work laptop" }).click();
    await expect(foot).toContainText("Work laptop's archive folder");
    expect(errors).toEqual([]);
    await page.close();
});

// Being invisible at rest does not make a thing take no room. The fold chevron sat between a runtime's name and its
// badge, so a heading with a badge held a chevron-shaped hole in the middle of itself — which reads as the badge
// having drifted away from the name.
test("a runtime's fold chevron sits after everything its heading says, not inside it", async () => {
    const { page, errors } = await open(DESKTOP);
    const head = page.locator(".chat-rt", { hasText: "Lab box" });
    const x = async (sel) => (await head.locator(sel).boundingBox()).x;
    const [name, chip, tri] = [await x(".chat-rt-name"), await x(".chat-chip"), await x(".tri")];
    expect(chip).toBeGreaterThan(name);
    expect(tri).toBeGreaterThan(chip);
    // And the badge follows the name closely, rather than across a gap left for something you cannot see.
    const nameBox = await head.locator(".chat-rt-name").boundingBox();
    expect(chip - (nameBox.x + nameBox.width)).toBeLessThan(12);
    expect(errors).toEqual([]);
    await page.close();
});

// A fade you have not earned yet must not be on screen AT ALL. It used to default to drawn and be taken away once
// the scroller had been measured, so a session opened at its start showed the fade for a frame and you watched it
// leave. Sampled every frame from before the app loads, because one look after the fact sees only the end state.
test("opening a session that is already at its start never shows the fade at all @mobile", async () => {
    const page = await browser.newPage({ viewport: PHONE });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(() => {
        globalThis.__fades = [];
        const tick = () => {
            const el = document.querySelector(".chat-transcript");
            if (el) {
                const top = getComputedStyle(el, "::before"), bot = getComputedStyle(el, "::after");
                globalThis.__fades.push([top.display === "none" ? 0 : parseFloat(top.opacity), parseFloat(bot.opacity)]);
            }
            requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
    });
    await page.goto(`${server.url}#/s/${encodeURIComponent(CHAT)}`);
    await page.locator(".chat-transcript").getByText("Per token, the cache holds").waitFor();
    await page.waitForTimeout(400);

    // This transcript fits, so nothing continues in either direction and neither fade was ever entitled to draw.
    const fades = await page.evaluate(() => globalThis.__fades);
    expect(fades.length).toBeGreaterThan(5);   // the sampler really ran
    expect(Math.max(...fades.map((f) => f[0]))).toBe(0);
    expect(Math.max(...fades.map((f) => f[1]))).toBe(0);
    expect(errors).toEqual([]);
    await page.close();
});

// The back button used to be positioned absolutely over the corner while this bar carried 60px of padding to dodge
// it — two mechanisms placing two things that belong together, and it read as exactly that: a chevron adrift above a
// pill that had drifted the other way. A session's own header already reads `‹ <model>`; a new one should too.
test("starting a session on a phone leads with one row: the way back, then the model @mobile", async () => {
    const { page, errors } = await open(PHONE);
    await page.getByRole("button", { name: "New session" }).click();
    const bar = page.locator(".chat-start-top");
    await expect(bar).toBeVisible();
    const back = bar.locator(".chat-sheet-back");
    const model = bar.locator(".tp-pill-model");
    await expect(back).toBeVisible();
    await expect(model).toBeVisible();

    // ONE ROW: same line, back first, and the model does not begin a third of the way across the screen.
    const [b, m] = [await back.boundingBox(), await model.boundingBox()];
    expect(Math.abs((b.y + b.height / 2) - (m.y + m.height / 2))).toBeLessThan(4);
    expect(b.x).toBeLessThan(m.x);
    expect(m.x - (b.x + b.width)).toBeLessThan(24);
    expect(errors).toEqual([]);
    await page.close();
});

// Every other row on this panel is a short string that right-aligns into a tidy column; a wrapping SET of chips is
// not that kind of value, and squeezed into 60% at the right it came out centre-ragged. And the storage bars each
// sized their own value column, so a row of bars ended in three different places — the one thing bars are for.
test("the runtime panel's lists read as lists: chips left and full width, bars ending together", async () => {
    const { page, errors } = await open(DESKTOP, "#/settings/runtimes");
    const caps = page.locator(".rt-caps");
    await expect(caps).toBeVisible();

    // The chips start at the row's left edge and every wrapped line starts there too.
    const xs = await caps.locator(".chat-chip").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().x)));
    expect(new Set(xs.filter((x, i) => i === 0 || x < xs[i - 1])).size).toBe(1);
    // And the label above them is a label, not a 240px column turned on its side.
    const label = await caps.locator("xpath=../div[@class='chat-set-label']").boundingBox();
    expect(label.height).toBeLessThan(60);

    // Every bar ends at the same place, whatever its figure reads.
    const rights = await page.locator(".stor-tools .stor-toolbar").evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().right)));
    expect(rights.length).toBeGreaterThan(1);
    expect(new Set(rights).size, `bars ended at ${rights.join(", ")}`).toBe(1);
    expect(errors).toEqual([]);
    await page.close();
});

// The storage history was a picture you could not ask anything of, and the largest sessions were names you then had to
// go and find. The chart reads out any day under the pointer, and a listed session opens as a chat on its own runtime.
test("the runtime's storage chart reads out a day, and a largest session opens as a chat", async () => {
    const { page, errors } = await open(DESKTOP, "#/settings/runtimes");
    const plot = page.locator(".tc-plot");
    await plot.scrollIntoViewIfNeeded();
    const box = await plot.boundingBox();
    await page.mouse.move(box.x + box.width * 0.9, box.y + box.height / 2);
    const tip = page.locator(".cursor-tip");
    await expect(tip).toContainText("Total");
    await expect(page.locator(".rc-cross")).toHaveCount(1);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height + 120);
    await expect(tip).toHaveCount(0);

    // Every figure in the list ends in one column, buttons or not.
    const rows = page.locator(".stor-largest .stor-open");
    expect(await rows.count()).toBeGreaterThan(1);
    const rights = await rows.evaluateAll((els) => els.map((e) => Math.round(e.lastElementChild.getBoundingClientRect().right)));
    expect(new Set(rights).size, `sizes ended at ${rights.join(", ")}`).toBe(1);

    const name = (await rows.first().locator("span").first().textContent()).trim();
    await rows.first().click();
    await expect(page).toHaveURL(/#\/s\/laptop%3A/);
    await expect(page.locator(".stor")).toHaveCount(0);
    await expect(page.locator(".chat-list .chat-row.active")).toContainText(name);
    expect(errors).toEqual([]);
    await page.close();
});

// The list and the phone's list are the same list. Four things had drifted: the status sat LAST, after a hostname of
// a different width on every row; the agent marker was a panel badge at 0.75em inside a .86em line, so it read at
// about two-thirds of the words beside it; the meta line wrapped; and what needs you was only findable by knowing
// which machine it was on.
test("the session list reads as the phone's: status first, one line, and what needs you at the top", async () => {
    const { page, errors } = await open(DESKTOP);
    const row = page.locator(`.chat-list .chat-row[data-session="${WAITING}"]`).last();
    const meta = row.locator(".chat-row-meta");
    const x = async (sel) => (await meta.locator(sel).boundingBox()).x;

    // WHERE IT STANDS, then WHAT IT IS, then WHERE IT LIVES.
    expect(await x(".chat-appr-badge")).toBeLessThan(await x(".agent-badge"));
    expect(await x(".agent-badge")).toBeLessThan(await x(".chat-page, .chat-row-rt"));

    // One line, whatever is on it — a status that drops to a second row is in a different place on every row.
    for (const h of await page.locator(".chat-list .chat-row-meta").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height))) {
        expect(h).toBeLessThan(20);
    }

    // The agent marker is the line's own size, and it carries the glyph the phone has always drawn.
    const sizes = await meta.evaluate((m) => {
        const px = (s) => parseFloat(getComputedStyle(m.querySelector(s)).fontSize);
        return { agent: px(".agent-badge"), host: px(".chat-page, .chat-row-rt") };
    });
    expect(sizes.agent).toBeCloseTo(sizes.host, 1);
    await expect(meta.locator(".agent-badge svg")).toHaveCount(1);

    // And what is waiting on you is the first group, however many machines there are — and it LEAVES its own group
    // while it is up there: the same row twice within one screen reads as a bug.
    const groups = page.locator(".chat-list .chat-group");
    await expect(groups.first()).toHaveClass(/chat-needs-you/);
    await expect(groups.first().locator(".chat-row")).toHaveCount(1);
    await expect(page.locator(`.chat-list .chat-row[data-session="${WAITING}"]`)).toHaveCount(1);

    // Pinning from up here cannot move the row, so it says so instead: the press did something.
    await expect(groups.first().locator(".chat-row-pin")).toHaveCount(0);
    await page.locator(".chat-needs-you .chat-row-wrap").getByRole("button", { name: /options/i }).click();
    await page.getByRole("menuitem", { name: /^Pin to the top/ }).click();
    await expect(groups.first().locator(".chat-row-pin")).toHaveCount(1);
    expect(errors).toEqual([]);
    await page.close();
});

// A capped run was offering BOTH ways forward at once, and only one of them could work: Continue is delivered
// through the page that still holds the run, so on a run whose tab has closed the runtime answers "the page no
// longer holds this run" and the press does nothing. The bolder of the two buttons was the one that could not.
test("a capped run offers the one way forward that works, not both", async () => {
    const { page, errors } = await open(DESKTOP, `#/s/${encodeURIComponent(CAPPED_HERE)}`);
    await beforeDetachedResume(page);
    // Its tab is open, so it carries on in place — and there is nothing to resume onto.
    await expect(page.locator(".continue-wrap")).toBeVisible();
    await expect(page.locator(".chat-resume")).toHaveCount(0);

    // Its page has gone, so the offer is to put it back on one. Continue would reach nothing.
    await page.goto(`${server.url}#/s/${encodeURIComponent(CAPPED)}`);
    await beforeDetachedResume(page);
    await expect(page.locator(".chat-resume")).toBeVisible();
    await expect(page.locator(".continue-wrap")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

// And resuming ASKS HOW FAR, because a resume that re-homes a run and leaves it stopped is two presses for one
// intention: you opened this to make it go.
test("resuming a run picks its budget and carries it on in one press", async () => {
    const { page, errors } = await open(DESKTOP, `#/s/${encodeURIComponent(CAPPED)}`);
    await beforeDetachedResume(page);
    await page.getByRole("button", { name: "Resume on a page" }).click();
    const dialog = page.locator(".chat-dialog");
    await expect(dialog.locator("h2")).toHaveText("Resume this run");
    await expect(dialog.locator(".chat-seg-opt")).toHaveCount(3);
    await dialog.getByRole("radio", { name: "50 steps" }).click();
    await dialog.getByRole("button", { name: "Resume and go" }).click();

    // The command carried the budget, and the run is going rather than sitting on a page waiting to be pressed again.
    await expect.poll(async () => (await commands(page)).filter((c) => c.type === "session.resume").at(-1)?.maxSteps).toBe(50);
    await expect(page.locator(".chat-resume")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

// One corner, two buttons, two different primitives: the copy is an icon button and its neighbour is a code-block
// tool. The box had been copied across once and the metrics had not, so they stood 20px and 18px side by side, on a
// text baseline rather than a line of their own.
test("the buttons in an output cell's corner are one set, not two", async () => {
    const { page, errors } = await open(DESKTOP, `#/s/${encodeURIComponent(WAITING)}`);
    await page.locator(".astep", { hasText: "exec" }).first().locator("button").first().click();
    const corner = page.locator(".r-outcorner").first();
    await expect(corner.locator("button")).toHaveCount(2);

    const boxes = await corner.locator("button").evaluateAll((els) => els.map((e) => {
        const r = e.getBoundingClientRect();
        return { h: Math.round(r.height), top: Math.round(r.top), right: Math.round(r.right) };
    }));
    expect(new Set(boxes.map((b) => b.h)).size, `heights differed: ${boxes.map((b) => b.h)}`).toBe(1);
    expect(new Set(boxes.map((b) => b.top)).size, `tops differed: ${boxes.map((b) => b.top)}`).toBe(1);
    // Side by side in one row, close together — not scattered across the corner.
    const gaps = boxes.slice(1).map((b, i) => b.right - b.h - boxes[i].right);
    for (const g of gaps) expect(Math.abs(g)).toBeLessThan(30);
    expect(errors).toEqual([]);
    await page.close();
});

// A notice is centred on the COLUMN being read, not the window — beside a session list the window's middle is off to
// one side of the thread. But the measurement outlived the thing measured: going back to the list unmounts that pane
// and the notice stayed where it had been, which on a phone put it half off the left of the screen, where it can be
// neither read nor dismissed.
test("a notice stays on screen when the pane it was centred on goes away @mobile", async () => {
    const { page, errors } = await open(PHONE, `#/s/${encodeURIComponent(CAPPED_HERE)}`);
    await page.locator(".continue-run").waitFor();
    // Twice in one tick: the first press sets the run going, so the second is refused and says so.
    await page.evaluate(() => {
        const b = document.querySelector(".continue-run");
        b.click();
        b.click();
    });
    const notices = page.locator(".chat-notices");
    await expect(notices).toBeVisible();

    await page.locator(".chat-sheet-back").click();
    await expect(page.locator(".chat-list")).toBeVisible();
    await expect(notices).toBeVisible();
    const box = await notices.boundingBox();
    const width = page.viewportSize().width;
    expect(box.x, `notice starts at ${box.x}`).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, `notice ends at ${box.x + box.width} of ${width}`).toBeLessThanOrEqual(width);
    expect(errors).toEqual([]);
    await page.close();
});

// A step that CANNOT close has nothing to animate, and the guard for that said `awaiting` — but a gated step in calm
// closes like any other, because the intent line above it says what is being asked. So the one step you are most
// likely to be poking at snapped shut while every step beside it eased.
test("a gated step closes the way every other step closes", async () => {
    const { page, errors } = await open(DESKTOP, `#/s/${encodeURIComponent(WAITING)}`);
    const heights = async (name) => page.evaluate(async (tool) => {
        const step = [...document.querySelectorAll(".astep")].find((e) => e.textContent.includes(tool));
        const head = step.querySelector("button");
        head.click();
        await new Promise((r) => setTimeout(r, 400));
        const opened = step.getBoundingClientRect().height;
        head.click();
        await new Promise((r) => requestAnimationFrame(r));
        await new Promise((r) => requestAnimationFrame(r));
        return { opened, afterTwoFrames: step.getBoundingClientRect().height };
    }, name);

    // Two frames in, a step that is easing shut has barely moved. One that snapped has already lost most of itself.
    for (const tool of ["exec", "fetch_url"]) {
        const { opened, afterTwoFrames } = await heights(tool);
        expect(opened).toBeGreaterThan(80);
        expect(afterTwoFrames, `${tool} snapped instead of easing`).toBeGreaterThan(opened * 0.9);
    }
    expect(errors).toEqual([]);
    await page.close();
});

// Continuing has to CARRY ON. The demo set the summary to `running` and emitted nothing else, but the transcript is
// built from EVENTS, not from the summary — so the run still read as stopped at its cap, the button stayed, and
// pressing it again was refused with "only a run stopped at its step cap can continue".
test("continuing a capped run carries it on, and the offer goes with it", async () => {
    const { page, errors } = await open(DESKTOP, `#/s/${encodeURIComponent(CAPPED_HERE)}`);
    const steps = () => page.locator(".astep").count();
    const before = await steps();
    await expect(page.locator(".continue-wrap")).toBeVisible();

    await page.locator(".continue-run").click();
    await expect.poll(steps).toBeGreaterThan(before);
    await expect(page.locator(".continue-wrap")).toHaveCount(0);
    // And it is not still asking: pressing again is what produced the refusal.
    await expect(page.locator(".chat-notice")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

// WATCHING A RUN THINK is the only thing on the page that tells a slow step from a stuck one, so it is simply on.
// It was a CHOICE for a machine on the account, because every `agent-stream` event carried the whole answer so far
// rather than the part that is new — 118 MB for a five-minute turn. A remote preview now carries a bounded tail at a
// fixed rate, which measured 1.70 MB for the same turn and does not grow with it, so there is nothing left to choose
// between and the control that asked is gone. What is pinned here is that the flag is still SENT.
test("a run streams its thinking, with nothing to ask about it", async () => {
    const { page, errors } = await open(DESKTOP);
    await page.locator(".chat-start-box textarea").waitFor();
    await expect(page.getByRole("button", { name: /^Thinking:/ })).toHaveCount(0);

    await page.locator(".chat-start-box textarea").fill("summarise this");
    await page.locator(".chat-start-box textarea").press("Enter");
    await expect.poll(async () => (await commands(page)).at(-1)).toMatchObject({ type: "agent.start", stream: true });

    // A CHAT is not an agent run and never asked: it streams its reply through its own path, so the flag that
    // belongs to a run's thinking must not appear on one.
    await page.locator(".chat-list .chat-start").click();
    await page.getByRole("button", { name: /^Kind:/ }).click();
    await page.getByRole("listbox", { name: "Kind" }).getByRole("option").filter({ hasText: "Chat" }).click();
    await page.locator(".chat-start-box textarea").fill("just a question");
    await page.locator(".chat-start-box textarea").press("Enter");
    const chat = (await commands(page)).at(-1);
    expect(chat.stream, "no flag at all, rather than a false one").toBe(undefined);
    expect(errors).toEqual([]);
    await page.close();
});

test("an account with nobody to sign a removal says so, and only once a hub is able to mean it", async () => {
    // The seam the unit tests cannot reach: the hub's answer is a signal written by the host (`accountRevoker`), and
    // this is it arriving in the DOM. The rule itself is tests/hub-revocation.test.mjs (all four decode rows) and the
    // wording is tests/chat-core.test.mjs; what is checked here is that the card appears at all, and that the two
    // silences leave the inbox exactly as it was.
    const { page, errors } = await open(DESKTOP);
    await page.evaluate(() => {
        globalThis.__pairFake.setMembership({
            label: "Shane's phone", role: "client", hubUrl: "wss://hub.example", fingerprint: "5ab0e19c44d2",
            root: true, mayPair: true, principal: "5ab0e19c".repeat(8),
            renewable: true, notAfterMs: Date.now() + 80 * 86_400_000,
        });
    });
    await page.locator(".chat-att-btn, .chat-gear-btn").first().click();
    const card = page.locator(".chat-att-item", { hasText: "remove another" });

    // A HUB THAT CANNOT SAY SAYS NOTHING. `unknown` is an older hub, a record that did not verify, and an account
    // nobody has asked about: a warning fired on any of them would be wrong far more often than right.
    await page.evaluate(() => globalThis.__pairFake.setRevoker("unknown"));
    await expect(card).toHaveCount(0);
    await page.evaluate(() => globalThis.__pairFake.setRevoker("signer"));
    await expect(card).toHaveCount(0);

    // Only a hub that keeps the record and holds none.
    await page.evaluate(() => globalThis.__pairFake.setRevoker("none"));
    await expect(card.first()).toBeVisible();
    // What FAILS, rather than a verdict on the account: the removal works where you make it and reaches nothing else.
    await expect(card.first()).toContainText("go on trusting the removed device");
    await expect(card.first()).toContainText("root key");
    await expect(card.first().getByRole("button", { name: "Pair a device" })).toBeVisible();
    expect(errors).toEqual([]);
    await page.close();
});

test("the signer refreshes its pairing from the inbox: one press to the code, saying who should scan it", async () => {
    // The one device on an account that cannot renew itself is the one that signs revocations, and its quarter is a
    // refreshed pairing. The inbox used to send it to "the device holding the account's root key", which has no
    // button for this, so the single device needing a human was the one being misdirected.
    const { page, errors } = await open(DESKTOP);

    // This device is now the signer, with its window closing.
    await page.evaluate(() => {
        globalThis.__pairFake.setMembership({
            label: "Shane's phone", role: "client", hubUrl: "wss://hub.example", fingerprint: "5ab0e19c44d2",
            root: false, mayPair: true, principal: "5ab0e19c".repeat(8),
            mayRevoke: true, renewable: true, notAfterMs: Date.now() + 5 * 86_400_000,
        });
    });

    // The inbox says it, in the words that do not make somebody wonder what they lose.
    await page.locator(".chat-att-btn, .chat-gear-btn").first().click();
    const card = page.locator(".chat-att-item", { hasText: "access runs out" }).first();
    await expect(card).toContainText("refreshes its pairing");
    await expect(card).toContainText("Nothing is lost");
    await expect(card).not.toContainText("Open that one");

    // ONE PRESS to the code, not to a list: the item says what to do and this is it being done.
    await card.getByRole("button", { name: "Refresh pairing" }).click();
    const refresh = page.locator("section[aria-label='Refresh pairing']");
    await expect(refresh).toContainText("the one grant a renewal may never re-issue");
    // TYPING IS A ROUTE, and on a laptop-only account it is the only sane one: the signer is the extension runtime
    // and the root is the standalone client, two browsers on one machine with no camera pointed at either screen.
    // A heading that said only "scan" read as though scanning were the only way, which this would have caught.
    await expect(refresh).toContainText("Nothing is lost");

    await refresh.getByRole("button", { name: "Show the code" }).click();
    // The code, and WHO IS SUPPOSED TO SCAN IT: a device that may pair, which is not this one.
    await expect(page.locator("section[aria-label='Refresh pairing'] p", { hasText: "Settings → Devices → Pair a device" }))
        .toContainText("On Work laptop");
    await expect(page.locator("section[aria-label='Refresh pairing'] h3")).toContainText("or type the code");
    await expect(page.locator("section[aria-label='Refresh pairing'] .pair-code")).toBeVisible();
    // The QR itself, by its own class and with real modules in it: `svg` alone would match any icon on the page.
    const qr = page.locator("section[aria-label='Refresh pairing'] svg.pair-qr");
    await expect(qr).toBeVisible();
    expect(Number(await qr.getAttribute("data-modules"))).toBeGreaterThan(50);
    expect(errors).toEqual([]);
    await page.close();
});

// --- a status line only where nothing else shows liveness ---

/** The watched run's one tool call RETURNS: from here the model is thinking about it, and nothing on screen says so. */
const toolReturned = (page) => page.evaluate((k) => {
    const hash = k.split(":").pop();
    globalThis.__chatFake.emit(k, {
        kind: "agent-step", id: `${hash}-1r`, ts: Date.now(), save: false, session: { hash, turn: 1 },
        step: 1, seq: 1, tool: "python_exec", arguments: {}, result: "ok", toolMs: 1200,
    });
}, WATCHED);

test("a tool in flight is shown by its own step, so the reading view drops the status line until it returns", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(WATCHED)}`, ORDINARY_FOLD);
    const note = page.locator(".pending-note");
    // The run's python_exec is still running and its step pulses: a "Running Python…" line under it says it twice.
    await expect(page.locator(".astep.tool.pending")).toBeVisible();
    await expect(note).toBeHidden();
    // It returns: now the model is thinking about the result, and the footer is the only thing that says so.
    await toolReturned(page);
    await expect(note).toBeVisible();
    await expect(note).toContainText("Thinking about the Python output");
    expect(errors, "no page errors").toEqual([]);
});

test("while the model streams, the reading view drops the status line and the pulse — the words ARE the signal", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(WATCHED)}`, ORDINARY_FOLD);
    const note = page.locator(".pending-note");
    // A running run with nothing arriving: the footer is the only thing saying so, and it says it.
    await toolReturned(page);
    await expect(note).toBeVisible();

    // Now the model starts streaming. `LiveStream` draws the reply a line above, so the footer's phrase would
    // be a clone of that reply's first line, and the pulse a second copy of the fact that it is moving.
    await page.evaluate((k) => globalThis.__chatFake.emit(k, {
        kind: "agent-stream", id: k.split(":").pop(), ts: Date.now(), save: false,
        session: { hash: k.split(":").pop(), turn: 9 }, step: 9, localStep: 9,
        content: "A man walks into a bar", tokens: 12,
    }), WATCHED);
    await expect(page.locator(".msg.asst.streaming")).toBeVisible();
    await expect(page.locator(".msg.asst.streaming")).toContainText("A man walks into a bar");
    await expect(note, "the status line goes while the reply is being written").toBeHidden();
    await expect(page.locator(".msg.asst.streaming .live-dot"), "and so does the lone pulse").toBeHidden();

    // The DETAILED view is instrumentation, not reading: it keeps both.
    await reading(page);
    await calmRow(page).click();
    await page.keyboard.press("Escape");
    await expect(page.locator(".pending-note"), "the panel-style view keeps its running bar").toBeVisible();
    expect(errors, "no page errors").toEqual([]);
});

test("an answer streaming in holds each citation's place by its label, and settling into the real one does not grow it in again", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(WATCHED)}`, ORDINARY_FOLD);
    await page.evaluate((k) => {
        const hash = k.split(":").pop();
        globalThis.__chatFake.emit(k, {
            kind: "agent-step", id: `${hash}-1r`, ts: Date.now(), save: false, session: { hash, turn: 1 },
            step: 1, seq: 1, tool: "python_exec", token: "d1e2f30", arguments: {}, result: "42", toolMs: 1200,
        });
    }, WATCHED);
    const text = "The count is in. ![the count](@tool:d1e2f30) That is all of them.";
    await page.evaluate(([k, content]) => globalThis.__chatFake.emit(k, {
        kind: "agent-stream", id: k.split(":").pop(), ts: Date.now(), save: false,
        session: { hash: k.split(":").pop(), turn: 9 }, step: 9, localStep: 9, content, tokens: 20,
    }), [WATCHED, text]);
    const live = page.locator(".msg.asst.streaming");
    await expect(live.locator(".tok-streaming"), "the embed holds its place by its label").toHaveText("the count");
    await expect(live, "and never as the literal Markdown").not.toContainText("@tool:");

    await page.evaluate(([k, summary]) => globalThis.__chatFake.emit(k, {
        kind: "agent-result", id: `${k.split(":").pop()}-ans`, ts: Date.now(), save: true,
        session: { hash: k.split(":").pop(), turn: 9 }, steps: 9, hitCap: false, summary,
    }), [WATCHED, text]);
    await expect(live).toHaveCount(0);
    const settled = page.locator(".msg.asst").last();
    await expect(settled.locator(".tok-val"), "the real value takes its place (a short one, inline)").toHaveText("42");
    await expect(settled.locator(".tok-streaming")).toHaveCount(0);
    // The live bubble and the settled answer are different elements: without the hand-over the answer the reader
    // just watched vanished and grew back in from nothing.
    const growing = await settled.evaluate((el) => el.getAnimations().filter((a) => a.effect?.target === el).length);
    expect(growing, "the settled answer is not animated in as a new arrival").toBe(0);
    expect(errors, "no page errors").toEqual([]);
});

test("a streamed THOUGHT also silences the status line, which would otherwise count the same tokens twice", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(WATCHED)}`, ORDINARY_FOLD);
    await toolReturned(page);
    await expect(page.locator(".pending-note")).toBeVisible();
    await page.evaluate((k) => globalThis.__chatFake.emit(k, {
        kind: "agent-stream", id: k.split(":").pop(), ts: Date.now(), save: false,
        session: { hash: k.split(":").pop(), turn: 9 }, step: 9, localStep: 9,
        reasoning: "let me think about this one", reasoningTokens: 9,
    }), WATCHED);
    // The thought block renders it with its own ticking count; "Thinking… (9 tok)" underneath is the same
    // number said twice, which is what the screenshots showed.
    await expect(page.locator(".pending-note")).toBeHidden();
    expect(errors, "no page errors").toEqual([]);
});

test("a call being written keeps its progress line in the reading view, and a pulsing clock says when it has gone quiet", async () => {
    const page = await browser.newPage({ viewport: DESKTOP });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.clock.install();
    await page.goto(server.url + `#s=${encodeURIComponent(WATCHED)}`);
    await page.locator(".chat-transcript").waitFor();
    expect(await page.evaluate(() => document.documentElement.hasAttribute("data-focus")), "the reading view quiets previews").toBe(true);
    // Unfinished: a call whose arguments are complete is written, and a written call has nothing more due, so no quiet clock.
    const args = JSON.stringify({ code: "import math\nfor i in range(3):\n    print(math.sqrt(i))" }).slice(0, -12);
    await page.evaluate(([k, a]) => globalThis.__chatFake.emit(k, {
        kind: "agent-stream", id: k.split(":").pop(), ts: Date.now(), save: false,
        session: { hash: k.split(":").pop(), turn: 9 }, step: 9, localStep: 9,
        calls: [{ index: 0, name: "python_exec", args: a, chars: a.length }],
    }), [WATCHED, args]);
    const line = page.locator(".live-call .astep-preview");
    // Focus mode hides a tool row's preview as chrome, and this one went with it: in the reading view a stalled call
    // and a slow one looked the same again.
    await expect(line, "the progress line is not hidden as chrome").toBeVisible();
    await expect(line).toContainText("writing…");
    await page.clock.fastForward(6000);
    // Said by a pulsing clock, not a yellow line: the words are its accessible name and its tip.
    const quiet = page.locator(".live-call .live-call-quiet");
    await expect(quiet, "and it says when nothing has arrived").toBeVisible();
    await expect(quiet).toHaveAttribute("aria-label", /no output for \d+s/);
    await expect(page.locator(".live-call .live-call-stall"), "without the loud line").toBeHidden();
    expect(await quiet.evaluate((el) => getComputedStyle(el).animationName), "pulsing, as a wait still going on").toBe("live-call-quiet");
    await quiet.hover();
    await page.clock.fastForward(1000);   // the tip's hover delay
    await expect(page.locator(".cursor-tip, [role=tooltip]").filter({ hasText: /no output for \d+s/ }).first(), "its words on hover").toBeVisible();
    // The next fragment clears it.
    await page.evaluate(([k, a]) => globalThis.__chatFake.emit(k, {
        kind: "agent-stream", id: k.split(":").pop(), ts: Date.now(), save: false,
        session: { hash: k.split(":").pop(), turn: 9 }, step: 9, localStep: 9,
        calls: [{ index: 0, name: "python_exec", args: a + " ", chars: a.length + 1 }],
    }), [WATCHED, args]);
    await expect(quiet, "gone once text arrives again").toHaveCount(0);
    expect(errors, "no page errors").toEqual([]);
});

test("an answer written as a call streams in as the reply in the reading view, and settles without growing in again", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(WATCHED)}`);
    const text = "## The count\n\nThere are **42** of them, all accounted for.";
    const emitCall = (args) => page.evaluate(([k, a]) => globalThis.__chatFake.emit(k, {
        kind: "agent-stream", id: k.split(":").pop(), ts: Date.now(), save: false,
        session: { hash: k.split(":").pop(), turn: 9 }, step: 9, localStep: 9,
        calls: [{ index: 0, name: "answer", args: a, chars: a.length }],
    }), [WATCHED, args]);
    const args = JSON.stringify({ text });
    await emitCall(args.slice(0, 40));
    const reply = page.locator(".live-answer .msg.asst.streaming");
    // It used to be drawn as a tool block ("answer · writing…") with its text indented under it, which jumped into the
    // reply column when it landed, and arrived in chunks instead of the reading view's word-by-word fade.
    await expect(reply, "drawn as the reply").toBeVisible();
    await expect(page.locator('.live-call[data-tool="answer"]'), "not as a call").toBeHidden();
    await emitCall(args.slice(0, -2));
    await expect(reply).toContainText("all accounted for");

    await page.evaluate(([k, summary]) => globalThis.__chatFake.emit(k, {
        kind: "agent-result", id: `${k.split(":").pop()}-ans`, ts: Date.now(), save: true,
        session: { hash: k.split(":").pop(), turn: 9 }, steps: 9, hitCap: false, summary,
    }), [WATCHED, text]);
    await expect(reply).toHaveCount(0);
    const settled = page.locator(".msg.asst").last();
    await expect(settled).toContainText("all accounted for");
    const growing = await settled.evaluate((el) => el.getAnimations().filter((a) => a.effect?.target === el).length);
    expect(growing, "the settled answer is not animated in as a new arrival").toBe(0);

    // The detailed view keeps the call: it is instrumentation, and the call is what the model sent.
    await reading(page);
    await calmRow(page).click();
    await page.keyboard.press("Escape");
    await emitCall(args.slice(0, 40));
    await expect(page.locator('.live-call[data-tool="answer"]')).toBeVisible();
    await expect(page.locator(".live-answer")).toBeHidden();
    expect(errors, "no page errors").toEqual([]);
});

// --- following the newest turn ---

test("opening a running step at the bottom keeps the page following its output", async () => {
    const { page, errors } = await open(DESKTOP);
    const hash = "f011040d", key = `laptop:${hash}`;
    const emit = (e) => page.evaluate(([k, h, ev]) => globalThis.__chatFake.emit(k, { id: h, ts: Date.now(), save: ev.kind !== "agent-stream", session: { hash: h, turn: 0 }, ...ev }), [key, hash, e]);
    await page.evaluate(([k, h]) => globalThis.__chatFake.addSession({ id: { runtime: "laptop", hash: h }, kind: "agent", status: "running", createdTs: Date.now(), lastTs: Date.now(), pendingApprovals: 0, saved: true, task: "Count to forty" }), [key, hash]);
    await emit({ kind: "agent", task: "Count to forty", model: "fake", maxSteps: 10 });
    await page.goto(server.url + `#/s/${encodeURIComponent(key)}`);
    const scroller = page.locator(".chat-transcript");
    await scroller.waitFor();
    const gap = () => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    const code = Array.from({ length: 40 }, (_, i) => `print("line ${i}")`).join("\n");
    // As a streamed run sends it: the call written first, then the step that replaces it, which the reader opens.
    const args = JSON.stringify({ code });
    await emit({ kind: "agent-stream", step: 1, localStep: 1, calls: [{ index: 0, name: "python_exec", args, chars: args.length }] });
    await emit({ kind: "agent-step", step: 1, seq: 1, pending: true, tool: "python_exec", arguments: { code }, renderIn: { type: "python-in", mode: "script", code } });
    const head = page.locator('.astep.tool[data-astep-seq="1"] .astep-head');
    await head.waitFor();
    await page.waitForTimeout(400);
    // The click is a gesture, and opening the step grows the page; the follow's own glide down to the new bottom was
    // read as the reader scrolling away, and the page stopped following just as the output began.
    await head.click();
    let out = "";
    for (let i = 0; i < 16; i++) {
        out += `line ${i}\n`;
        await emit({ kind: "agent-step", step: 1, seq: 1, streamOutput: out });
        await page.waitForTimeout(120);
    }
    expect(await scroller.evaluate((el) => el.scrollHeight > el.clientHeight), "the page has somewhere to scroll").toBe(true);
    await expect.poll(gap, { timeout: 3000 }).toBeLessThan(40);
    expect(errors, "no page errors").toEqual([]);
});

// The other half: a tap opening a FINISHED step is someone about to read it, so the follow yields. Reduced motion makes the
// order certain: the step grows in one frame and the follow jumps rather than glides, which is the order run 46139651961
// (job 140962739070) caught by chance, with the tapped dot carried from 335 px to -121 px and its tip taken down.
test("opening a finished step on a phone keeps its head on screen rather than following the bottom @mobile", async () => {
    const ctx = await browser.newContext({ viewport: PHONE, hasTouch: true, isMobile: true, reducedMotion: "reduce" });
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    try {
        await page.goto(`${server.url}#/s/${encodeURIComponent(WAITING)}`);
        const step = page.locator(".astep.tool").first();
        const head = step.locator(".astep-head");
        await expect(head).toBeVisible();
        await page.waitForTimeout(300);
        await head.tap();
        await expect(step).toHaveClass(/\bopen\b/);
        const scroller = page.locator(".chat-transcript");
        expect(await scroller.evaluate((el) => el.scrollHeight > el.clientHeight), "opening the step gave the page somewhere to scroll").toBe(true);
        await page.waitForTimeout(500);
        const [h, v] = await Promise.all([head.boundingBox(), scroller.boundingBox()]);
        expect(h && v && h.y >= v.y - 1 && h.y + h.height <= v.y + v.height + 1, `the tapped head is still in the transcript's view (head ${JSON.stringify(h)}, view ${JSON.stringify(v)})`).toBe(true);
        expect(errors, "no page errors").toEqual([]);
    } finally { await ctx.close(); }
});

// A wheel that brings the reader back TO the bottom re-sticks (onScroll), and output streamed within the gesture's
// window is followed: the observer's own unstick is for a tap that opens a step, never a scroll (review of #2202).
test("wheeling back to the bottom keeps the page following output streamed straight after", async () => {
    const { page, errors } = await open(PHONE);
    const hash = "f011040e", key = `laptop:${hash}`;
    const emit = (e) => page.evaluate(([k, h, ev]) => globalThis.__chatFake.emit(k, { id: h, ts: Date.now(), save: ev.kind !== "agent-stream", session: { hash: h, turn: 0 }, ...ev }), [key, hash, e]);
    await page.evaluate(([k, h]) => globalThis.__chatFake.addSession({ id: { runtime: "laptop", hash: h }, kind: "agent", status: "running", createdTs: Date.now(), lastTs: Date.now(), pendingApprovals: 0, saved: true, task: "Count to forty" }), [key, hash]);
    await emit({ kind: "agent", task: "Count to forty", model: "fake", maxSteps: 10 });
    await page.goto(server.url + `#/s/${encodeURIComponent(key)}`);
    const scroller = page.locator(".chat-transcript");
    await scroller.waitFor();
    const gap = () => scroller.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    const code = Array.from({ length: 40 }, (_, i) => `print("line ${i}")`).join("\n");
    await emit({ kind: "agent-step", step: 1, seq: 1, pending: true, tool: "python_exec", arguments: { code }, renderIn: { type: "python-in", mode: "script", code } });
    const head = page.locator('.astep.tool[data-astep-seq="1"] .astep-head');
    await head.waitFor();
    await head.click();
    let out = "";
    const more = async (n) => {
        for (let i = 0; i < n; i++) {
            out += `line ${out.length}\n`;
            await emit({ kind: "agent-step", step: 1, seq: 1, streamOutput: out });
            await page.waitForTimeout(60);
        }
    };
    await more(6);
    expect(await scroller.evaluate((el) => el.scrollHeight > el.clientHeight), "the page has somewhere to scroll").toBe(true);
    await expect.poll(gap, { timeout: 3000 }).toBeLessThan(40);
    // The reader's wheel, on the transcript itself (not the running step, whose gestures keep the follow anyway): up, then
    // back down to the bottom.
    const wheel = (dy, top) => scroller.evaluate((el, [d, t]) => { el.dispatchEvent(new WheelEvent("wheel", { deltaY: d, bubbles: true })); el.scrollTop = t === null ? el.scrollTop + d : el.scrollHeight; }, [dy, top]);
    await wheel(-300, null);
    await page.waitForTimeout(100);
    expect(await gap(), "the wheel up left the bottom").toBeGreaterThan(40);
    await wheel(600, "bottom");
    await page.waitForTimeout(50);
    const h0 = await scroller.evaluate((el) => el.scrollHeight);
    await more(8);
    expect(await scroller.evaluate((el) => el.scrollHeight) - h0, "the page grew after the wheel").toBeGreaterThan(40);
    await expect.poll(gap, { timeout: 3000 }).toBeLessThan(40);
    expect(errors, "no page errors").toEqual([]);
});

// --- what a remote client is not offered ---

test("the Run state panel is not offered here: it reads this browser's own runs, and a remote client has none", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CHAT)}`);
    await page.locator(".chat-gear-btn").first().click();
    // Panels may be offered for other reasons; whichever it lists, the run's state is not among them.
    const panels = page.getByRole("menuitem", { name: "Panels" });
    if (await panels.count()) await panels.click();
    await expect(page.getByRole("menuitemcheckbox", { name: /Run state/ })).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

// --- a returned value, as text and as a tree ---

test("a returned value drawn as a tree is the size its text is, at the page's code size", async () => {
    const { page, errors } = await open(DESKTOP, "#s=laptop%3A3f9a0c21", { "view.calm": false });
    const step = page.locator('[data-astep-seq="1"]');
    if (!(await step.getAttribute("class")).includes("open")) await step.locator(".astep-head, summary, [role=button]").first().click();
    const cell = step.locator(".r-py-val");
    const fs = (loc) => loc.evaluate((el) => getComputedStyle(el).fontSize);
    const textFs = await fs(cell.locator("pre.code").first());
    await cell.getByRole("button", { name: "tree" }).click();
    // A `.jt-row` is 0.86em of what holds it, and the tree's box already carried the code size: the tree drew at 0.86
    // of the text it replaced.
    expect(await fs(cell.locator(".jt-value .jt-row").first())).toBe(textFs);
    expect(textFs).toBe(await page.evaluate(() => getComputedStyle(document.querySelector(".chat")).getPropertyValue("--code-fs").trim()));
    expect(errors).toEqual([]);
    await page.close();
});

// --- "This model sees images" on the start page, as the Commander offers it (docs/spec/FILE_ATTACHMENTS.md) ---

test("the start page offers 'This model sees images' for a model whose vision is not reported, assumes it does, and remembers what the person says per model", async () => {
    const { page, errors } = await open(DESKTOP);
    const eye = page.locator(".chat-start-row .cmp-vis");
    const modelPill = page.getByRole("button", { name: /^Model:/ });
    const pickModel = async (name) => {
        await modelPill.click();
        await page.getByRole("listbox", { name: "Model" }).getByRole("option", { name }).click();
    };
    // The default (an Ollama model, whose vision is probed) and another local one: no toggle.
    await expect(modelPill).toHaveText("qwen3:32b");
    await expect(eye).toHaveCount(0);
    await pickModel(/gemma3:27b/);
    await expect(eye).toHaveCount(0);
    // A cloud model nobody said anything about: assumed to see images, drawn as the assumption.
    await pickModel(/gemini-flash-latest/);
    await expect(eye).toHaveAttribute("aria-pressed", "true");
    await expect(eye).toHaveClass(/assumed/);
    await expect(eye).toHaveAccessibleName("This model sees images");
    // The person says it does not: that is their word, and it stays across the kind and across another model.
    await eye.click();
    await expect(eye).toHaveAttribute("aria-pressed", "false");
    await expect(eye).not.toHaveClass(/assumed/);
    await pickKind(page, "Chat");
    await expect(eye).toHaveAttribute("aria-pressed", "false");
    await pickKind(page, "Agent");
    await pickModel(/gemma3:27b/);
    await pickModel(/gemini-flash-latest/);
    await expect(eye).toHaveAttribute("aria-pressed", "false");

    const box = page.locator(".chat-start-box textarea");
    await box.fill("read the chart");
    await box.press("Enter");
    await expect.poll(async () => (await commands(page)).at(-1)).toMatchObject({ type: "agent.start", model: "litellm.google/gemini-flash-latest" });
    expect((await commands(page)).at(-1)).not.toHaveProperty("vision");

    // The word outlives the page: a reload still has it, and turning it back on is carried.
    await page.goto(server.url);
    await pickModel(/gemini-flash-latest/);
    await expect(eye).toHaveAttribute("aria-pressed", "false");
    await eye.click();
    await box.fill("read the chart again");
    await box.press("Enter");
    await expect.poll(async () => (await commands(page)).at(-1)).toMatchObject({ type: "agent.start", task: "read the chart again", vision: true });

    // A chat asks the same question of its model, and the stored word needs no second click.
    await page.goto(server.url);
    await pickKind(page, "Chat");
    await pickModel(/gemini-flash-latest/);
    await expect(eye).toHaveAttribute("aria-pressed", "true");
    await box.fill("what is in it");
    await box.press("Enter");
    await expect.poll(async () => (await commands(page)).at(-1)).toMatchObject({ type: "chat.start", text: "what is in it", vision: true });
    expect(errors).toEqual([]);
    await page.close();
});

// --- the composer's send hint ---

test("the send hint, once typed past, keeps its line's height and gives up its width", async () => {
    const { page, errors } = await open(DESKTOP, `#/s/${encodeURIComponent(CHAT)}`);
    const hint = page.locator(".composer-foot .chint");
    await expect(hint).toBeVisible();
    const foot = page.locator(".composer-foot");
    const before = await foot.evaluate((el) => el.getBoundingClientRect().height);
    expect(await hint.evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThan(50);
    await page.locator(".composer .cinput").fill("x");
    // What follows the hint on its line (the run's token figures) must start the line, not wait where the hint ended.
    await expect.poll(() => hint.evaluate((el) => el.getBoundingClientRect().width)).toBe(0);
    expect(await foot.evaluate((el) => el.getBoundingClientRect().height)).toBe(before);
    expect(errors).toEqual([]);
    await page.close();
});

// --- the fold rail: the line down an open call or an embedded output closes it, as an open group's does ---

test("an open call's rail says what it does and closes it, through the same eased close", async () => {
    const { page, errors } = await open(DESKTOP, "#s=laptop%3A3f9a0c21");
    const step = page.locator('[data-astep-seq="1"]');
    await step.locator(".astep-head").click();
    await expect(step).toHaveClass(/open/);
    const rail = step.locator(".astep-body > .fold-rail");
    await rail.hover();
    await expect(page.locator(".cursor-tip")).toHaveText("Collapse this call");
    await rail.click();
    // The body is held for the close animation, then goes: the same two beats the header's own toggle has.
    await expect(step.locator(".astep-body.closing")).toHaveCount(1);
    await expect(step.locator(".astep-body")).toHaveCount(0);
    await expect(step).not.toHaveClass(/open/);
    expect(errors).toEqual([]);
    await page.close();
});

test("an embedded output's rail folds it to one row naming it, without jumping to its step, and the row opens it again", async () => {
    const { page, errors } = await open(DESKTOP, "#s=laptop%3A5e6f7a80");
    const answer = page.locator(".answer-rendered").first();
    const embed = answer.locator(".tok-block").filter({ has: page.locator(".r-df-table") });
    await expect(embed).toHaveCount(1);
    await embed.scrollIntoViewIfNeeded();
    const rail = embed.locator(".fold-rail");
    await rail.hover();
    await expect(page.locator(".cursor-tip")).toHaveText("Collapse this output");
    await rail.click();
    await expect(answer.locator(".tok-body.closing")).toHaveCount(1);
    const folded = answer.locator(".tok-folded");
    await expect(folded).toHaveText("Every fare, cheapest first");
    await expect(answer.locator(".r-df-table")).toHaveCount(0);
    // Folding is not following: the row is still in front of the reader, and no step was opened for them. (Not the
    // scroll offset: a transcript pinned to its bottom moves up by itself when the answer gets shorter.)
    await expect(folded).toBeInViewport();
    await expect(page.locator(".astep.tool.open")).toHaveCount(0);

    // The row leaves over the calm view's collapse beat before the body comes back, and the body's open lasts a fraction of a
    // second: a poll can fall either side of it, so a frame watcher records that it was ever there.
    await page.evaluate(() => { window.__opened = false; const f = () => { if (document.querySelector(".tok-body.opening")) window.__opened = true; else if (!window.__opened) requestAnimationFrame(f); }; f(); });
    await folded.click();
    await expect(answer.locator(".r-df-table")).toHaveCount(1);
    await page.waitForFunction(() => window.__opened === true);
    // …and by keyboard, which the rail is not: the folded row is a button of its own.
    await answer.locator(".tok-block .fold-rail").first().click();
    await answer.locator(".tok-folded").focus();
    await page.keyboard.press("Enter");
    await expect(answer.locator(".tok-folded")).toHaveCount(0);
 });

// --- the input box stacks once a line would wrap beside its controls ---

test("a paragraph gets the box's full width, the controls drop under it, and a short line brings them back", async () => {
    const { page, errors } = await open(DESKTOP, `#/s/${encodeURIComponent(CHAT)}`);
    const row = page.locator(".composer .composer-row");
    const box = row.locator(".cinput");
    // "Attach a file" where the runtime takes text files too (`capabilities.attachFiles`), else "Attach an image".
    const attach = row.getByRole("button", { name: /^Attach (an image|a file)$/ });
    const rect = (loc) => loc.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
    await box.fill("a short line");
    await expect(row).not.toHaveClass(/stacked/);
    const inline = await rect(box);

    await box.fill("a paragraph long enough that it can no longer sit on one line beside the attach button, the model and send, so it wraps ".repeat(2));
    await expect(row).toHaveClass(/stacked/);
    const [wide, plus, r] = [await rect(box), await rect(attach), await rect(row)];
    expect(wide.w).toBeGreaterThan(inline.w + 60);
    expect(wide.w).toBeGreaterThan(r.w - 40);
    // The text sits ABOVE the controls, and send stays at the right.
    expect(plus.y).toBeGreaterThanOrEqual(wide.y + wide.h - 2);
    const send = await rect(row.getByRole("button", { name: /^(Send|Stop the run)$/ }));
    expect(send.x + send.w).toBeGreaterThan(r.x + r.w - 60);
    // The caret stays in the box through the switch: it is reordered, never remounted.
    await expect(box).toBeFocused();

    // Back to a line that fits: one row again. And a newline stacks however short the text is.
    await box.fill("short again");
    await expect(row).not.toHaveClass(/stacked/);
    await box.fill("two\nlines");
    await expect(row).toHaveClass(/stacked/);
    await box.fill("");
    await expect(row).not.toHaveClass(/stacked/);
    expect(errors).toEqual([]);
    await page.close();
});

// The PLACEHOLDER is not text. Chrome counts a wrapped placeholder in an empty textarea's `scrollHeight`, so at a width
// where it wraps beside the controls the box stacked, an empty stacked box unstacks, and the two flipped every render:
// the composer, and the transcript above it, jumped up and down for as long as the box stayed empty. A placeholder long
// enough to wrap at any width stands in for the screen size that showed it.
test("an empty box whose placeholder would wrap stays on one row, still", async () => {
    const { page, errors } = await open(DESKTOP, `#/s/${encodeURIComponent(CHAT)}`);
    const row = page.locator(".composer .composer-row");
    const box = row.locator(".cinput");
    await box.evaluate((el) => { el.placeholder = "Send a message to continue, ".repeat(6); });
    // An edit makes the box re-measure, and clearing it leaves it empty with only the placeholder in it.
    await box.fill("x");
    await row.evaluate((el) => {
        window.__flips = 0;
        new MutationObserver(() => { window.__flips++; }).observe(el, { attributes: true, attributeFilter: ["class"] });
    });
    await box.fill("");
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.__flips)).toBeLessThanOrEqual(1);
    await expect(row).not.toHaveClass(/stacked/);
    // …and the placeholder stays on one line: the empty box is no taller than one line of text.
    const empty = await box.evaluate((el) => el.getBoundingClientRect().height);
    await box.fill("x");
    expect(empty).toBeLessThanOrEqual(await box.evaluate((el) => el.getBoundingClientRect().height));
    expect(errors).toEqual([]);
    await page.close();
});

// The way it was found: resizing the window across 760px (NARROW_PX), where the page switches between one pane and two
// and draws the session's composer again, empty. Just above it the two-pane composer is narrow enough for the
// placeholder to wrap. Down to phone width and back up, each width held long enough for a loop to show.
test("resizing the window across the pane breakpoint never sets the empty box flipping", async () => {
    const { page, errors } = await open({ width: 960, height: 800 }, `#/s/${encodeURIComponent(CHAT)}`);
    await expect(page.locator(".composer .cinput")).toBeVisible();
    await page.evaluate(() => {
        window.__flips = 0;
        new MutationObserver((ms) => { for (const m of ms) if (m.target.classList?.contains("composer-row")) window.__flips++; })
            .observe(document.body, { attributes: true, attributeFilter: ["class"], subtree: true });
    });
    const flips = [];
    const widths = [];
    for (let w = 900; w >= 600; w -= 20) widths.push(w);
    for (const w of [...widths, ...[...widths].reverse()]) {
        await page.setViewportSize({ width: w, height: 800 });
        const before = await page.evaluate(() => window.__flips);
        await page.waitForTimeout(150);
        flips.push([w, (await page.evaluate(() => window.__flips)) - before]);
    }
    expect(flips.filter(([, n]) => n > 1), "widths where the box kept flipping").toEqual([]);
    expect(errors).toEqual([]);
    await page.close();
});

test("the busy view draws no fold rails: it keeps the panel's own disclosures", async () => {
    const { page, errors } = await open(DESKTOP, "#s=laptop%3A5e6f7a80", { "view.calm": false });
    await page.locator('[data-astep-seq="1"] .astep-head').click();
    await expect(page.locator('[data-astep-seq="1"]')).toHaveClass(/open/);
    await expect(page.locator(".fold-rail")).toHaveCount(0);
});

// --- the page's own text weights ---

test("normal text is light and emphasis medium, not the browser's 400 and 700", async () => {
    const { page, errors } = await open(DESKTOP, `#/s/${encodeURIComponent(CHAT)}`);
    const weight = (sel) => page.evaluate((s) => getComputedStyle(document.querySelector(s)).fontWeight, sel);
    expect(await weight("body")).toBe("300");
    expect(await weight(".md p")).toBe("300");
    expect(await weight(".md strong")).toBe("500");
    // Anything with an explicit weight of its own keeps it: a title is still a title against a 300 body.
    expect(await weight(".row-title")).toBe("500");
    expect(errors).toEqual([]);
    await page.close();
});

// --- a bad ending's list dot: there until this device has shown you the session ---

test("a capped session's list dot goes once it has been open here and stays gone across a reload; an unopened one, and a running one, keep theirs", async () => {
    // The demo world stamps its sessions from `Date.now()` at load, so a reload would make every session newer than
    // its mark, as if each had moved on. A real session's stamps are fixed; a fixed clock makes these so too.
    const page = await browser.newPage({ viewport: DESKTOP });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.clock.setFixedTime(new Date("2026-10-19T12:00:00Z"));
    await page.goto(server.url);
    await page.locator(".chat").waitFor();
    const shown = (key) => page.locator(`.chat-row[data-session="${key}"] .dot`).last().evaluate((e) => getComputedStyle(e).visibility);
    // The UPGRADE: nothing stored, so every bad ending shows its dot, as it did before.
    await expect.poll(() => shown(CAPPED)).toBe("visible");
    await expect.poll(() => shown(CAPPED_HERE)).toBe("visible");

    await row(page, CAPPED).click();
    await expect.poll(() => shown(CAPPED)).toBe("hidden");
    expect(await shown(CAPPED_HERE)).toBe("visible");
    // A run still working is not news to be read: opening it leaves its dot.
    await row(page, WATCHED).click();
    await page.waitForTimeout(300);
    expect(await shown(WATCHED)).toBe("visible");

    // Back with no session open (the hash would open one, which would mark it again): the mark was stored.
    await page.goto(server.url);
    await page.locator(".chat").waitFor();
    await expect(page.locator(".chat-row.active")).toHaveCount(0);
    await expect.poll(() => shown(CAPPED_HERE)).toBe("visible");
    expect(await shown(CAPPED)).toBe("hidden");
    // The status words stay: only the dot that says "look" went.
    await expect(page.locator(`.chat-row[data-session="${CAPPED}"] .chat-status`).last()).toHaveText("stopped at its step cap");
    expect(errors).toEqual([]);
    await page.close();
});

// --- an idle page animates nothing forever ---

test("a busy session's list dot pulses when it appears, then rests at full colour; nothing on the idle page animates forever", async () => {
    const { page, errors } = await open(DESKTOP);
    const dot = page.locator(".chat-list .dot.pending").first();
    await expect(dot).toBeVisible();
    expect(await dot.evaluate((d) => getComputedStyle(d).animationName), "it still draws the eye").toBe("pulse");
    // Three one-second pulses, and then it is still: the page has nothing left to composite.
    await expect.poll(() => page.evaluate(() => document.getAnimations()
        .filter((a) => a.playState === "running" && a.effect?.getTiming().iterations === Infinity)
        .map((a) => `${a.animationName} on ${a.effect?.target?.className}`)), { timeout: 6000 }).toEqual([]);
    await expect.poll(() => dot.evaluate((d) => getComputedStyle(d).opacity), { timeout: 6000, message: "it rests at full colour" }).toBe("1");
    expect(errors).toEqual([]);
    await page.close();
});

// --- the composer's usage figure follows the session while it is open ---

// The footer's figure is the LATEST sample's prompt+completion. It is drawn by the composer, a child of the open
// pane, and must move when a new sample arrives on the open session, not only after the session is left and re-opened.
test("an open chat session's footer usage figure follows a new usage sample without re-opening", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CHAT)}`);
    const gauge = page.locator(".composer-foot .usage-gauge");
    await expect(gauge.locator(".tt-pop")).toContainText("236");
    for (const [turn, tokens] of [[1, 300], [2, 350], [3, 399]]) {
        await page.evaluate(([k, turn, tokens]) => {
            const hash = k.split(":")[1], ts = Date.now() + turn * 10;
            const base = { id: `${hash}-${turn}`, ts, save: true, session: { hash, turn } };
            globalThis.__chatFake.emit(k, { ...base, kind: "chat", streaming: false,
                request: { model: "qwen3:32b", extend: null, messages: [{ role: "user", content: `again ${turn}` }], images: null, toolIds: null, schema: false, think: null, maxTokens: null },
                config: { system: null, model: "qwen3:32b", think: null, schema: false, toolIds: null, maxTokens: null, save: true } });
            globalThis.__chatFake.emit(k, { ...base, ts: ts + 1, kind: "chat-result", model: "qwen3:32b", extend: null, reasoning: null, sources: null, structured: false,
                usage: { promptTokens: tokens - 10, completionTokens: 10, totalTokens: tokens }, content: `answer ${turn}` });
        }, [CHAT, turn, tokens]);
    }
    await expect(page.getByText("answer 3")).toBeVisible();
    // The demo's model has no known window, so the bare figure and the tooltip both carry the number.
    await expect(page.locator(".composer-foot .usage-total")).toHaveText("399 tok");
    await expect(gauge.locator(".tt-pop")).toContainText("399 tokens in context");
    expect(errors).toEqual([]);
    await page.close();
});

// --- background tasks on a row, and the banner for a run with no tab ---

const setBackground = (page, key, background) => page.evaluate(([k, b]) => globalThis.__chatFake.updateSummary(k, { background: b }), [key, background]);

test("a row marks its background tasks in both views, and draws nothing for a lone noTab or no field at all", async () => {
    for (const calm of [false, true]) {
        const { page, errors } = await open(DESKTOP, "", { "view.calm": calm });
        // UPGRADE: the demo's rows carry no `background`, as the index wrote them before it existed.
        await expect(row(page, CAPPED).locator(".chat-task-mark")).toHaveCount(0);
        await setBackground(page, CAPPED, { running: 2, waiting: 1 });
        await expect(row(page, CAPPED).locator(".chat-task-mark")).toHaveText("2 running · 1 result waiting");
        await setBackground(page, CAPPED, { running: 0, waiting: 0, noTab: true });
        await expect(row(page, CAPPED).locator(".chat-task-mark")).toHaveCount(0);
        expect(errors).toEqual([]);
        await page.close();
    }
});

test("a run with no tab shows a banner, keeps the composer, and the page chip beside send opens the attach form", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CAPPED)}`);
    // The demo runtime resumes with no tab (`detachedResume`), so a run whose tab closed keeps its composer, not the bar.
    await expect(page.locator(".chat-resume")).toHaveCount(0);
    await expect(page.locator(".composer .chat-pagepick-go")).toHaveText("page: none ▾");

    await setBackground(page, CAPPED, { running: 1, waiting: 0, noTab: true });
    await expect(page.locator(".chat-notab")).toContainText("This run has no tab. 1 running in background. A result is read at its next turn.");
    await expect(page.locator(".chat-notab")).toContainText("A message sent here starts its next turn, with no page.");
    // The banner says; the chip acts. "Bring it here" is gone.
    await expect(page.locator(".chat-notab button")).toHaveCount(0);
    await page.locator(".composer .chat-pagepick-go").click();
    await expect(page.locator(".chat-dialog h2")).toHaveText("Pick a tab");
    await expect(page.locator(".chat-dialog .tp-pill-tab")).toBeVisible();
    // Over the composer, not in its place: the bar stays under the backdrop.
    await expect(page.locator(".composer")).toBeVisible();
    expect(errors).toEqual([]);
    await page.close();
});

test("the attach form offers the tab picked last time when it opens again, and so does the start page", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CAPPED)}`);
    const pill = page.locator(".chat-dialog .tp-pill-tab");
    await page.locator(".composer .chat-pagepick-go").click();
    await expect(pill).toContainText("The front page");
    await pill.click();
    await page.locator(".tp-pop .tp-title", { hasText: "Your cart" }).click();
    await expect(pill).toContainText("Your cart");
    await page.locator(".chat-dialog-actions .btn", { hasText: "Cancel" }).click();
    await expect(page.locator(".chat-dialog")).toHaveCount(0);

    await page.reload();
    await page.locator(".composer .chat-pagepick-go").click();
    await expect(pill, "the pick outlives the dialog and a reload").toContainText("Your cart");
    await page.locator(".chat-dialog-actions .btn", { hasText: "Cancel" }).click();
    await page.goto(page.url().replace(/#.*$/, "#/"));
    await expect(page.getByRole("button", { name: /^Where it runs/ }), "one memory per runtime, shared with the start page").toContainText("Your cart");
    expect(errors).toEqual([]);
    await page.close();
});

test("a run whose tab closed, on the demo runtime (detachedResume), still says which page it was on and offers the composer and its chip, not the bar", async () => {
    const { page, errors } = await open(DESKTOP, `#/s/${encodeURIComponent(CAPPED)}`);
    // The twin of the closed-tab rows pinned to `beforeDetachedResume`: what the default runtime draws on the same state.
    await expect(page.locator(".chat-lede-sub .chat-page")).toHaveText("flights.example");
    await expect(page.locator(".chat-peek")).toHaveCount(0);
    await expect(page.locator(".chat-resume")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Resume on a page" })).toHaveCount(0);
    await expect(page.locator(".composer")).toBeVisible();
    await expect(page.locator(".composer .chat-pagepick-go")).toHaveText("page: none ▾");
    // One way forward, not two (the pinned row's rule): a send resumes it with no tab, so Continue is not offered.
    await expect(page.locator(".continue-wrap")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

test("UPGRADE: a runtime without detachedResume keeps the 'tab closed' bar and the banner's Bring it here", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CAPPED)}`);
    // The demo runtime's capabilities as a runtime from before step 4 sent them: `detached` meant `agent.start` only.
    await page.evaluate(() => globalThis.__chatFake.setRuntime("laptop", { capabilities: { chat: true, agent: true, tabs: true, detached: true, persistence: true } }));
    await expect(page.locator(".chat-resume")).toBeVisible();
    await expect(page.locator(".chat-pagepick")).toHaveCount(0);
    await setBackground(page, CAPPED, { running: 0, waiting: 0, noTab: true });
    await page.locator(".chat-notab .chat-resume-go").click();
    await expect(page.locator(".chat-dialog .tp-pill-tab")).toBeVisible();
    expect(errors).toEqual([]);
    await page.close();
});

test("the first send to a run whose tab closed resumes it with no tab; a refused resume keeps the text and sends nothing", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CAPPED)}`);
    const sent = async () => (await commands(page)).filter((c) => c.session?.hash === CAPPED.split(":")[1]).map((c) => c.type);
    // REFUSED: the runtime could not hold it. The composer keeps what was typed, and no `session.send` goes out.
    await page.evaluate(() => {
        const fake = globalThis.__chatFake, send = fake.send.bind(fake);
        fake.__send = send;
        fake.send = async (c, o) => (c.type === "session.resume" ? (fake.commands.push(c), { ok: false, error: { code: "failed", message: "this browser could not hold that session with no tab" } }) : send(c, o));
    });
    const box = page.locator(".composer .cinput");
    await box.fill("carry on from there");
    await box.press("Enter");
    await expect(box).toHaveValue("carry on from there");
    expect(await sent()).toEqual(["session.resume"]);

    // ACCEPTED: one press resumes it with no tab, then sends; the chip still reads no page.
    await page.evaluate(() => { const fake = globalThis.__chatFake; fake.send = fake.__send; });
    await box.press("Enter");
    await expect.poll(sent).toEqual(["session.resume", "session.resume", "session.send"]);
    await expect(box).toHaveValue("");
    await expect(page.locator(".chat-notab")).toContainText("This run has no tab.");
    await expect(page.locator(".composer .chat-pagepick-go")).toHaveText("page: none ▾");
    expect(errors).toEqual([]);
    await page.close();
});

test("the page chip waits for a running turn to end, and reads the tab's title on a run with a tab", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CAPPED)}`);
    await page.evaluate((k) => globalThis.__chatFake.updateSummary(k, { status: "running" }), CAPPED);
    await expect(page.locator(".composer .chat-pagepick-wait")).toHaveText("page: none · picking a tab waits for the turn to end");
    await expect(page.locator(".composer .chat-pagepick-go")).toHaveCount(0);
    await page.evaluate((k) => globalThis.__chatFake.updateSummary(k, { status: "capped", page: { url: "https://fares.example/search", title: "Fare search", tabId: 9 } }), CAPPED);
    // The demo runtime says `detachTab`, so a run with a tab opens the picker, whose "No tab" row detaches it.
    await expect(page.locator(".composer .chat-pagepick")).toHaveText("Fare search ▾");
    expect(errors).toEqual([]);
    await page.close();
});

test("the attach form on a run with a tab says what a detach keeps once No tab is chosen, and what a move keeps before", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CAPPED)}`);
    await page.evaluate((k) => globalThis.__chatFake.updateSummary(k, { status: "capped", page: { url: "https://fares.example/search", title: "Fare search", tabId: 9 } }), CAPPED);
    await page.locator(".composer .chat-pagepick").click();
    await expect(page.locator(".chat-dialog h2")).toHaveText("Pick a tab");
    const info = page.locator(".chat-dialog-title .appr-info"), lost = page.locator('[data-field="lost"]');
    await info.click();
    await expect(lost, "a move to another tab: the resume text").toContainText("approval grants");
    await page.locator(".chat-dialog .tp-pill-tab").click();
    await page.getByRole("option", { name: /^No tab/ }).click();
    // Leaving the tab is not moving to another: the tab keeps its page and its approvals, and the run takes its own things.
    await expect(lost).toContainText("The tab it leaves keeps its page and the approvals given in it");
    await expect(lost).not.toContainText("on the page you pick");
    expect(errors).toEqual([]);
    await page.close();
});

test("a device without the grant to resume gets no page picker and no Bring it here", async () => {
    const { page, errors } = await open(DESKTOP, `#s=${encodeURIComponent(CAPPED)}`);
    await page.evaluate(() => globalThis.__chatFake.setRuntime("laptop", { grants: [{ scope: "view" }] }));
    await setBackground(page, CAPPED, { running: 0, waiting: 0, noTab: true });
    await expect(page.locator(".chat-notab")).toHaveText("This run has no tab.");
    await expect(page.locator(".chat-pagepick-go")).toHaveCount(0);
    await expect(page.locator(".chat-notab button")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

test("a no-tab run whose composer is drawn says a message starts its next turn", async () => {
    const { page, errors } = await open(DESKTOP, `#/s/${encodeURIComponent(CAPPED_HERE)}`);
    // CAPPED_HERE has its tab, so canResume is false and the composer stands; noTab on it is the held-with-no-tab case.
    await setBackground(page, CAPPED_HERE, { running: 0, waiting: 0, noTab: true });
    await expect(page.locator(".chat-notab")).toHaveText(/This run has no tab\. A message sent here starts its next turn, with no page\./);
    await expect(page.locator(".composer")).toBeVisible();
    expect(errors).toEqual([]);
    await page.close();
});

test("a run that still has its tab keeps the composer and shows no banner", async () => {
    const { page, errors } = await open(DESKTOP, `#/s/${encodeURIComponent(CAPPED_HERE)}`);
    await expect(page.locator(".chat-notab")).toHaveCount(0);
    await expect(page.locator(".chat-resume")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

// --- the files panel: a plain file tree beside the chat, listed through the fake host with no chrome ---

test("files panel, desktop: closed until opened, a folder lists on opening, and the open state survives a reload", async () => {
    const { page, errors } = await open(DESKTOP, `#/s/${encodeURIComponent(CHAT)}`);
    const button = page.locator(".chat-files-btn");
    await expect(button).toBeVisible();
    await expect(button).toHaveAttribute("aria-label", /^\d+ files$/);
    await expect(page.locator(".fp")).toHaveCount(0);
    await button.click();
    await expect(page.locator(".fp")).toBeVisible();
    await page.locator(".fp-row", { hasText: "attached" }).first().click();
    // Each handle folder holds one file, so it is drawn as that file with its handle after the name (`only`), and opening attached/ lists nothing more.
    await expect(page.locator(".fp-row", { hasText: "report.pdf" }).first().locator(".fp-handle")).toHaveText("3fa91c2");
    await expect(page.locator(".fp-row", { hasText: "keys.env" }).locator(".fp-hidden")).toBeVisible();
    await expect(page.locator(".fp-row", { hasText: "keys.env" }).locator(".fp-handle")).toHaveText("c41d7a0");
    await expect(page.locator(".fp-row", { hasText: "quarterly report.txt" }).locator(".fp-sees")).toBeVisible();
    await expect(page.locator(".fp-ro"), "only attached/ itself differs from the writable root; nothing under it says so again").toHaveCount(1);
    await expect(page.locator(".fp-row", { hasText: "attached" }).first().locator(".fp-ro")).toHaveCount(1);
    const listed = (await page.evaluate(() => globalThis.__chatFake.commands)).filter((c) => c.type === "files.list" && c.limit !== 1).map((c) => c.path);
    expect(listed).toEqual(["", "attached"]);
    await page.reload();
    await page.locator(".chat").waitFor();
    await expect(page.locator(".fp")).toBeVisible();
    await page.locator(".fp-close").click();
    await expect(page.locator(".fp")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

test("files panel menu: Hide marks the row at once, Show asks first and then clears it, and a default-hidden file is shown by a show rule", async () => {
    const { page, errors } = await open(DESKTOP, `#/s/${encodeURIComponent(CHAT)}`);
    await page.locator(".chat-files-btn").click();
    await page.locator(".fp-row", { hasText: "agent" }).first().click();
    const out = page.locator(".fp-row-wrap", { hasText: "out.json" });
    await out.hover();
    await out.locator(".fp-more-btn").click();
    await page.locator(".fp-menu .chat-menu-item", { hasText: "Hide from the model" }).click();
    await expect(out.locator(".fp-hidden")).toBeVisible();
    await out.hover();
    await out.locator(".fp-more-btn").click();
    await page.locator(".fp-menu .chat-menu-item", { hasText: "Show to the model" }).click();
    await expect(page.locator(".chat-dialog")).toContainText("The model can read out.json from its next cell.");
    await page.locator(".chat-dialog .btn.primary").click();
    await expect(page.locator(".chat-dialog")).toContainText("nothing else hides it");
    await page.locator(".chat-dialog .btn.primary").click();
    await expect(page.locator(".chat-dialog")).toHaveCount(0);
    await expect(out.locator(".fp-hidden")).toHaveCount(0);
    await page.locator(".fp-row", { hasText: "attached" }).first().click();
    const keys = page.locator(".fp-row-wrap", { hasText: "keys.env" });
    await keys.hover();
    await keys.locator(".fp-more-btn").click();
    await page.locator(".fp-menu .chat-menu-item", { hasText: "Show to the model" }).click();
    await page.locator(".chat-dialog .btn.primary").click();
    await expect(keys.locator(".fp-hidden")).toHaveCount(0);
    const sent = (await page.evaluate(() => globalThis.__chatFake.commands)).filter((c) => c.type === "policy.files").map(({ op, effect, source, confirm }) => ({ op, effect, source, confirm }));
    expect(sent).toEqual([
        { op: "add", effect: "hide", source: "/files/agent/out.json", confirm: undefined },
        { op: "remove", effect: undefined, source: undefined, confirm: undefined },
        { op: "remove", effect: undefined, source: undefined, confirm: true },
        { op: "add", effect: "show", source: "/files/attached/c41d7a0/keys.env", confirm: undefined },
    ]);
    expect(errors).toEqual([]);
    await page.close();
});

test("files panel, phone width: the header holds the button and does not overflow, and the panel opens over the chat", async () => {
    const { page, errors } = await open(PHONE, `#/s/${encodeURIComponent(CHAT)}`);
    await expect(page.locator(".chat-files-btn")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.locator(".chat-files-btn").click();
    await expect(page.locator(".fp.narrow")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(errors).toEqual([]);
    await page.close();
});
