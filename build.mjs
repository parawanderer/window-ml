// Build the extension into dist/ — the loadable (unpacked) output.
// esbuild compiles/bundles each entry to a classic IIFE (content scripts and the
// injected main-world script can't be ES modules), and we copy the static assets
// + manifest alongside. `node build.mjs` for a one-shot; `--watch` to rebuild.
//
// The core (injected/content/background/popup) has no runtime deps and compiles
// to plain JS; the sidebar/ entry may pull in bundled deps (e.g. a highlighter).
import * as esbuild from "esbuild";
import { cpSync, rmSync, mkdirSync, existsSync, readdirSync, renameSync, readFileSync } from "node:fs";
import { generatePreview } from "./tools/preview-annotate.mjs";
import { generatePreview as generateLegendPreview } from "./tools/preview-legend.mjs";
import { writeApiDocs } from "./scripts/gen-api-docs.mjs";
import { writeBuildInfo } from "./scripts/gen-build-info.mjs";
import { writeSchema } from "./scripts/gen-export-schema.mjs";
import { writeIsolatedKit } from "./scripts/gen-isolated-kit.mjs";
import { writeCoreEnv } from "./scripts/gen-core-env.mjs";
import { writePkgShipped } from "./scripts/gen-pkg-shipped.mjs";
import { writePkgCore } from "./scripts/gen-pkg-core.mjs";
import { buildWeb } from "./scripts/build-web.mjs";

// output name (dist/<name>.js)  ->  source entry
const ENTRIES = {
    injected: "src/injected.ts",
    // The same page-side tools for a run the person starts on a page that may not see window.ml, put into the content
    // scripts' world instead of the page's (src/injected-isolated.ts, docs/spec/SITE_PRESENCE.md step 3).
    "injected-isolated": "src/injected-isolated.ts",
    content: "src/content.ts",
    background: "src/background.ts",
    popup: "src/popup.ts",
    // Tiny MAIN-world, document_start script that captures CLOSED shadow roots (opt-in
    // pierceClosedShadow feature) before page components attach them. See shadow-patch.ts.
    "shadow-patch": "src/shadow-patch.ts",
    // The stub window.ml (requestAccess only) for a page that may ask for access but not use window.ml yet. See ask.ts.
    ask: "src/ask.ts",
    // Offscreen document hosting the Pyodide runtime for the python_exec tool, and the
    // dedicated worker it spawns to run Pyodide OFF the shared main thread (keeps the
    // sidebar UI responsive during a long run).
    offscreen: "src/offscreen.ts",
    "python-worker": "src/python/python-worker.ts",
    // The session archive's SQLite (sqlite-wasm over OPFS), a dedicated worker the same offscreen document starts.
    // Its sqlite3.wasm is copied next to it (copySqlite), found through `locateFile`, since this is a classic bundle.
    "archive-worker": "src/archive/archive-worker.ts",
    // Saved screenshots re-encoded as lossless WebP (libwebp, WASM), a dedicated worker the same document starts. Its
    // two wasm builds (SIMD and plain) are copied next to it (copyWebp).
    "image-worker": "src/session/image-worker.ts",
    // PDFs read page by page and drawn (pdf.js, the legacy build, in-thread with its worker half bundled in: no nested worker),
    // a dedicated worker the same offscreen document starts. Its wasm decoders, cmaps and fonts go to dist/pdfjs/ (copyPdfjs).
    "pdf-worker": "src/pdf/pdf-worker.ts",
    // Content-script shell (hosts the iframe) + the Preact app that runs inside
    // the sidebar.html iframe.
    "sidebar-shell": "src/sidebar/shell.ts",
    "sidebar-app": "src/sidebar/app.tsx",
    // CodeMirror for the Python bench, kept OUT of sidebar-app and fetched when that tab opens. It is
    // ~395 KB minified against sidebar-app's ~694 KB, and sidebar-app loads in an iframe on every page
    // the overlay mounts on, for a tab most sessions never open. See sidebar/cm-editor.ts.
    "cm-editor": "src/sidebar/cm-editor.ts",
    // Mermaid (~5 MB minified, every diagram type), run ONLY inside the sandboxed mermaid.html that draws a ```mermaid
    // fence of model text (src/mermaid/). Its own file, loaded by that frame on the first diagram, never by a page.
    "mermaid-frame": "src/mermaid/mermaid-frame.ts",
    // Optional DevTools panel: a second surface for the same app. `devtools` registers
    // the panel; `panel` hosts the app iframe and relays the debug stream from the
    // background (see sidebar/panel.ts).
    "devtools": "src/sidebar/devtools.ts",
    "panel": "src/sidebar/panel.ts",
    // The side panel of a hidden page: the card's app for one tab, outside the page (sidebar/sidepanel.ts).
    "sidepanel": "src/sidebar/sidepanel.ts",
    // Standalone PDF-print tab (window.print() is suppressed inside docked DevTools; a real tab isn't).
    "print": "src/sidebar/print.ts",
    // The chat page as a tab of this browser, over the local runtime (src/chat-ext.tsx). The same app the web
    // build serves from src/chat/web.tsx against a fake host.
    "chat": "src/chat-ext.tsx",
    // A development page that pairs this browser with a hub as a runtime, until Settings has the screens.
    "dev-hub-pair": "src/dev-hub-pair.ts",
};

