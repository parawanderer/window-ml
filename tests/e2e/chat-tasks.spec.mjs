// THE BACKGROUND-TASK LIST ON THE CHAT PAGE: the `#/tasks` page and a session summary's tasks tab, against the web build's
// fixture feed (src/chat/task-fixture.ts, `window.__chatTasks`: its rows, its recorded Stops, the ids it will not confirm).
// docs/spec/CHAT_PAGE.md, "Background tasks"; docs/spec/SESSION_SUMMARY.md, "Tasks tab".
import { test, expect, chromium } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { serveStatic } from "./static-server.mjs";

const ROOT = path.resolve(process.env.E2E_DIST_WEB || "dist-web");
const DESKTOP = { width: 1280, height: 800 };
const WAITING = "laptop:3f9a0c21", CHAT = "laptop:7b21d4e8", WATCHED = "lab-box:1d2e3f40";

let server, browser;
test.beforeAll(async () => {
    test.skip(!fs.existsSync(path.join(ROOT, "chat.js")), `no web build at ${ROOT} (npm run build)`);
    server = await serveStatic(ROOT);
    browser = await chromium.launch({ channel: "chromium" });
});
test.afterAll(async () => { await browser?.close(); server?.close(); });

async function open(hash = "", viewport = DESKTOP) {
    const page = await browser.newPage({ viewport });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(server.url + hash);
    await page.locator(".chat").waitFor();
    return { page, errors };
}
const calls = (page) => page.evaluate(() => globalThis.__chatTasks.calls.map((c) => c.id));
const rowOf = (page, id) => page.locator(`.task-row[data-task="${id}"]`);

// --- the page: groups, filters, the address ---

test("tasks page: a header per session, linked while the session is listed, text when it is gone", async () => {
    const { page, errors } = await open("#/tasks");
    await expect(page.locator(".task-row")).toHaveCount(8);
    const heads = page.locator(".task-group-head");
    await expect(heads).toHaveCount(3);
    await expect(heads.nth(0).locator("button.chat-link")).toHaveCount(1);
    await expect(heads.nth(2).locator("button, a")).toHaveCount(0);
    await expect(heads.nth(2)).toHaveText("Local preview server");
    await expect(rowOf(page, "t4").locator(".task-status")).toHaveText("failed, exit 2");
    await expect(rowOf(page, "t7").locator(".task-status")).toHaveText("not confirmed stopped");
    await expect(rowOf(page, "t5").locator(".task-survives")).toHaveCount(1);
    await expect(rowOf(page, "t3").locator(".task-waiting")).toHaveText("Result not read yet");
    expect(errors).toEqual([]);
    await page.close();
});

test("tasks page: filters narrow the rows and never rewrite the address; #/tasks/<status> presets one", async () => {
    const { page, errors } = await open("#/tasks");
    await page.getByRole("button", { name: "running", exact: true }).click();
    await expect(page.locator(".task-row")).toHaveCount(4);
    await page.locator(".task-find").fill("rsync");
    await expect(page.locator(".task-row")).toHaveCount(1);
    expect(new URL(page.url()).hash).toBe("#/tasks");
    await page.locator(".task-find").fill("nothing like it");
    await expect(page.locator(".chat-set-lede")).toHaveText("No tasks match.");
    await page.close();
    const p2 = await open("#/tasks/failed");
    await expect(p2.page.locator(".task-row")).toHaveCount(1);
    await expect(p2.page.getByRole("button", { name: "failed", exact: true })).toHaveAttribute("aria-pressed", "true");
    await p2.page.getByRole("button", { name: "done", exact: true }).click();
    await expect(p2.page.locator(".task-row")).toHaveCount(2);
    expect(new URL(p2.page.url()).hash).toBe("#/tasks/failed");
    expect([...errors, ...p2.errors]).toEqual([]);
    await p2.page.close();
});

// --- Stop ---

