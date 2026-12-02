// THE CLASSES THAT REPLACED THE CHAT PAGE'S ROOT `:has()` RULES, AND THE PULSE THAT STOPS AT THE DOT'S PATH. The page's
// root and main pane carry classes the components set (`start-field`, `has-corner`, `has-corner-files`, `has-waiting`)
// where `:has()` rules used to re-match the whole page on every insert; each class must agree with the DOM it stands
// for, in every state it styles. A pending step animates one inherited `--busy-fade` that the rail and the dot read,
// and every child off the dot's path holds its own value, so the per-frame restyle stops there
// (notebooks/ui/chat-restyle.ipynb; src/sidebar/sidebar.css under `busy-fade`).
//
// Against the web build and the fake host's demo world, as chat-web.spec.mjs is.
import { test, expect, chromium } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { serveStatic } from "./static-server.mjs";

const ROOT = path.resolve(process.env.E2E_DIST_WEB || "dist-web");
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };
const WAITING = "laptop:3f9a0c21", CHAT = "laptop:7b21d4e8";

let server, browser;
test.beforeAll(async () => {
    test.skip(!fs.existsSync(path.join(ROOT, "chat.js")), `no web build at ${ROOT} (npm run build)`);
    server = await serveStatic(ROOT);
    browser = await chromium.launch({ channel: "chromium" });
});
test.afterAll(async () => { await browser?.close(); server?.close(); });

/** A fresh page; `prefs` seeds the device's stored view choices (localStorage `wml-chat:`) before the first paint. */
async function open(viewport, hash = "", { prefs = null, reducedMotion = "no-preference" } = {}) {
    const page = await browser.newPage({ viewport, reducedMotion });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    if (prefs) await page.addInitScript((p) => { for (const [k, v] of Object.entries(p)) localStorage.setItem("wml-chat:" + k, JSON.stringify(v)); }, prefs);
    await page.goto(server.url + hash);
    await page.locator(".chat").waitFor();
    return { page, errors };
}
const session = (key) => `#/s/${encodeURIComponent(key)}`;

/** What each class says and what the DOM holds, read in one task. */
const classesAndDom = (page) => page.evaluate(() => {
    const root = document.querySelector(".chat"), main = document.querySelector(".chat-main");
    const corner = main?.querySelector(":scope > .chat-more-corner");
    return {
        class: { field: root.classList.contains("start-field"), corner: !!main?.classList.contains("has-corner"),
            files: !!main?.classList.contains("has-corner-files"), waiting: !!main?.classList.contains("has-waiting") },
        dom: { field: !!document.querySelector(".chat-start-field"), corner: !!corner,
            files: !!corner?.querySelector(".chat-files-btn"), waiting: !!main?.querySelector(":scope > .chat-waiting") },
    };
});
/** The classes agree with the DOM, and the DOM is in the state this step is about (so the state was really covered). */
async function expectState(page, want, label) {
    await expect.poll(() => classesAndDom(page), { message: label }).toEqual({ class: want, dom: want });
}
/** Scroll the approval card out of view, by a gesture, so the waiting bar comes up (the follow stops on a wheel). */
async function gateAway(page) {
    await page.locator(".chat-transcript").evaluate((el) => { const sp = document.createElement("div"); sp.style.height = "3000px"; el.firstElementChild.prepend(sp); });
    await page.locator(".chat-transcript").hover();
    for (let i = 0; i < 8; i++) { await page.mouse.wheel(0, -1000); await page.waitForTimeout(40); }
}

// --- each root class agrees with the DOM it stands for ---

test("restyle classes: start-field is on the root exactly while the dot field is mounted, and gone after it unmounts", async () => {
    const { page, errors } = await open(DESKTOP);
    await expectState(page, { field: true, corner: false, files: false, waiting: false }, "the calm start page draws the field");
    await page.evaluate((h) => { location.hash = h; }, session(CHAT));
    await page.locator(".chat-transcript").waitFor();
    await expectState(page, { field: false, corner: true, files: true, waiting: false }, "a session: the field unmounted, the corner with its files button");
    await page.evaluate(() => { location.hash = ""; });
    await expectState(page, { field: true, corner: false, files: false, waiting: false }, "back at the start page: mounted again");
    expect(errors).toEqual([]);
    await page.close();
});