// [source, dist-relative dest] — copied verbatim next to the bundles.
const ASSETS = [
    ["manifest.json", "manifest.json"],
    ["src/popup.html", "popup.html"],
    ["src/sidebar/sidebar.html", "sidebar.html"],
    ["src/sidebar/sidebar.css", "sidebar.css"],
    ["src/sidebar/devtools.html", "devtools.html"],
    ["src/sidebar/panel.html", "panel.html"],
    ["src/sidebar/sidepanel.html", "sidepanel.html"],
    ["src/sidebar/print.html", "print.html"],
    ["src/offscreen.html", "offscreen.html"],
    ["src/chat/chat.html", "chat.html"],
    ["src/chat/chat.css", "chat.css"],
    ["src/mermaid/mermaid.html", "mermaid.html"],
    ["src/dev-hub-pair.html", "dev-hub-pair.html"],
];

const watch = process.argv.includes("--watch");

// --outdir <dir> and --define K=V build a VARIANT of the extension somewhere other than dist/. The bench
// uses them to compile an experimental dimension in (see tests/e2e/bench/), so a hypothesis that may well
// conclude "the current design was fine" costs the product no config flag. Default behaviour is unchanged.
function argValue(flag) {
    const i = process.argv.indexOf(flag);
    return i >= 0 ? process.argv[i + 1] : null;
}
const OUTDIR = argValue("--outdir") || "dist";
// Built into a STAGING directory and swapped in only once everything succeeded. The old sequence deleted
// the output first and bundled second, so any failure after that point — a typo in a CSS template literal
// was the real one — left `dist/` with no manifest, which Chrome reports as "Failed to load extension" on
// an extension that was working a second ago. A build that fails should change nothing.
// Watch mode keeps writing in place: esbuild rebuilds incrementally there, and swapping a directory out
// from under a browser that has it loaded is the thing being avoided, not a thing to do on every keystroke.
const BUILD_DIR = watch ? OUTDIR : `${OUTDIR}.stage`;
const DEFINES = Object.fromEntries(process.argv
    .map((a, i) => (a === "--define" ? process.argv[i + 1] : null))
    .filter(Boolean)
    .map((kv) => { const i = kv.indexOf("="); return [kv.slice(0, i), kv.slice(i + 1)]; }));
// The world an exec without `world` runs in (src/sw/exec-routing.ts), a JSON string: "page" (what ships) unless a variant
// says `--define __EXEC_DEFAULT_WORLD__='"isolated"'`. Anything else is a typo that would build the shipped default
// silently, so it fails the build.
const EXEC_WORLDS = [JSON.stringify("page"), JSON.stringify("isolated")];
DEFINES.__EXEC_DEFAULT_WORLD__ ??= JSON.stringify("page");
if (!EXEC_WORLDS.includes(DEFINES.__EXEC_DEFAULT_WORLD__))
    throw new Error(`__EXEC_DEFAULT_WORLD__ must be one of ${EXEC_WORLDS.join(", ")}, got ${DEFINES.__EXEC_DEFAULT_WORLD__}`);
// The lease an ml.sh call runs under before it detaches (src/shell/sh-call.ts `SH_LEASE_MS`), in ms: the shipped 15000
// unless a bench cell says `--define __SH_LEASE_MS__=5000`. Anything but a positive integer would build the placeholder
// silently, so it fails the build.
DEFINES.__SH_LEASE_MS__ ??= "15000";
if (!/^[1-9][0-9]*$/.test(DEFINES.__SH_LEASE_MS__))
    throw new Error(`__SH_LEASE_MS__ must be a positive integer of milliseconds, got ${DEFINES.__SH_LEASE_MS__}`);
