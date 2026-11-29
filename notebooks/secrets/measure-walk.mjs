// measure-walk.mjs — what finding registered secrets' rectangles in a page's DOM costs a screenshot, in the page's MAIN world: the walk of text nodes (document, open shadow roots, same-origin frames, input values), the match of 5 needles, the cost of grouping blocks by style, and getClientRects for the hits.
//
//     node scripts/test-slot.mjs run --kind batch -- node notebooks/secrets/measure-walk.mjs [pagesDir]     (writes data/screenshot-walk/walk.json)
//
// Pages: the directory is argv[2], else $WALK_PAGES, else tmp/walk-pages (gitignored). It needs whatwg.html (https://html.spec.whatwg.org/,
// 15 MB) and wiki.html (https://en.wikipedia.org/wiki/World_War_II) downloaded by hand, and the rest from
// `node notebooks/secrets/gen-walk-pages.mjs <dir>`; the real pages are third-party HTML and are not committed.
// Run it alone, through `node scripts/test-slot.mjs run --kind batch -- ...`: timings share the CPU. Needs a Chromium for Playwright.

import http from "node:http"; import fs from "node:fs"; import path from "node:path"; import { createRequire } from "node:module";
const require = createRequire(new URL("../../package.json", import.meta.url));
const { chromium } = require("playwright-core");
const PAGES_DIR = path.resolve(process.argv[2] ?? process.env.WALK_PAGES ?? new URL("../../tmp/walk-pages", import.meta.url).pathname);
const OUT_DIR = new URL("./data/screenshot-walk/", import.meta.url).pathname;
const dir = PAGES_DIR;
const srv = http.createServer((q, r) => { const f = path.join(dir, q.url.split("?")[0].replace(/^\/$/, "/whatwg.html")); if (!f.startsWith(dir) || !fs.existsSync(f)) { r.statusCode = 404; return r.end(); } r.setHeader("content-type", "text/html; charset=utf-8"); fs.createReadStream(f).pipe(r); });
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
const port = srv.address().port;
const PAGES = ["whatwg", "wiki", "code", "table", "shadow", "iframe"];
const RUNS = 5;
const NEEDLES = ["zq-secret-token-7f3a", "hunter2pw", "sk-live-AbCdEf0123456789XyZ-qwerty99", "absent-needle-0001", "ZZZnotfoundZZZ"];

