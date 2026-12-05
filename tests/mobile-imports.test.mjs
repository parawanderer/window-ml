// mobile-imports.test.mjs — the phone app may only take VALUES from the folders Metro watches.
//
// This exists because the failure is silent in every cheap place it could be caught. A value imported from, say,
// `src/text-size.ts` typechecks (tsc resolves the whole repo), runs in the simulator's debug bundle, and then fails
// the RELEASE build with "Unable to resolve module" — which `xcodebuild` reports as exit 65 and the install script
// prints as three lines of notes and `** BUILD FAILED **`. It shipped once, on a green PR.
//
// TYPE-ONLY imports are exempt and deliberately so: they are erased before Metro sees them, which is why the app can
// name `SessionSummary` from `src/session/session-host.ts` without that file having to move.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");

/** The folders `mobile/metro.config.js` adds to Metro's watch list, read from it rather than repeated here. */
function watched() {
    const cfg = readFileSync(join(ROOT, "mobile/metro.config.js"), "utf8");
    const m = cfg.match(/config\.watchFolders\s*=\s*\[([^\]]*)\]/);
    assert.ok(m, "metro.config.js still sets watchFolders as a literal list");
    return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

/** Every `.ts`/`.tsx` under a directory, recursively. */
function sources(dir, out = []) {
    for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) sources(p, out);
        else if (/\.tsx?$/.test(name)) out.push(p);
    }
    return out;
}

test("the phone app imports values only from the folders Metro watches", () => {
    const ok = watched();
    const files = [join(ROOT, "mobile/App.tsx"), ...sources(join(ROOT, "mobile/src"))];
    const bad = [];
    for (const file of files) {
        const text = readFileSync(file, "utf8");
        // `import type …` and `import { type X }` are erased; anything else brings the module into the bundle.
        for (const m of text.matchAll(/^import\s+(type\s+)?([^;]*?)\s*from\s*"((?:\.\.\/)+src\/[^"]+)"/gm)) {
            const [, typeOnly, clause, spec] = m;
            if (typeOnly) continue;
            if (/^\s*\{\s*(type\s+[^,}]+,?\s*)+\}$/.test(clause)) continue;   // every member marked `type`
            const rest = spec.replace(/^(\.\.\/)+src\//, "");
            if (!ok.some((d) => rest.startsWith(`${d}/`))) bad.push(`${file.slice(ROOT.length + 1)} → ${spec}`);
        }
    }
    assert.deepEqual(bad, [], `these would fail the RELEASE bundle; move them under ${ok.join(", ")}`);
});

// --- and nothing it reaches may need a package the phone does not have ---
// The test above checks ONE HOP: that the app's own files take values only from the watched folders. That
// argument was sound and then stopped covering the thing it was built for, because a watched folder can
// acquire a dependency of its own. `src/pairing/api.ts` gained `import { signal } from "@preact/signals"` for
// three signals no phone screen reads; the file is in a watched folder, so the hop check passed, and Metro
// resolves a module-scope import whether or not anything uses what it binds. Every PR stayed green while the
// release bundle failed on main for two days, because `mobile-android` is skipped on a PR that touches none of
// the watched paths. So: walk the graph the phone actually reaches, and demand every package it lands on be one
// `mobile/` declares.
/** Resolve a relative specifier the way Metro does: the file itself, a `.ts`/`.tsx` extension, or its index. */
function resolveLike(fromFile, spec) {
    const base = join(fromFile, "..", spec);
    for (const c of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
        try { if (statSync(c).isFile()) return c; } catch { /* not this one */ }
    }
    return null;
}

/**
 * The specifiers of every VALUE import in a module's text, in order: static `import … from`, `export … from` and bare
 * `import "…"`, and dynamic `import("…")` calls, which Metro resolves at bundle time like any other. Erased forms are
 * left out: `import type`, a clause whose every member is marked `type`, and a dynamic import in a TYPE position
 * (`typeof import("…")`, or `import("…").Name` used as a type query, where `Name` is anything but `then`/`catch`/
 * `finally`).
 * @param {string} text the module's source
 * @returns {string[]}
 */