// The same for a worker-hosted run's python_exec cell (src/python/py-lease.ts `PY_LEASE_MS`): `--define __PY_LEASE_MS__=5000`.
DEFINES.__PY_LEASE_MS__ ??= "15000";
if (!/^[1-9][0-9]*$/.test(DEFINES.__PY_LEASE_MS__))
    throw new Error(`__PY_LEASE_MS__ must be a positive integer of milliseconds, got ${DEFINES.__PY_LEASE_MS__}`);
// The same for a worker-built run's isolated exec (src/sw/sw-exec-task.ts `EXEC_LEASE_MS`): `--define __EXEC_LEASE_MS__=5000`.
DEFINES.__EXEC_LEASE_MS__ ??= "15000";
if (!/^[1-9][0-9]*$/.test(DEFINES.__EXEC_LEASE_MS__))
    throw new Error(`__EXEC_LEASE_MS__ must be a positive integer of milliseconds, got ${DEFINES.__EXEC_LEASE_MS__}`);
// And the ceiling a detached cell runs under (`PY_DETACHED_MAX_MS`), in ms: the shipped 3600000 (60 min) unless a cell defines it.
DEFINES.__PY_DETACHED_MAX_MS__ ??= "3600000";
if (!/^[1-9][0-9]*$/.test(DEFINES.__PY_DETACHED_MAX_MS__))
    throw new Error(`__PY_DETACHED_MAX_MS__ must be a positive integer of milliseconds, got ${DEFINES.__PY_DETACHED_MAX_MS__}`);
// The links sentence (src/agent/prompts.ts `LINKS_CLAUSE`): on unless a bench variant says `--define __ML_LINKS_SENTENCE__='"off"'`.
DEFINES.__ML_LINKS_SENTENCE__ ??= JSON.stringify("on");
if (![JSON.stringify("on"), JSON.stringify("off")].includes(DEFINES.__ML_LINKS_SENTENCE__))
    throw new Error(`__ML_LINKS_SENTENCE__ must be "on" or "off", got ${DEFINES.__ML_LINKS_SENTENCE__}`);
// The bench-only Secrets section of agent_api_docs and its count-line pointer (src/tools/secrets-docs-arm.ts): "none"
// (what ships) unless a bench variant of the three-arm secrets sweep says `--define __SECRETS_DOCS__='"search"'` or `'"pointer"'`.
DEFINES.__SECRETS_DOCS__ ??= JSON.stringify("none");
if (![JSON.stringify("none"), JSON.stringify("search"), JSON.stringify("pointer")].includes(DEFINES.__SECRETS_DOCS__))
    throw new Error(`__SECRETS_DOCS__ must be "none", "search" or "pointer", got ${DEFINES.__SECRETS_DOCS__}`);

// Core (injected/content/background/popup/sidebar-shell) is left UNminified so
// injected.js stays readable when inspected in devtools. The sidebar app is a
// compiled Preact bundle (not meant to be read) and pulls in highlight.js, so
// it's minified — and so is the CodeMirror chunk beside it, which is third-party
// code nobody reads and triples in size unminified.
// The chat page is the same kind of thing as the sidebar app — a compiled Preact bundle that renders the shared
// session views — so it is minified beside it rather than left readable with the worker's own code.
const { "sidebar-app": sidebarApp, "cm-editor": cmEditor, chat: chatPage, "mermaid-frame": mermaidFrame, ...coreEntries } = ENTRIES;
const uiEntries = { "sidebar-app": sidebarApp, "cm-editor": cmEditor, chat: chatPage, "mermaid-frame": mermaidFrame };
const base = {
    outdir: BUILD_DIR,
    bundle: true,
    format: "iife",      // classic scripts — required for content/injected scripts
    target: ["chrome114"],
    jsx: "automatic",    // the sidebar entry is Preact TSX
    jsxImportSource: "preact",
    loader: { ".css": "text" },   // import highlight.js theme CSS as a string (injected into the shadow root)
    define: DEFINES,
    logLevel: "info",
};

function copyAssets() {
    for (const [src, dst] of ASSETS) cpSync(src, `${BUILD_DIR}/${dst}`);
}

// KaTeX web fonts → dist/fonts/. katex.min.css (bundled into sidebar-app as text, injected as a
// <style>) references `fonts/KaTeX_*.woff2`, resolved relative to sidebar.html. Copy the woff2s
// (modern; the css also lists woff/ttf fallbacks a modern browser never fetches). Static → copy once.
/** The session archive's SQLite build, beside archive-worker.js. */
function copySqlite() {
    cpSync("node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm", `${BUILD_DIR}/sqlite3.wasm`);
}

