// measure-walk-ext.mjs — the same walk in a content script's ISOLATED world (the tiny MV3 extension in walk-ext/), the ship of the text to the service worker, the second read and its compare, and a stringify-and-clone proxy.
//
//     node scripts/test-slot.mjs run --kind batch -- node notebooks/secrets/measure-walk-ext.mjs [pagesDir]     (writes data/screenshot-walk/walk-ext.json)
//
// Pages: the directory is argv[2], else $WALK_PAGES, else tmp/walk-pages (gitignored). It needs whatwg.html (https://html.spec.whatwg.org/,
// 15 MB) and wiki.html (https://en.wikipedia.org/wiki/World_War_II) downloaded by hand, and the rest from
// `node notebooks/secrets/gen-walk-pages.mjs <dir>`; the real pages are third-party HTML and are not committed.
// Run it alone, through `node scripts/test-slot.mjs run --kind batch -- ...`: timings share the CPU. Needs a Chromium for Playwright.

import http from "node:http"; import fs from "node:fs"; import path from "node:path"; import os from "node:os"; import { createRequire } from "node:module";
const require = createRequire(new URL("../../package.json", import.meta.url));
const { chromium } = require("playwright-core");
const here = path.dirname(new URL(import.meta.url).pathname);
const PAGES_DIR = path.resolve(process.argv[2] ?? process.env.WALK_PAGES ?? new URL("../../tmp/walk-pages", import.meta.url).pathname);
const OUT_DIR = new URL("./data/screenshot-walk/", import.meta.url).pathname;
const dir = PAGES_DIR;
const srv = http.createServer((q, r) => { const f = path.join(dir, q.url.split("?")[0].replace(/^\/$/, "/whatwg.html")); if (!f.startsWith(dir) || !fs.existsSync(f)) { r.statusCode = 404; return r.end(); } r.setHeader("content-type", "text/html; charset=utf-8"); fs.createReadStream(f).pipe(r); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r)); const port = srv.address().port;
const PAGES = ["whatwg", "wiki", "code", "table", "shadow", "iframe"]; const RUNS = 5;
const ud = fs.mkdtempSync(path.join(os.tmpdir(), "walk-profile-"));
const ctx = await chromium.launchPersistentContext(ud, { channel: "chromium", headless: true, viewport: { width: 1280, height: 800 }, args: [`--disable-extensions-except=${here}/walk-ext`, `--load-extension=${here}/walk-ext`] });
let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker", { timeout: 20000 });
console.error("sw", sw.url(), ctx.browser().version());
const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
const all = {};
for (const name of PAGES) {
  const runs = [];
  for (let i = 0; i < RUNS; i++) {
    const page = await ctx.newPage();
    await page.route((u) => new URL(u).hostname !== "127.0.0.1", (r) => r.abort());
    await page.goto(`http://127.0.0.1:${port}/${name}.html`, { waitUntil: "load", timeout: 180000 });
    await page.waitForFunction(() => document.documentElement.dataset.wmReady, null, { timeout: 30000 });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => { document.dispatchEvent(new CustomEvent("wm-go")); r(); })));
    await page.waitForFunction(() => document.documentElement.dataset.wmResult, null, { timeout: 60000 });
    runs.push(JSON.parse(await page.evaluate(() => document.documentElement.dataset.wmResult)));
    await page.close();
  }
  all[name] = runs; console.error(name, "done");
}
await ctx.close(); srv.close(); fs.rmSync(ud, { recursive: true, force: true });
const summary = {};
for (const [n, runs] of Object.entries(all)) { const o = { chars: runs[0].chars, ok: runs.every((r) => r.ok), same: runs.every((r) => r.same) }; for (const k of ["T_ship", "T_same_total", "T_compare", "T_walk2", "T_proxy_json_clone"]) o[k] = +med(runs.map((r) => r[k])).toFixed(2); summary[n] = o; }
fs.mkdirSync(OUT_DIR, { recursive: true }); fs.writeFileSync(OUT_DIR + "walk-ext.json", JSON.stringify({ chromium: ctx.browser()?.version?.(), summary, raw: all }, null, 1));
console.log(JSON.stringify(summary, null, 1));