function valueImports(text) {
    const out = [];
    // A clause never runs past a line that starts another import or export: an `export type X = …` with no `;` would
    // otherwise lazily swallow the next statement, and with it a value import, into its type-only match.
    const clauseRe = /^(?:import|export)\s+(type\s+)?((?:(?!^(?:import|export)\b)[^;])*?)\s*from\s*"([^"]+)"|^import\s+"([^"]+)"/gm;
    for (const m of text.matchAll(clauseRe)) {
        const [, typeOnly, clause, spec, bareSideEffect] = m;
        if (typeOnly) continue;
        if (clause && /^\s*\{\s*(type\s+[^,}]+,?\s*)+\}$/.test(clause)) continue;   // every member marked `type`
        out.push(spec ?? bareSideEffect);
    }
    // Comments name modules in prose (`import("./contract").X` in a JSDoc), so they are blanked before the dynamic scan.
    const code = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
    for (const m of code.matchAll(/(typeof\s+)?(?<![\w$.])import\(\s*["'`]([^"'`]+)["'`]\s*\)(\s*\.\s*([A-Za-z_$][\w$]*))?/g)) {
        const [, typeofKw, spec, , member] = m;
        if (typeofKw) continue;
        if (member && !["then", "catch", "finally"].includes(member)) continue;   // `import("x").T`: a type query
        out.push(spec);
    }
    return out;
}

/**
 * Walk every VALUE import the phone's bundle reaches, from the app's own files into shared `src/` modules, and call
 * `visit(file, target, next)` for each: `target` the specifier, `next` the file a relative one resolves to (null for a
 * bare package or one that resolves to nothing). Type-only imports are erased before Metro sees them, so not walked.
 */
function walkPhone(visit) {
    // Seeded with the app's own files; the walk then follows only into shared `src/` modules, which is where a
    // dependency the phone has never heard of can hide.
    const seen = new Set();
    const queue = [join(ROOT, "mobile/App.tsx"), ...sources(join(ROOT, "mobile/src"))];
    while (queue.length) {
        const file = queue.pop();
        if (seen.has(file)) continue;
        seen.add(file);
        for (const target of valueImports(readFileSync(file, "utf8"))) {
            const next = target.startsWith(".") ? resolveLike(file, target) : null;
            visit(file, target, next);
            // Only shared `src/` modules are followed: the app's own tree is already fully seeded above.
            if (next && (next.startsWith(join(ROOT, "src")) || next.startsWith(join(ROOT, "mobile")))) queue.push(next);
        }
    }
}

// --- what the walk counts as a value import ---
// The graph rows below are only as good as this parser: a form it misses is an import the walk never follows.

test("a dynamic import() is a value import the walk follows, whether awaited, bound or chained with then", () => {
    assert.deepEqual(valueImports('const lazyFolder = () => import("../shell/session-folder");\n'), ["../shell/session-folder"]);
    assert.deepEqual(valueImports('const m = await import( "../shell/a" );\nimport("../shell/b").then((x) => x);\n'), ["../shell/a", "../shell/b"]);
});

test("a dynamic import in a type position is erased, so the walk does not follow it", () => {
    const text = [
        'let f: import("../shell/session-folder").SessionFolder;',
        'type H = typeof import("../shell/host-protocol");',
        '/** Takes an `import("../shell/x").Y`. */',
        '// see import("../shell/z")',
        "",
    ].join("\n");
    assert.deepEqual(valueImports(text), []);
});

test("an export type with no semicolon does not swallow the value import on the next line", () => {
    const text = 'export type Pair = { a: number }\nimport { folderRecordFits } from "../shell/session-folder"\nexport type { Q } from "../shell/q";\n';
    assert.deepEqual(valueImports(text), ["../shell/session-folder"]);
});

test("nothing the phone reaches imports a package mobile/ does not depend on", () => {
    const ok = watched().map((d) => join(ROOT, "src", d));
    const mobilePkg = JSON.parse(readFileSync(join(ROOT, "mobile/package.json"), "utf8"));
    const have = new Set([...Object.keys(mobilePkg.dependencies ?? {}), ...Object.keys(mobilePkg.devDependencies ?? {})]);
    const bad = [];
    walkPhone((file, target) => {
        if (target.startsWith(".")) return;
        // A bare specifier: `@scope/name` or `name`, with any subpath dropped.
        const pkg = target.startsWith("@") ? target.split("/").slice(0, 2).join("/") : target.split("/")[0];
        if (have.has(pkg) || pkg.startsWith("node:")) return;
        // Only a SHARED module is a finding here; the app's own files are the first test's business, and a
        // missing dep of its own would fail its build loudly rather than silently.
        if (ok.some((d) => file.startsWith(d))) bad.push(`${file.slice(ROOT.length + 1)} → ${pkg}`);
    });
    assert.deepEqual(bad, [], "Metro resolves a module-scope import whether or not the phone uses what it binds; move this out of the shared module, or add it to mobile/package.json");
});

// --- and every shared module it reaches stays inside the folders Metro watches ---
// The package walk above follows a relative import wherever it lands and checks only bare specifiers, so a watched
// module that takes a VALUE from an unwatched `src/` folder passed it. `src/archive/db.ts` imported `folderRecordFits`
// from `src/shell/session-folder.ts` (#2264): every check here was green, and main's `mobile-bundle` failed with
// "Unable to resolve module ../shell/session-folder". The first test is one hop from the app; this is every hop after.
test("every value import a shared module the phone reaches makes resolves inside the folders Metro watches", () => {
    const ok = watched().map((d) => join(ROOT, "src", d));
    const inWatched = (f) => ok.some((d) => f.startsWith(`${d}/`));
    const bad = [];
    walkPhone((file, target, next) => {
        if (!target.startsWith(".") || !inWatched(file)) return;
        if (!next) bad.push(`${file.slice(ROOT.length + 1)} → ${target} (resolves to nothing)`);
        else if (!inWatched(next)) bad.push(`${file.slice(ROOT.length + 1)} → ${next.slice(ROOT.length + 1)}`);
    });
    assert.deepEqual(bad, [], `Metro resolves only under mobile/ and ${ok.map((d) => d.slice(ROOT.length + 1)).join(", ")}: move what is imported into one of them (move-symbols), or make the import type-only`);
});

// --- and CI builds the bundle whenever one of those folders changes ---
// `mobile-bundle` runs on a PR only when the `changes` job's phone filter matches; it named src/native, src/pairing
// and src/chat after archive and contract were watched, so #2264 (src/archive/, src/shell/) skipped the bundle and
// only main, where the filter is forced on, built it.
test("the CI phone filter names every folder Metro watches", () => {
    const yml = readFileSync(join(ROOT, ".github/workflows/tests.yml"), "utf8");
    const line = yml.split("\n").find((l) => l.includes("grep -qE '^(mobile/|src/("));
    assert.ok(line, "tests.yml still filters the phone's inputs with one grep starting ^(mobile/|src/(…)/");
    const m = line.match(/src\/\(([^)]*)\)\//);
    assert.ok(m, "the phone filter lists its src/ folders as src/(a|b|…)/");
    const named = m[1].split("|").sort();
    assert.deepEqual(named, [...watched()].sort(), "the phone filter in tests.yml and watchFolders in mobile/metro.config.js must name the same src/ folders");
});