test("stop: asks only when it may reset Python, and the confirm names that cost; other stops go at once", async () => {
    const { page, errors } = await open("#/tasks");
    await rowOf(page, "t1").locator(".task-stop").click();
    await expect(page.locator(".chat-dialog")).toHaveCount(0);
    await expect.poll(() => calls(page)).toEqual(["t1"]);
    await expect(rowOf(page, "t1").locator(".task-status")).toHaveText("cancelled");
    await rowOf(page, "t2").locator(".task-stop").click();
    await expect(page.locator(".chat-dialog")).toContainText("the run's Python names are lost");
    await expect(page.locator(".chat-dialog")).toHaveCount(1);
    await page.locator(".chat-dialog").getByRole("button", { name: "Cancel" }).click();
    expect(await calls(page)).toEqual(["t1"]);
    await rowOf(page, "t2").locator(".task-stop").click();
    await page.locator(".chat-dialog").getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(() => calls(page)).toEqual(["t1", "t2"]);
    expect(errors).toEqual([]);
    await page.close();
});

test("stop: a stop the runtime does not confirm shows the row as not confirmed stopped", async () => {
    const { page, errors } = await open("#/tasks");
    await page.evaluate(() => globalThis.__chatTasks.unconfirmed.add("t5"));
    await rowOf(page, "t5").locator(".task-stop").click();
    await expect(rowOf(page, "t5").locator(".task-status")).toHaveText("not confirmed stopped");
    await expect(rowOf(page, "t5").locator(".task-stop")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

test("stop all: asks once with the count and the Python line, and stops exactly the running rows shown", async () => {
    const { page, errors } = await open("#/tasks");
    await page.getByRole("button", { name: "Stop all running" }).click();
    await expect(page.locator(".chat-dialog h2")).toHaveText("Stop 4 running tasks?");
    await expect(page.locator(".chat-dialog")).toContainText("1 of them may reset Python");
    await expect(page.locator(".chat-dialog")).toHaveCount(1);
    await page.locator(".chat-dialog").getByRole("button", { name: "Cancel" }).click();
    await page.locator(".task-find").fill("rsync");
    await page.getByRole("button", { name: "Stop all running" }).click();
    await expect(page.locator(".chat-dialog h2")).toHaveText("Stop 1 running task?");
    await expect(page.locator(".chat-dialog")).not.toContainText("Python");
    await page.locator(".chat-dialog").getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(() => calls(page)).toEqual(["t5"]);
    expect(errors).toEqual([]);
    await page.close();
});

test("stop all: a row that ended after the confirm opened is skipped, and not reported as unconfirmed", async () => {
    const { page, errors } = await open("#/tasks");
    await page.getByRole("button", { name: "Stop all running" }).click();
    await expect(page.locator(".chat-dialog h2")).toHaveText("Stop 4 running tasks?");
    await page.evaluate(() => {
        const t = globalThis.__chatTasks;
        const r = t.rows.find((x) => x.id === "t8"); r.status = "done"; r.end = { ms: Date.now(), code: 0 };
        t.rows.unshift({ ...t.rows.find((x) => x.id === "t1"), id: "t-new", startedMs: Date.now() });   // started after the count was shown
    });
    await expect(rowOf(page, "t8").locator(".task-status")).toHaveText("done", { timeout: 5000 });   // the next poll
    await expect(rowOf(page, "t-new")).toHaveCount(1);
    await page.locator(".chat-dialog").getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(() => calls(page)).toEqual(["t1", "t2", "t5"]);
    expect(await calls(page), "a task that started after the count was shown is not stopped").not.toContain("t-new");
    await expect(page.locator(".task-report")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});

// --- what a row draws as text, and what a link may do ---

test("red-team: a summary, a gone session's title, the filter's input and an exit code are drawn as text, never markup or a link", async () => {
    const { page, errors } = await open("#/tasks");
    await page.evaluate(() => {
        const t = globalThis.__chatTasks;
        const base = t.rows[0];
        t.rows = [
            { ...base, id: "h1", summary: "<img src=x onerror=\"window.__pwned=1\"><b>bold</b>" },
            { ...base, id: "h2", summary: "[open](window-ml:tasks) and window-ml:s/laptop:3f9a0c21/summary/tasks and https://evil.example" },
            { ...base, id: "h3", summary: "‮exe.txt bidi override" },
            { ...base, id: "h6", summary: "[open](https://evil.example) **b** $x$ `code`" },
            { ...base, id: "h4", status: "failed", end: { ms: Date.now(), code: "<i>2</i>" } },
            { ...base, id: "h5", owner: { session: "laptop:0ddba115", run: "r9", step: null, gone: true, title: "<a href=\"https://evil.example\">click</a>" } },
        ];
    });
    await expect(page.locator(".task-row")).toHaveCount(6);
    const list = page.locator(".chat-tasks");
    // THE TIPS, hovered: a summary's tip is the same text, never Markdown (a string tip would go through mdInline).
    for (const id of ["h1", "h2", "h3", "h6"]) {
        await rowOf(page, id).locator(".task-sum").hover();
        const tip = page.locator(".cursor-tip");
        await expect(tip).toBeVisible();
        await expect(tip.locator("a, strong, em, code, img, b, .katex, .md-addr")).toHaveCount(0);
        expect(await tip.textContent()).toBe(await rowOf(page, id).locator(".task-sum").textContent());
        await page.mouse.move(0, 0);
    }
    await expect(list.locator(".task-sum img, .task-sum b, .task-sum a, .task-sum .md-addr, .task-group-head a, .task-status i")).toHaveCount(0);
    await expect(rowOf(page, "h1").locator(".task-sum")).toHaveText("<img src=x onerror=\"window.__pwned=1\"><b>bold</b>");
    await expect(rowOf(page, "h4").locator(".task-status")).toHaveText("failed", { useInnerText: true });
    await expect(page.locator(".task-gone")).toHaveText("<a href=\"https://evil.example\">click</a>");
    await page.locator(".task-find").fill("<img src=y onerror=\"window.__pwned=2\">");
    await expect(page.locator(".chat-set-lede")).toHaveText("No tasks match.");
    expect(await page.evaluate(() => globalThis.__pwned)).toBeUndefined();
    expect(await calls(page)).toEqual([]);
    expect(errors).toEqual([]);
    await page.close();
});

test("links never cancel: the run link and a session header open the session, and nothing is stopped", async () => {
    const { page, errors } = await open("#/tasks");
    await rowOf(page, "t1").locator("button.task-owner").click();
    await expect(page.locator(".chat-transcript")).toBeVisible();
    await expect.poll(() => new URL(page.url()).hash).toBe(`#/s/${encodeURIComponent(WAITING)}`);
    expect(await calls(page)).toEqual([]);
    expect(errors).toEqual([]);
    await page.close();
});

// --- the summary's tasks tab, by address ---

test("tasks tab: its address opens the session's summary on it; switching tabs and closing write the address back", async () => {
    const { page, errors } = await open(`#/s/${encodeURIComponent(WAITING)}/summary/tasks`);
    const dlg = page.locator(".chat-dialog");
    await expect(dlg.getByRole("tab", { name: "Tasks" })).toHaveAttribute("aria-selected", "true");
    const depth = await page.evaluate(() => history.length);
    await expect(dlg.locator(".task-row")).toHaveCount(4);
    await expect(dlg.getByRole("button", { name: "Stop all running" })).toHaveCount(0);
    await dlg.getByRole("tab", { name: "Summary" }).click();
    await expect.poll(() => new URL(page.url()).hash).toBe(`#/s/${encodeURIComponent(WAITING)}/summary`);
    await dlg.getByRole("button", { name: "Close" }).click();
    await expect.poll(() => new URL(page.url()).hash).toBe(`#/s/${encodeURIComponent(WAITING)}`);
    expect(await page.evaluate(() => history.length), "a tab switch and a close replace the entry; Back does not reopen it").toBe(depth);
    await page.close();
    const p2 = await open(`#/s/${encodeURIComponent(CHAT)}/summary/tasks`);
    await expect(p2.page.locator(".chat-dialog .task-row")).toHaveCount(3);
    expect([...errors, ...p2.errors]).toEqual([]);
    await p2.page.close();
});

// --- the nav's button and other runtimes ---

test("tasks button: drawn only while a session of the feed's runtime reports background work, counting only its running", async () => {
    const { page, errors } = await open("");
    await expect(page.locator(".chat-tasks-btn")).toHaveCount(0);
    await page.evaluate((x) => globalThis.__chatFake.updateSummary(x, { background: { running: 5, waiting: 0 } }), WATCHED);
    await page.waitForTimeout(300);
    await expect(page.locator(".chat-tasks-btn"), "another runtime's work draws no button").toHaveCount(0);
    await page.evaluate(([w, x]) => {
        globalThis.__chatFake.updateSummary(w, { background: { running: 2, waiting: 1 } });
        globalThis.__chatFake.updateSummary(x, { background: { running: 5, waiting: 0 } });
    }, [WAITING, WATCHED]);
    const btn = page.locator(".chat-tasks-btn").first();
    await expect(btn).toHaveAttribute("aria-label", "Background tasks, 2 running");
    await btn.click();
    await expect(page.locator(".chat-tasks")).toBeVisible();
    await expect(page.locator(".task-others")).toHaveText("Tasks on other runtimes are not listed here.");
    expect(new URL(page.url()).hash).toBe("#/tasks");
    expect(errors).toEqual([]);
    await page.close();
});

// --- the feed: asked only while the list is on screen, and on this client's clock ---

const listed = (page) => page.evaluate(() => globalThis.__chatTasks.listed);

test("feed: nothing is asked while the document is hidden, and asking resumes when it is shown", async () => {
    const { page, errors } = await open("#/tasks");
    await expect(page.locator(".task-row")).toHaveCount(8);
    await page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => true }); document.dispatchEvent(new Event("visibilitychange")); });
    const before = await listed(page);
    await page.waitForTimeout(2600);
    expect(await listed(page), "no poll while hidden").toBe(before);
    await page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => false }); document.dispatchEvent(new Event("visibilitychange")); });
    await expect.poll(() => listed(page)).toBeGreaterThan(before);
    expect(errors).toEqual([]);
    await page.close();
});