function measure(NEEDLES) {
    const now = () => performance.now();
    const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
    // collect text nodes: walk doc, open shadow roots, same-origin frames
    function collect(root, nodes, stats) {
        const tw = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
        let n;
        const doc = root.ownerDocument || root;
        const w = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
        while ((n = w.nextNode())) {
            if (n.nodeType === 3) { if (!SKIP.has(n.parentNode.nodeName)) nodes.push(n); continue; }
            stats.el++;
            if (n.shadowRoot) { stats.shadow++; collect(n.shadowRoot, nodes, stats); }
            if (n.nodeName === "IFRAME" || n.nodeName === "FRAME") { try { const d = n.contentDocument; if (d) { stats.frames++; collect(d, nodes, stats); } } catch {} }
            if (n.nodeName === "INPUT" || n.nodeName === "TEXTAREA") stats.input += (n.value || "").length;
        }
    }
    const res = {};
    // place hits
    {
        const nodes = [], st = { el: 0, shadow: 0, frames: 0, input: 0 };
        collect(document, nodes, st);
        const cand = nodes.filter((x) => x.data.trim().length >= 12);
        const ix = [0, Math.floor(cand.length * 0.5), Math.floor(cand.length * 0.95)];
        [0, 1, 2].forEach((k) => { const nd = cand[ix[k]]; const m = nd.data.length >> 1; nd.data = nd.data.slice(0, m) + " " + NEEDLES[k] + " " + nd.data.slice(m); });
    }
    // volume (untimed)
    { const nodes = [], st = { el: 0, shadow: 0, frames: 0, input: 0 }; collect(document, nodes, st);
        let ch = 0; for (const x of nodes) ch += x.data.length;
        Object.assign(res, { elements: st.el, textNodes: nodes.length, textChars: ch, inputChars: st.input, shadowRoots: st.shadow, frames: st.frames }); }
    // T_walk
    let t = now();
    const nodes = [], st = { el: 0, shadow: 0, frames: 0, input: 0 };
    collect(document, nodes, st);
    const offs = new Array(nodes.length); const parts = new Array(nodes.length); let pos = 0;
    for (let i = 0; i < nodes.length; i++) { offs[i] = pos; const d = nodes[i].data; parts[i] = d; pos += d.length + 1; }
    const text = parts.join("\n");
    res.T_walk = now() - t;
    // T_match
    t = now();
    const hits = [];
    for (const nd of NEEDLES) { let i = text.indexOf(nd); while (i !== -1) { hits.push({ needle: nd, at: i }); i = text.indexOf(nd, i + nd.length); } }
    for (const h of hits) { let lo = 0, hi = offs.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (offs[m] <= h.at) lo = m; else hi = m - 1; } h.node = nodes[lo]; h.off = h.at - offs[lo]; }
    res.T_match = now() - t; res.hits = hits.length;
    // first style call
    t = now(); getComputedStyle(document.body).display; res.T_first_style = now() - t;
    // second style call on a different element (warm)
    t = now(); getComputedStyle(document.documentElement).display; res.T_second_style = now() - t;
    const isInline = (d) => d === "inline" || d === "contents" || d.startsWith("inline-") || d.startsWith("ruby");
    const parentOf = (el) => el.parentElement || (el.parentNode && el.parentNode.host) || (el.ownerDocument.defaultView && el.ownerDocument.defaultView.frameElement) || null;
    const blockOf = (node, cache) => { let el = node.parentElement || node.parentNode.host || null; while (el) { let d = cache.get(el); if (d === undefined) { d = el.ownerDocument.defaultView.getComputedStyle(el).display; cache.set(el, d); } if (!isInline(d)) return el; el = parentOf(el); } return null; };
    // T_style_hits_only
    t = now();
    const hitBlocks = [];
    { const cache = new Map(); for (const h of hits) { const b = blockOf(h.node, cache); const w = (b.ownerDocument).createTreeWalker(b, NodeFilter.SHOW_TEXT); let s = "", n; while ((n = w.nextNode())) s += n.data; hitBlocks.push(s.length); } }
    res.T_style_hits_only = now() - t; res.hitBlockChars = hitBlocks;
    // T_rects
    t = now();
    let kept = 0, total = 0;
    for (const h of hits) { const d = h.node.ownerDocument, w = d.defaultView; const r = d.createRange(); r.setStart(h.node, h.off); r.setEnd(h.node, h.off + h.needle.length); for (const q of r.getClientRects()) { total++; if (q.bottom > 0 && q.right > 0 && q.top < w.innerHeight && q.left < w.innerWidth) kept++; } }
    res.T_rects = now() - t; res.rectsTotal = total; res.rectsKept = kept;
    // T_group_style
    t = now();
    { const cache = new Map(); const groups = new Map();
        for (const n of nodes) { const b = blockOf(n, cache); let g = groups.get(b); if (!g) groups.set(b, (g = [])); g.push(n.data); }
        res.blocks = groups.size; res.styleCalls = cache.size; let s = 0; for (const g of groups.values()) s += g.join("").length; res._s = s; }
    res.T_group_style = now() - t;
    return res;
}

const browser = await chromium.launch({ headless: true });
const version = browser.version();
const all = {};
for (const name of PAGES) {
    const runs = [];
    for (let i = 0; i < RUNS; i++) {
        const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
        const page = await ctx.newPage();
        await page.route((u) => new URL(u).hostname !== "127.0.0.1", (r) => r.abort());
        await page.goto(`http://127.0.0.1:${port}/${name === "whatwg" ? "whatwg.html" : name + ".html"}`, { waitUntil: "load", timeout: 180000 });
        await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r())));
        runs.push(await page.evaluate(measure, NEEDLES));
        await ctx.close();
    }
    all[name] = runs; console.error(name, "done");
}
await browser.close(); srv.close();
const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const summary = {};
for (const [n, runs] of Object.entries(all)) { const o = { ...runs[0] }; for (const k of Object.keys(runs[0])) if (k.startsWith("T_")) o[k] = +med(runs.map((r) => r[k])).toFixed(2); summary[n] = o; }
fs.mkdirSync(OUT_DIR, { recursive: true }); fs.writeFileSync(OUT_DIR + "walk.json", JSON.stringify({ chromium: version, runsPerPage: RUNS, summary, raw: all }, null, 1));
console.log(JSON.stringify({ chromium: version, summary }, null, 1));
