// nb-checkout.test.mjs — a notebook run in one checkout never reads or writes another checkout's pinned extracts: nb.mjs
// refuses an environment that belongs to another clone (venvIssue), and wmlnb.extract refuses a path outside the
// checkout it runs in.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { venvIssue } from "../scripts/nb.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = () => realpathSync(mkdtempSync(path.join(tmpdir(), "nb-checkout-")));

/** A checkout-shaped folder with a `.venv` whose editable wmlnb points at `src` (none when `src` is null). */
function checkout(src) {
    const root = tmp();
    mkdirSync(path.join(root, "notebooks", "src"), { recursive: true });
    const site = path.join(root, ".venv", "lib", "python3.12", "site-packages");
    mkdirSync(site, { recursive: true });
    if (src) writeFileSync(path.join(site, "_editable_impl_wmlnb.pth"), `${src(root)}\n`);
    return root;
}

// --- nb.mjs: the environment is this checkout's ---

test("venvIssue: a .venv of this checkout whose wmlnb is this checkout's notebooks/src is accepted", () => {
    assert.equal(venvIssue(checkout((r) => path.join(r, "notebooks", "src"))), null);
});

test("venvIssue: no .venv at all is not this check's concern (run() says to set one up)", () => {
    assert.equal(venvIssue(tmp()), null);
});

test("venvIssue: a .venv symlinked from another clone is refused, and the message names the fix", () => {
    const other = checkout((r) => path.join(r, "notebooks", "src")), here = tmp();
    symlinkSync(path.join(other, ".venv"), path.join(here, ".venv"));
    const issue = venvIssue(here);
    assert.match(issue, /not this checkout's/);
    assert.match(issue, /nb\.mjs setup/);
});

test("venvIssue: this checkout's own .venv with an editable wmlnb from another clone is refused", () => {
    const other = tmp();
    mkdirSync(path.join(other, "notebooks", "src"), { recursive: true });
    const issue = venvIssue(checkout(() => path.join(other, "notebooks", "src")));
    assert.match(issue, /another checkout's/);
});

// --- wmlnb.extract: the pinned file is inside the checkout the notebook runs in ---

/** Run `wmlnb.extract(target, …)` from `cwd` with this repository's wmlnb; the exit status and stderr. */
function extractFrom(cwd, target) {
    const code = `import wmlnb\nwmlnb.extract(${JSON.stringify(target)}, lambda: [1], source={"t": 1})\n`;
    const r = spawnSync("python3", ["-c", code], { cwd, encoding: "utf8", env: { ...process.env, PYTHONPATH: path.join(REPO, "notebooks", "src") } });
    return { status: r.status, stderr: r.stderr };
}

/** A fresh git repository, as a checkout the notebook runs in. */
function gitRepo() {
    const root = tmp();
    spawnSync("git", ["init", "-q", root]);
    return root;
}

test("extract: a path inside the working directory's checkout is written", () => {
    const repo = gitRepo();
    const r = extractFrom(repo, path.join(repo, "data", "x.json"));
    assert.equal(r.status, 0, r.stderr);
});

test("extract: a path in ANOTHER checkout is refused, with the reason and the fix, and nothing is written there", () => {
    const here = gitRepo(), other = gitRepo();
    const target = path.join(other, "data", "x.json");
    const r = extractFrom(here, target);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /outside this checkout/);
    assert.match(r.stderr, /nb\.mjs setup/);
    assert.equal(spawnSync("test", ["-e", target]).status, 1, "no file written in the other checkout");
});