test("feed: a request in flight when the document hides schedules no next one when it answers", async () => {
    const { page, errors } = await open("#/tasks");
    await expect(page.locator(".task-row")).toHaveCount(8);
    const first = await listed(page);
    await page.evaluate(() => { const t = globalThis.__chatTasks; t.hold = new Promise((r) => { globalThis.__releaseList = r; }); });
    await expect.poll(() => listed(page), { timeout: 5000 }).toBeGreaterThan(first);
    await page.evaluate(() => { Object.defineProperty(document, "hidden", { configurable: true, get: () => true }); document.dispatchEvent(new Event("visibilitychange")); });
    await page.evaluate(() => { globalThis.__chatTasks.hold = null; globalThis.__releaseList(); });
    const held = await listed(page);
    await page.waitForTimeout(2600);
    expect(await listed(page), "the held request answered while hidden: no poll after it").toBe(held);
    expect(errors).toEqual([]);
    await page.close();
});

test("feed: nothing is asked once the list is gone: the summary closed, or the page left", async () => {
    const { page, errors } = await open(`#/s/${encodeURIComponent(WAITING)}/summary/tasks`);
    await expect(page.locator(".chat-dialog .task-row")).toHaveCount(4);
    await page.locator(".chat-dialog").getByRole("button", { name: "Close" }).click();
    await expect(page.locator(".chat-dialog")).toHaveCount(0);
    let before = await listed(page);
    await page.waitForTimeout(2600);
    expect(await listed(page), "the tab unmounted: no poll").toBe(before);
    await page.evaluate(() => { location.hash = "#/tasks"; });
    await expect(page.locator(".task-row")).toHaveCount(8);
    await page.evaluate(() => { location.hash = ""; });
    await expect(page.locator(".chat-tasks")).toHaveCount(0);
    before = await listed(page);
    await page.waitForTimeout(2600);
    expect(await listed(page), "the page left: no poll").toBe(before);
    expect(errors).toEqual([]);
    await page.close();
});

test("feed: elapsed is drawn on this client's clock when the runtime's runs behind it", async () => {
    const { page, errors } = await open("#/tasks");
    await expect(page.locator(".task-row")).toHaveCount(8);
    await page.evaluate(() => {
        const t = globalThis.__chatTasks, skew = -5 * 60_000;   // the runtime's clock is five minutes behind this one
        t.skewMs = skew;
        t.rows = [{ ...t.rows[0], id: "sk", startedMs: Date.now() + skew - 60_000 }];   // started a minute ago, by the runtime's clock
    });
    await expect(page.locator(".task-row")).toHaveCount(1);
    await expect(rowOf(page, "sk").locator(".task-elapsed")).toHaveText(/^1m( \d+s)?$/);
    expect(errors).toEqual([]);
    await page.close();
});
