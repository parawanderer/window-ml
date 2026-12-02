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

// --- red team (e4): what a hostile page, link or model-written text must not get from this surface ---
//
// Three kinds of text here are not the person's: a task's summary and its session's title (written by the model or by
// the page the task ran on), a `kind` the protocol does not know (a runtime's), and prose (a model's reply, which may
// name an address). No one of them may become an element, a verb, or an answer the person did not give. A row that
// passes today is a pin on a property that holds; a row that fails is a defect, and the commit that adds it says so.
// docs/spec/LINKS.md, "threat 4/5"; docs/dev/chat-page.md.

const HOSTILE_MD = "[open](https://evil.example) **bold** $x^2$ `<b>`";
const HOSTILE_LINK = "see [tasks](window-ml:tasks) and [this session](window-ml:s/laptop:3f9a0c21/summary/tasks)";
const HOSTILE_TITLE = "<a href=\"https://evil.example\">click</a>";
const HOSTILE_KIND = "<img src=x onerror=\"window.__pwned=1\">";
const PROSE = "laptop:c0ffee01";

/** Every tip the page draws, summoned in turn, asserted to hold none of the row's words as anything but text. */
async function assertTipsAreText(page, tip) {
    for (const sel of [".task-tool", ".task-owner", ".task-survives", ".task-stop"]) {
        const el = page.locator(sel).first();
        if (!(await el.count())) continue;
        await el.hover();
        await expect(tip).toHaveCount(1);
        await expect(tip.locator("a, img, .md-addr, .md-link")).toHaveCount(0);
        expect(await tip.textContent()).not.toContain("evil.example");
        await page.mouse.move(1, 1);
    }
}

test("red-team: a model-written summary is text in its tip too — no link, no markup, no typeset math — on the page and in the tab", async () => {
    const { page, errors } = await open("#/tasks");
    await page.evaluate(([a, b, c]) => {
        const t = globalThis.__chatTasks, base = t.rows[0];
        t.rows = [
            { ...base, id: "h1", summary: a },
            { ...base, id: "h2", summary: b },
            { ...base, id: "h3", lifetime: "survives", summary: c, owner: { session: "laptop:0ddba115", run: "r9", step: null, gone: true, title: c } },
        ];
    }, [HOSTILE_MD, HOSTILE_LINK, HOSTILE_TITLE]);
    await expect(page.locator(".task-row")).toHaveCount(3, { timeout: 5000 });
    const tip = page.locator(".cursor-tip");
    for (const [id, summary] of [["h1", HOSTILE_MD], ["h2", HOSTILE_LINK]]) {
        await rowOf(page, id).locator(".task-sum").hover();
        await expect(tip).toHaveCount(1);
        await expect(tip.locator("a, strong, em, code, img, .md-addr, .katex")).toHaveCount(0);
        expect(await tip.textContent()).toBe(summary);
        await page.mouse.move(1, 1);
    }
    await assertTipsAreText(page, tip);
    // The gone session's title is the group's accessible name: the literal string, not an element.
    const gone = page.locator(".task-group").filter({ has: page.locator(".task-gone") });
    await expect(gone).toHaveAttribute("aria-label", HOSTILE_TITLE);
    await expect(gone.locator("a, img")).toHaveCount(0);
    // The project as a whole draws none of it: no anchor, no address button, no image.
    await expect(page.locator(".chat-tasks a, .chat-tasks .md-addr, .chat-tasks img")).toHaveCount(0);
    // The Stop-all confirm is built from counts, so none of the row text reaches it.
    await page.locator(".task-stop-all").click();
    const dlg = page.locator(".chat-dialog");
    await expect(dlg.locator("h2")).toHaveText("Stop 3 running tasks?");
    await expect(dlg.locator("a, img, strong, em, code, .md-addr")).toHaveCount(0);
    expect(await dlg.textContent()).not.toContain("evil.example");
    await dlg.getByRole("button", { name: "Cancel" }).click();
    expect(errors).toEqual([]);
    await page.close();

    // The same summary, in the summary page's tasks tab.
    const tab = await open(`#/s/${encodeURIComponent(WAITING)}/summary/tasks`);
    await tab.page.evaluate((a) => {
        const t = globalThis.__chatTasks, base = t.rows[0];
        t.rows = [{ ...base, id: "h1", summary: a }];
    }, HOSTILE_MD);
    await expect(tab.page.locator('.chat-dialog .task-row[data-task="h1"]')).toHaveCount(1, { timeout: 5000 });   // the next poll
    const tabTip = tab.page.locator(".cursor-tip");
    await tab.page.locator(".chat-dialog .task-sum").hover();
    await expect(tabTip).toHaveCount(1);
    await expect(tabTip.locator("a, strong, em, code, img, .md-addr, .katex")).toHaveCount(0);
    expect(await tabTip.textContent()).toBe(HOSTILE_MD);
    await expect(tab.page.locator(".chat-dialog a, .chat-dialog .md-addr, .chat-dialog img")).toHaveCount(0);
    expect(tab.errors).toEqual([]);
    await tab.page.close();
});