/** libwebp's encoder, both builds, beside image-worker.js: it picks the SIMD one where the engine has SIMD. */
function copyWebp() {
    for (const f of ["webp_enc.wasm", "webp_enc_simd.wasm"]) cpSync(`node_modules/@jsquash/webp/codec/enc/${f}`, `${BUILD_DIR}/${f}`);
}

/** pdf.js's run-time files beside pdf-worker.js: the JBIG2/JPX/ICC wasm, the predefined CMaps, the 14 standard fonts. Not
 *  its `*_nowasm_fallback.js` (this CSP allows wasm), nor quickjs-eval (PDF scripting, never run). */
function copyPdfjs() {
    const from = "node_modules/pdfjs-dist", to = `${BUILD_DIR}/pdfjs`;
    mkdirSync(to, { recursive: true });
    const keep = (src) => !/nowasm_fallback|quickjs/.test(src);
    for (const [dir, dest] of [["wasm", "wasm"], ["cmaps", "cmaps"], ["standard_fonts", "standard_fonts"], ["iccs", "iccs"]]) {
        cpSync(`${from}/${dir}`, `${to}/${dest}`, { recursive: true, filter: keep });
    }
}

function copyKatexFonts() {
    const dir = "node_modules/katex/dist/fonts";
    if (!existsSync(dir)) { console.warn("⚠ katex not installed — math rendering disabled (npm i)."); return; }
    mkdirSync(`${BUILD_DIR}/fonts`, { recursive: true });
    for (const f of readdirSync(dir)) if (f.endsWith(".woff2")) cpSync(`${dir}/${f}`, `${BUILD_DIR}/fonts/${f}`);
}

// Offline python_exec runtime → dist/pyodide/: the Pyodide CORE (from `pyodide-core/`, else the `pyodide` npm
// devDep) + the numpy/Pillow wheels (from `npm run fetch-pyodide`, which the npm package
// doesn't ship). All optional — a missing piece just means the python_exec tool won't
// load; nothing else breaks. Copied once (not per watch-rebuild — it's ~17 MB static).
const PYODIDE_CORE = ["pyodide.mjs", "pyodide.asm.mjs", "pyodide.asm.wasm", "python_stdlib.zip", "pyodide-lock.json"];
function copyPyodide() {
    if (!existsSync("node_modules/pyodide")) { console.warn("⚠ pyodide not installed — python_exec disabled (npm i)."); return; }
    mkdirSync(`${BUILD_DIR}/pyodide`, { recursive: true });
    // The restricted-mode core (npm run fetch-pyodide) wins when it is there; the stock npm core is the fallback.
    // A core left by an older pin must not ship under a bumped one: fetch-pyodide records "<name> <sha256>" in .pin,
    // and a core with no .pin is unverified, so it counts as a mismatch while a sha is pinned.
    if (existsSync("pyodide-core/pyodide.mjs")) {
        const pinned = JSON.parse(readFileSync("tools/pyodide-dist.json", "utf8")).artefact.sha256;
        const have = existsSync("pyodide-core/.pin") ? readFileSync("pyodide-core/.pin", "utf8").trim().split(" ")[1] : "(no .pin)";
        if (pinned && have !== pinned) throw new Error(`pyodide-core/ holds sha256 ${have} but tools/pyodide-dist.json pins ${pinned}: run \`npm run fetch-pyodide\``);
    }
    const coreDir = PYODIDE_CORE.every(f => existsSync(`pyodide-core/${f}`)) ? "pyodide-core" : "node_modules/pyodide";
    if (coreDir === "node_modules/pyodide") console.warn("⚠ pyodide-core/ missing — python_exec runs STOCK Pyodide, without the restricted-mode fork.");
    for (const f of PYODIDE_CORE) cpSync(`${coreDir}/${f}`, `${BUILD_DIR}/pyodide/${f}`);
    if (existsSync("pyodide-wheels")) {
        for (const w of readdirSync("pyodide-wheels")) cpSync(`pyodide-wheels/${w}`, `${BUILD_DIR}/pyodide/${w}`);
    } else {
        console.warn("⚠ pyodide-wheels/ missing — run `npm run fetch-pyodide` to enable python_exec (numpy/Pillow).");
    }
}

// The STAGING dir is what gets cleared — never the live one. In watch mode these are the same path, which
// is the pre-existing behaviour and is what watch wants.
rmSync(BUILD_DIR, { recursive: true, force: true });
mkdirSync(BUILD_DIR, { recursive: true });