test("restyle classes: has-corner, has-corner-files and has-waiting agree with the corner, its files button and the bar", async () => {
    {   // the bar and the corner with the files button
        const { page, errors } = await open(DESKTOP, session(WAITING));
        await page.locator(".chat-transcript").waitFor();
        await expectState(page, { field: false, corner: true, files: true, waiting: false }, "the gate in view: no bar");
        await gateAway(page);
        await expectState(page, { field: false, corner: true, files: true, waiting: true }, "the gate scrolled away: the bar beside the corner");
        expect(errors).toEqual([]);
        await page.close();
    }
    {   // a runtime that lists no files: the corner holds only the menu
        const { page, errors } = await open(DESKTOP);
        await page.evaluate(() => { globalThis.__chatFake.filesListed = false; });
        await page.evaluate((h) => { location.hash = h; }, session(WAITING));
        await page.locator(".chat-transcript").waitFor();
        await gateAway(page);
        await expectState(page, { field: false, corner: true, files: false, waiting: true }, "no files button");
        expect(errors).toEqual([]);
        await page.close();
    }
    {   // the panel's view: a header band, no corner, the bar always up while a gate waits
        const { page, errors } = await open(DESKTOP, session(WAITING), { prefs: { "view.calm": false } });
        await page.locator(".chat-transcript").waitFor();
        await expectState(page, { field: false, corner: false, files: false, waiting: true }, "panel view");
        expect(errors).toEqual([]);
        await page.close();
    }
    {   // a phone: the header band again, and no field
        const { page, errors } = await open(PHONE, session(WAITING));
        await page.locator(".chat-transcript").waitFor();
        await gateAway(page);
        await expectState(page, { field: false, corner: false, files: false, waiting: true }, "phone");
        expect(errors).toEqual([]);
        await page.close();
    }
});

// --- the busy pulse: one clock, read only on the dot's path ---

/** One frame's reading of a pending step: its own value (the rail's), the dot's value and opacity, and one element under
 *  each of the three selectors that stop the inherited value: the body's deepest element (`> :not(.astep-head)`), the
 *  chevron (`> .astep-head > :not(.tt)`), the dot's tip (`> .astep-head > .tt > :not(.dot)`). */
const pulseFrame = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => {
    const step = document.querySelector(".astep.tool.pending");
    const v = (el) => el ? parseFloat(getComputedStyle(el).getPropertyValue("--busy-fade")) : null;
    const dot = step.querySelector(":scope > .astep-head > .tt > .dot.pending");
    const body = step.querySelector(":scope > .astep-body");
    let deep = body; while (deep?.lastElementChild) deep = deep.lastElementChild;
    done({ step: v(step), dot: v(dot), opacity: parseFloat(getComputedStyle(dot).opacity),
        body: v(body), deep: v(deep), chevron: v(step.querySelector(":scope > .astep-head > .tri")),
        tip: v(dot.parentElement.querySelector(":scope > .tt-pop")),
        anims: step.getAnimations().length + dot.getAnimations().length });
})));

test("busy pulse: on a pending step with its cell open, the dot reads the step's (the rail's) value every frame, and nothing off its path does", async () => {
    const { page, errors } = await open(DESKTOP, session(WAITING));
    const step = page.locator(".astep.tool.pending");
    await step.waitFor();
    if (!(await step.locator(":scope > .astep-body").count())) await step.locator(":scope > .astep-head").click();
    await expect(step.locator(":scope > .astep-body")).toBeVisible();   // its cell open: the subtree the pulse used to restyle
    await expect(step).toHaveClass(/\bpending\b/);
    const frames = [];
    for (let i = 0; i < 24; i++) frames.push(await pulseFrame(page));
    for (const f of frames) {
        expect(f.dot, "the dot reads the step's clock").toBeCloseTo(f.step, 5);
        expect(f.opacity, "and draws it").toBeCloseTo(f.step, 2);
        for (const k of ["body", "deep", "chevron", "tip"]) expect(f[k], `${k} holds its own value`).toBe(1);
    }
    expect(Math.min(...frames.map((f) => f.step)), "the pulse is running").toBeLessThan(0.95);
    expect(errors).toEqual([]);
    await page.close();
});

test("busy pulse: with reduced motion nothing animates and the step, its rail and its dot hold still", async () => {
    const { page, errors } = await open(DESKTOP, session(WAITING), { reducedMotion: "reduce" });
    const step = page.locator(".astep.tool.pending");
    await step.waitFor();
    if (!(await step.locator(":scope > .astep-body").count())) await step.locator(":scope > .astep-head").click();
    await expect(step.locator(":scope > .astep-body")).toBeVisible();
    for (let i = 0; i < 4; i++) {
        const f = await pulseFrame(page);
        expect(f.anims).toBe(0);
        for (const k of ["step", "dot", "body", "deep", "chevron", "tip"]) expect(f[k], `${k} holds still at 1`).toBe(1);
    }
    expect(errors).toEqual([]);
    await page.close();
});