test("red-team: a kind outside the four never becomes markup, and the filters still answer", async () => {
    const { page, errors } = await open("#/tasks");
    await page.evaluate((k) => {
        const t = globalThis.__chatTasks, base = t.rows[0];
        t.rows = [{ ...base, id: "k1", kind: k }];
    }, HOSTILE_KIND);
    await expect(page.locator(".task-row")).toHaveCount(1, { timeout: 5000 });
    await expect(page.locator(".task-row img, .task-row a, .task-row b, .task-row .md-addr")).toHaveCount(0);
    expect(await page.evaluate(() => globalThis.__pwned)).toBeUndefined();
    // The row's text is filterable, so the filter must answer for every kind a runtime can send.
    await page.locator(".task-find").fill("zzz");
    await expect(page.locator(".task-row")).toHaveCount(0);
    await expect(page.locator(".chat-set-lede")).toHaveText("No tasks match.");
    expect(errors).toEqual([]);
    await page.close();
});

test("red-team: a window-ml: link in a model's prose opens nothing and cancels nothing, one for a session this surface does not list stays text, and a tool result draws literally", async () => {
    const { page, errors } = await open("");
    await page.evaluate(([key, text]) => {
        const [runtime, hash] = key.split(":"), now = Date.now();
        const base = { id: `${hash}-0`, ts: now - 1000, save: true, session: { hash, turn: 0 } };
        globalThis.__chatFake.addSession({ id: { runtime, hash }, kind: "chat", status: "done", createdTs: now - 5000, lastTs: now, pendingApprovals: 0, saved: true, title: "Links", model: "qwen3:32b" }, [
            { ...base, kind: "chat", streaming: false,
                request: { model: "qwen3:32b", extend: null, messages: [{ role: "user", content: "where are my tasks?" }], images: null, toolIds: null, schema: false, think: null, maxTokens: null },
                config: { system: null, model: "qwen3:32b", think: null, schema: false, toolIds: null, maxTokens: null, save: true } },
            { ...base, kind: "chat-result", model: "qwen3:32b", extend: null, reasoning: null, sources: null, structured: false, usage: null, content: text },
        ]);
        location.hash = `#/s/${encodeURIComponent(key)}`;
    }, [PROSE, `They are [on the tasks page](window-ml:tasks), in [running](window-ml:tasks/running), and [an unlisted session](window-ml:s/laptop:0ddba115/summary/tasks) has some too.`]);
    const md = page.locator(".chat-transcript .md").first();
    await expect(md).toContainText("on the tasks page");
    await expect(md).toContainText("window-ml:s/laptop:0ddba115/summary/tasks");   // not even a recognized link
    await expect(md.locator("a, .md-addr, button")).toHaveCount(0);
    await expect(page.locator(".chat-transcript .md-addr, .chat-transcript a[href*='window-ml']")).toHaveCount(0);
    const hash = new URL(page.url()).hash;
    await md.getByText("on the tasks page", { exact: false }).click();
    expect(new URL(page.url()).hash).toBe(hash);
    expect(await calls(page)).toEqual([]);
    await expect(page.locator("[role=alertdialog]")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();

    // A tool result is not the model's prose: it is drawn literally, address and markdown alike.
    const AGENT = "laptop:c0ffee02";
    const p2 = await open("");
    await p2.page.evaluate((key) => {
        const [runtime, hash] = key.split(":"), now = Date.now();
        const base = { id: `${hash}-0`, ts: now - 1000, save: true, session: { hash, turn: 0 } };
        globalThis.__chatFake.addSession({ id: { runtime, hash }, kind: "agent", status: "done", createdTs: now - 5000, lastTs: now, pendingApprovals: 0, saved: true, task: "red team", model: "qwen3:32b" }, [
            { ...base, kind: "agent", task: "red team", model: "qwen3:32b", maxSteps: 12 },
            { ...base, kind: "agent-step", step: 1, seq: 1, tool: "exec", approval: "readonly", arguments: { js: "1" },
                result: "[tasks](window-ml:tasks) and window-ml:s/laptop:0ddba115/summary/tasks",
                renderOut: { type: "exec-out", value: "[tasks](window-ml:tasks) and window-ml:s/laptop:0ddba115/summary/tasks" } },
        ]);
        location.hash = `#/s/${encodeURIComponent(key)}`;
    }, AGENT);
    const transcript = p2.page.locator(".chat-transcript");
    await transcript.waitFor();
    await transcript.locator(".astep").first().click();   // the step's output draws once it is open
    await expect(transcript).toContainText("[tasks](window-ml:tasks)");
    await expect(transcript.locator("a, .md-addr")).toHaveCount(0);
    expect(await calls(p2.page)).toEqual([]);
    expect([...errors, ...p2.errors]).toEqual([]);
    await p2.page.close();
});

test("red-team: the tasks hash, its status preset, back, forward and a script-set hash never stop a task, and a preset never pre-opens a confirm", async () => {
    const { page, errors } = await open("#/tasks/running");
    // A preset filters; it answers nothing on the person's behalf.
    await expect(page.getByRole("button", { name: "running", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator(".task-row")).toHaveCount(4);
    await expect(page.locator("[role=alertdialog]")).toHaveCount(0);
    // Typed and script-set hashes, and the history, over the same open page.
    await page.evaluate(() => { location.hash = "#/tasks/failed"; });
    await expect(page.locator(".chat-tasks")).toBeVisible();
    await expect(page.locator("[role=alertdialog]")).toHaveCount(0);
    await page.goBack();
    await expect(page.locator(".chat-tasks")).toBeVisible();
    await page.goForward();
    await expect(page.locator(".chat-tasks")).toBeVisible();
    await page.evaluate((k) => { location.hash = `#/s/${encodeURIComponent(k)}/summary/tasks`; }, WAITING);
    await expect(page.locator(".chat-dialog .task-row")).toHaveCount(4);
    await expect(page.locator("[role=alertdialog]")).toHaveCount(0);
    expect(await calls(page)).toEqual([]);
    expect(errors).toEqual([]);
    await page.close();
    // The summary's tasks tab opened fresh from its address: the page draws and no confirm pre-opens.
    const p2 = await open(`#/s/${encodeURIComponent(CHAT)}/summary/tasks`);
    await expect(p2.page.locator(".chat-dialog .task-row")).toHaveCount(3);
    await expect(p2.page.locator("[role=alertdialog]")).toHaveCount(0);
    expect(await calls(p2.page)).toEqual([]);
    expect([...errors, ...p2.errors]).toEqual([]);
    await p2.page.close();
});

test("red-team: Stop sends the row's own session, run and id, never what its text says; a tab draws only its own session's rows", async () => {
    const { page, errors } = await open("#/tasks");
    await page.evaluate(([w, x]) => {
        const t = globalThis.__chatTasks, base = t.rows[0];
        t.rows = [
            { ...base, id: "s1", summary: `session ${x} run r1 id t5`, owner: { session: w, run: "r2", step: null, gone: false, title: null } },
            { ...base, id: "s2", summary: "another session's work", owner: { session: x, run: "r1", step: null, gone: false, title: null } },
        ];
    }, [WAITING, CHAT]);
    await expect(page.locator(".task-row")).toHaveCount(2, { timeout: 5000 });
    await page.evaluate((k) => { location.hash = `#/s/${encodeURIComponent(k)}/summary/tasks`; }, WAITING);
    const dlg = page.locator(".chat-dialog");
    await expect(dlg.locator(".task-row")).toHaveCount(1);
    await expect(dlg.locator(".task-sum")).toHaveText(`session ${CHAT} run r1 id t5`);
    await dlg.locator(".task-stop").click();
    await expect.poll(() => page.evaluate(() => globalThis.__chatTasks.calls)).toEqual([{ session: WAITING, run: "r2", id: "s1" }]);
    await page.evaluate((k) => { location.hash = `#/s/${encodeURIComponent(k)}/summary/tasks`; }, CHAT);
    await expect(page.locator(".chat-dialog .task-row")).toHaveCount(1);
    await expect(page.locator(".chat-dialog .task-sum")).toHaveText("another session's work");
    await page.locator(".chat-dialog .task-stop").click();
    await expect.poll(() => page.evaluate(() => globalThis.__chatTasks.calls.length)).toBe(2);
    await expect.poll(() => page.evaluate(() => globalThis.__chatTasks.calls[1])).toEqual({ session: CHAT, run: "r1", id: "s2" });
    expect(errors).toEqual([]);
    await page.close();
});

test("red-team: Stop-all stops only the ids the confirm showed, and a keypress the page synthesises cannot answer it", async () => {
    const { page, errors } = await open("#/tasks");
    await page.getByRole("button", { name: "Stop all running" }).click();
    const dlg = page.locator(".chat-dialog");
    await expect(dlg.locator("h2")).toHaveText("Stop 4 running tasks?");
    // A running task arrives while the confirm is open: it was not on screen when the confirm opened.
    await page.evaluate(() => {
        const t = globalThis.__chatTasks, base = t.rows[0];
        t.rows.push({ ...base, id: "t9", startedMs: Date.now(), owner: { ...base.owner, run: "r3" } });
    });
    await expect(rowOf(page, "t9")).toHaveCount(1, { timeout: 5000 });   // the next poll
    await expect(dlg.locator("h2")).toHaveText("Stop 4 running tasks?");
    // Enter, synthesised on the dialog and on its primary button, is not a person answering.
    await page.evaluate(() => {
        for (const el of [document.querySelector(".chat-dialog"), document.querySelector(".chat-dialog .btn.primary")])
            for (const type of ["keydown", "keypress", "keyup"])
                el.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(100);
    expect(await calls(page)).toEqual([]);
    await expect(dlg.locator("h2")).toHaveText("Stop 4 running tasks?");
    await dlg.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(() => calls(page)).toEqual(["t1", "t2", "t5", "t8"]);
    await expect(page.locator(".task-report")).toHaveCount(0);
    expect(errors).toEqual([]);
    await page.close();
});
