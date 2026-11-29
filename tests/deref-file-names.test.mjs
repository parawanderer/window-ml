// deref-file-names.test.mjs — code's `ml.dereference` of an attached file reads it as the `/files` mount gives it: its
// text masked before any pipe runs, and `file.name` the name a listing shows (FILE_ATTACHMENTS.md, "Names under
// `/files`", rule 5, and "The scrub"). Every code caller reads through `derefWhole` (worker-readonly-ml.ts): the wire
// (a Python cell), an isolated exec's pre-reads and re-pipes (sw-run-host.ts) and a survey's `ml.dereference`.
// e3's tests/redteam-deref-name-leak.test.mjs holds the leaks found; these rows hold the value registered AFTER the
// file was attached, which the attach's own turn scrub never saw, so the stored row still holds it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { wireRun, wireCall } from "./ml-wire-harness.mjs";

const { fileId } = await import("../src/pointers/file-pointer.ts");
const { WIRE_VALUE_CAP } = await import("../src/sw/sw-ml-wire.ts");

const T = { timeout: 40000 };
const SECRET = "sekret-late";
const SHOWN_PART = "[REDACTED:K_LATE]";
const STORED = `${SECRET}-notes.txt`;
const SHOWN = `${SHOWN_PART}-notes.txt`;
const TEXT = `boot ok\n${SECRET} in the body\nretry\n`;
/** The session's fake for `SECRET`: `RDCT` and letters and digits, its length (SECRET_HANDLES.md, rulings 100 and 101). */
const FAKE = `RDCT[A-Za-z0-9]{${SECRET.length - 4}}`;
const MASKED = new RegExp(`^boot ok\\n(${FAKE}) in the body\\nretry\\n$`);
const REGISTRY = { ml_secret_registry: [{ name: "K_LATE", value: SECRET }] };

/**
 * A worker-built run holding one attached text file; once it is attached, the person registers `SECRET`, and then the
 * cell calls `ml.dereference` on the file.
 * @param o `name` and `text` of the file, the `pipe`, `register: false` to register nothing, and `before(bg)` run in
 *   the cell just before the call
 * @returns the wire's answer
 */
async function cellRead({ name = STORED, text = TEXT, pipe, register = true, before } = {}) {
    let answer;
    await wireRun(async (wire, bg) => {
        if (register) bg.setLocal(REGISTRY);
        await before?.(bg);
        answer = await wireCall(bg, wire, "dereference", [`@file:${fileId(wire.run, 1)}`, ...(pipe ? [{ pipe }] : [])]);
    }, { files: [{ name, type: "text/plain", text }], calls: [{ name: "python_exec", args: { code: "print(1)" } }], store: true });
    return answer;
}

// --- the wire: a Python cell's ml.dereference ---

test("a cell's ml.dereference of a file masks a value registered after the attach as /files does: the session's fake, at the value's length", T, async () => {
    const answer = await cellRead();
    assert.match(answer.value?.text ?? "", MASKED, JSON.stringify(answer).slice(0, 200));
    assert.ok(!JSON.stringify(answer).includes(SECRET), JSON.stringify(answer.value?.meta));
});

test("the answer's file.name is the name a listing shows, and nothing else in its meta names the stored one", T, async () => {
    const answer = await cellRead();
    assert.equal(answer.value?.meta?.file?.name, SHOWN);
    assert.equal(answer.value?.meta?.value, undefined, "the store's key stays in the worker");
});

test("the mask runs before the pipe: a grep for the value finds no line, and a line holding it comes back masked", T, async () => {
    assert.equal((await cellRead({ pipe: `grep ${SECRET}` })).value?.text, "");
    const line = await cellRead({ pipe: "grep body" });
    assert.match(line.value?.text ?? "", new RegExp(`^${FAKE} in the body$`));
    assert.equal(line.value?.meta?.file?.name, SHOWN);
});

test("past the wire's cap the pointer is labelled with the shown name, its token the id", T, async () => {
    const answer = await cellRead({ text: `${SECRET}\n${"a".repeat(WIRE_VALUE_CAP + 1000)}` });
    assert.ok(answer.pointer, JSON.stringify(answer).slice(0, 160));
    assert.equal(answer.pointer.label, SHOWN);
    assert.match(answer.pointer.token, /^@file:/);
});

test("when the registered values cannot be read, a cell gets Failed and none of the file's text", T, async () => {
    const answer = await cellRead({
        before: (bg) => {
            const get = bg.context.chrome.storage.sync.get;
            bg.context.chrome.storage.sync.get = async () => { throw new Error("storage is gone"); };
            setTimeout(() => { bg.context.chrome.storage.sync.get = get; }, 2000);
        },
    });
    assert.equal(answer.error?.code, "Failed", JSON.stringify(answer).slice(0, 200));
    // The wire's error scrub needs the same config, so it fails closed over this sentence; a survey gets it as written.
    assert.ok(/the registered secrets could not be read, so this file's text is withheld\./.test(answer.error.message) || answer.error.message === "The request failed.", answer.error.message);
    assert.ok(!JSON.stringify(answer).includes("boot ok"), "no text crosses");
    assert.equal(answer.value, undefined);
});

test("control: a plain-named file with no registered value reads as itself, name and text", T, async () => {
    const answer = await cellRead({ name: "server.log", register: false });
    assert.equal(answer.value?.text, TEXT);
    assert.equal(answer.value?.meta?.file?.name, "server.log");
});

test("control: the head line the model's tool writes for a file never reaches code", T, async () => {
    const answer = await cellRead({ pipe: "grep boot" });
    assert.equal(answer.value?.text, "boot ok");
    assert.ok(!JSON.stringify(answer).includes("attached by the person"), JSON.stringify(answer).slice(0, 200));
});

// --- every code caller reads through derefWhole ---

test("every code caller of a file's dereference goes through derefWhole, and the model's tool does not", () => {
    // A new caller that reads a file some other way would not be masked; this list is the one to extend with it.
    const hits = execFileSync("git", ["grep", "-n", "derefWhole(", "--", "src"], { encoding: "utf8" }).trim().split("\n")
        .filter((l) => !/export async function derefWhole/.test(l)).map((l) => l.split(":")[0]).sort();
    assert.deepEqual([...new Set(hits)], ["src/sw/sw-ml-wire.ts", "src/sw/sw-run-host.ts", "src/sw/worker-readonly-ml.ts"]);
    const host = readFileSync(new URL("../src/sw/sw-run-host.ts", import.meta.url), "utf8");
    assert.match(host, /whole \? await derefWhole\(runId, fn, ref/, "an isolated exec's pre-read of a file is derefWhole's");
    assert.match(host, /if \(!whole && r\.meta\?\.file\) return \{ ref, pipe, error:/, "the main world is refused a file");
    assert.match(host, /\(ref: string, pipe\?: string \| string\[\]\) => derefWhole\(runId, fn, ref/, "an isolated exec's re-pipe is derefWhole's");
    const survey = readFileSync(new URL("../src/sw/worker-readonly-ml.ts", import.meta.url), "utf8");
    assert.match(survey, /const read = await derefWhole\(runId, deref, String\(ref \?\? ""\)/, "a survey's ml.dereference is derefWhole's");
    const loop = readFileSync(new URL("../src/agent/agent-loop.ts", import.meta.url), "utf8");
    assert.ok(!/derefWhole\(/.test(loop), "the model's tool reads unmasked, and its result crosses forModel");
});