// api-docs.gen.ts — the agent_api_docs tool's payload, lifted from contract.ts. Generated
// BEFORE bundling (tools.ts imports it) and gitignored, so the shipped reference can never
// drift from the interface. Rewritten only when it changes, so --watch doesn't self-trigger.
writeApiDocs();
// build-info.gen.ts — the harness's own provenance (repo URL, commit + date, build time) that
// agent_api_docs reports, captured from git at build time (gitignored; the extension can't run git live).
writeBuildInfo();
// isolated-kit.gen.ts — the pointer value an isolated exec's `ml.dereference` returns, as one source string the worker
// splices into that exec's wrapper (sw-isolated-exec.ts). Gitignored, like the two above.
writeIsolatedKit();
// core-env.gen.ts — the pinned core's wheel tags and marker environment python_install judges PyPI wheels against,
// from the package oracle's env.json (gen-core-env.mjs). Gitignored too.
writeCoreEnv();
// pkg-shipped.gen.ts — the lock files the extension ships (the pyodide-wheels/ the copy below takes), which python_install's
// card counts as in the core (gen-pkg-shipped.mjs). Gitignored too.
writePkgShipped();
writePkgCore();
// docs/spec/export.schema.json — the JSON export contract in a language-neutral form, lifted from
// export-schema.ts. CHECKED IN (not gitignored like the two above): it is a published spec people link to
// and generate parsers from, so it has to exist in the repo, and `tests/export-schema.test.mjs` fails if
// an edit left it stale.
writeSchema();

if (watch) {
    const copyPlugin = { name: "copy-assets", setup(b) { b.onEnd(() => copyAssets()); } };
    const coreCtx = await esbuild.context({ ...base, entryPoints: coreEntries, plugins: [copyPlugin] });
    const sidebarCtx = await esbuild.context({ ...base, entryPoints: uiEntries, minify: true, plugins: [copyPlugin] });
    await coreCtx.watch();
    await sidebarCtx.watch();
    copyPyodide(); copyKatexFonts(); copySqlite(); copyWebp(); copyPdfjs();   // once — static, not worth recopying on every rebuild
    console.log(`watching… (${OUTDIR}/)`);
} else {
    try {
    await esbuild.build({ ...base, entryPoints: coreEntries });
    await esbuild.build({ ...base, entryPoints: uiEntries, minify: true });
    // NOTE: the pure modules (locate, readonly-exec, python-runtime, agent-loop, auto-approve,
    // run-delegation, agent-host) used to be bundled here as standalone CJS for the node unit
    // tests. They aren't anymore — those tests `require("../<name>.ts")` directly under the
    // `tsx` loader (`npm test`), so go-to-definition/find-usages resolves into the source.
    // The vm/integration tests still read the BUNDLES above as text, so those entries stay.
    copyAssets();
    copyPyodide();
    copyKatexFonts();
    copySqlite();
    copyWebp();
    copyPdfjs();
    // Regenerate the standalone visual previews (gitignored build artifacts): locate's canvas
    // annotate() label placement, and the legend word-clipping "visual test" notebook (CI uploads
    // the latter so a failing legend case can be reviewed by eye). Open the HTMLs in a browser.
    await generatePreview();
    await generateLegendPreview();
    // The chat page's web bundle (dist-web/), which fails on any `chrome.*` reference. Only for the real build: a
    // variant built elsewhere with --outdir is an experiment on the extension, and has no web page to go with it.
    if (!argValue("--outdir")) await buildWeb();
    // Everything succeeded, so the staged build replaces the live one. Anything that throws above leaves
    // `dist/` exactly as it was — the whole point — and the stage is cleaned up on the way out.
    rmSync(OUTDIR, { recursive: true, force: true });
    renameSync(BUILD_DIR, OUTDIR);
    console.log(`built ${OUTDIR}/ (+ tools/annotate-preview.html, tools/legend-notebook.html)`);
    } catch (err) {
        // SAY that the old build is still there. Not keeping dist/ was its own failure mode — a loaded
        // extension with no manifest — but "your last good build is still installed" is the sort of good
        // news that misleads if it is silent: a silenced build now looks exactly like a successful one, and
        // whatever you were about to test is the PREVIOUS bundle. Which is how this line got written.
        rmSync(BUILD_DIR, { recursive: true, force: true });
        console.error(`\n✗ build FAILED — ${OUTDIR}/ is untouched and still holds the PREVIOUS build.`);
        console.error(`  Anything you run now tests that older bundle, not your current source.\n`);
        throw err;
    }
}
