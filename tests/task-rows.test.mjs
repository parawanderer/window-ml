// task-rows.test.mjs — the background-task list's rules (src/chat/task-rows.ts): the words a row draws, grouping, the
// filters, what "Stop all running" stops and says, and the count beside the nav's button. docs/spec/CHAT_PAGE.md,
// "Background tasks".
"use strict";
import { test } from "node:test";
import assert from "node:assert/strict";

const T = await import("../src/chat/task-rows.ts");
const { demoTaskRows, SUMMARY_AT_CAP } = await import("../src/chat/task-fixture.ts");

const NOW = 1_795_100_000_000;
const KEYS = { waiting: "laptop:3f9a0c21", chat: "laptop:7b21d4e8", gone: "laptop:0ddba115" };
const rows = () => demoTaskRows(NOW, KEYS);
const row = (over = {}) => ({ id: "t1", kind: "sh", lifetime: "background", summary: "x", status: "running", startedMs: NOW - 1000,
    owner: { session: KEYS.waiting, run: "r1", step: 2, gone: false, title: null }, waiting: false, stopCost: "kills-process", ...over });

// --- what a row says ---

test("task rows: each kind draws its tool's name, each status its word, and one wording for an unconfirmed stop", () => {
    assert.deepEqual(Object.values(T.TASK_TOOL), ["ml.sh", "python_exec", "exec", "fetch"]);
    assert.equal(T.taskStatusText(row({ status: "failed", end: { ms: NOW, code: 2 } })), "failed, exit 2");
    assert.equal(T.taskStatusText(row({ status: "failed", end: { ms: NOW, code: null } })), "failed", "no code, no exit");
    assert.equal(T.taskStatusText(row({ status: "orphaned" })), T.NOT_CONFIRMED);
    assert.equal(T.stopAllReport([true, false, false]), `2 ${T.NOT_CONFIRMED}`, "the report uses the row's own words");
    assert.equal(T.stopAllReport([true, true]), "");
    for (const s of T.TASK_STATUSES) assert.ok(T.taskDot({ status: s }).status, s);
    assert.equal(T.taskDot({ status: "orphaned" }).warn !== undefined, true, "amber, with its own sentence");
});

test("task rows: a kind outside the four draws as its own text, an Object member's name included, and the filter still answers", () => {
    assert.equal(T.taskToolName("sh"), "ml.sh");
    assert.equal(T.taskToolName("wasm"), "wasm");
    assert.equal(T.taskToolName("toString"), "toString", "own keys only, never a prototype member");
    assert.equal(T.taskToolName("__proto__"), "__proto__");
    const odd = [row({ id: "a", kind: "wasm", summary: "x" }), row({ id: "b", kind: "constructor", summary: "y" })];
    assert.deepEqual(T.filterTasks(odd, { statuses: new Set(), text: "WASM" }).map((r) => r.id), ["a"]);
    assert.deepEqual(T.filterTasks(odd, { statuses: new Set(), text: "nothing" }), []);
});

test("task rows: every stop cost has words, and the Python one names what is lost", () => {
    for (const c of ["kills-process", "may-reset-python", "aborts-request", "stops-waiting"]) assert.ok(T.STOP_COST_WORDS[c], c);
    assert.match(T.STOP_COST_WORDS["may-reset-python"], /Python names are lost/);
});

test("task rows: elapsed runs to the end once ended, to now while running, moved onto this clock, never negative", () => {
    assert.equal(T.taskElapsedMs(row({ startedMs: 1000, end: { ms: 4000, code: 0 } }), NOW), 3000);
    assert.equal(T.taskElapsedMs(row({ startedMs: NOW - 5000 }), NOW), 5000);
    assert.equal(T.taskElapsedMs(row({ startedMs: NOW - 5000 }), NOW, 2000), 3000, "the runtime's clock is 2 s behind this one");
    assert.equal(T.taskElapsedMs(row({ startedMs: NOW + 9000 }), NOW), 0, "a skewed clock never draws a negative time");
});

test("task rows: the owner reads 'run r, step n', or 'run r' with no step", () => {
    assert.equal(T.taskOwnerText({ run: "r2", step: 4 }), "run r2, step 4");
    assert.equal(T.taskOwnerText({ run: "r2", step: null }), "run r2");
});

// --- grouping and the filters ---

test("task rows: grouped by session in the feed's order; a gone session carries its last known title", () => {
    const g = T.groupTasks(rows());
    assert.deepEqual(g.map((x) => x.session), [KEYS.waiting, KEYS.chat, KEYS.gone]);
    assert.deepEqual(g[0].rows.map((r) => r.id), ["t1", "t2", "t3", "t4"]);
    assert.equal(g[2].gone, true);
    assert.equal(g[2].title, "Local preview server");
    assert.equal(g[0].gone, false);
});

test("task rows: the filters narrow by status (none on means all) and by literal text over the tool and the summary", () => {
    const all = rows();
    assert.equal(T.filterTasks(all, { statuses: new Set(), text: "" }).length, all.length);
    assert.deepEqual(T.filterTasks(all, { statuses: new Set(["running"]), text: "" }).map((r) => r.id), ["t1", "t2", "t5", "t8"]);
    assert.deepEqual(T.filterTasks(all, { statuses: new Set(), text: "PYTHON_EXEC" }).map((r) => r.id), ["t2", "t7"], "the tool's name, any case");
    assert.deepEqual(T.filterTasks(all, { statuses: new Set(), text: "rsync" }).map((r) => r.id), ["t5"]);
    assert.deepEqual(T.filterTasks(all, { statuses: new Set(), text: ".*" }), [], "the text is literal, never a pattern");
});

// --- Stop all ---

test("stop all: the plan is the running rows shown, with how many may reset Python, and its confirm says both", () => {
    const p = T.stopAllPlan(rows());
    assert.deepEqual(p.tasks.map((t) => t.id), ["t1", "t2", "t5", "t8"]);
    assert.equal(p.pythonResets, 1);
    assert.deepEqual(T.stopAllWords(p), { title: "Stop 4 running tasks?", cost: "1 of them may reset Python: their runs' Python names are lost." });
    assert.equal(T.stopAllWords(T.stopAllPlan(rows().filter((r) => r.id === "t1"))).cost, null, "no Python line when none");
    assert.equal(T.stopAllWords(T.stopAllPlan(rows().filter((r) => r.id === "t1"))).title, "Stop 1 running task?");
});

test("stop all: a row that ended between the confirm and the click is skipped; one that started after is never added", () => {
    const p = T.stopAllPlan(rows());
    const later = rows().map((r) => (r.id === "t5" ? { ...r, status: "done", end: { ms: NOW, code: 0 } } : r));
    later.push(row({ id: "t99" }));
    assert.deepEqual(T.stillRunning(p, later).map((t) => t.id), ["t1", "t2", "t8"]);
});

// --- the nav's count, and other runtimes ---

test("task count: sums background.running over the feed's runtime only; another runtime's work is said, not counted", () => {
    const idx = new Map([
        ["laptop:a", { id: { runtime: "laptop", hash: "a" }, background: { running: 2, waiting: 1 } }],
        ["laptop:b", { id: { runtime: "laptop", hash: "b" } }],
        ["lab-box:c", { id: { runtime: "lab-box", hash: "c" }, background: { running: 5, waiting: 0 } }],
    ]);
    assert.equal(T.runningTaskCount(idx, "laptop"), 2);
    assert.equal(T.anyBackground(idx, "laptop"), true);
    assert.equal(T.otherRuntimeTasks(idx, "laptop"), true);
    assert.equal(T.anyBackground(new Map([["laptop:b", idx.get("laptop:b")]]), "laptop"), false);
    assert.equal(T.anyBackground(new Map([["lab-box:c", idx.get("lab-box:c")]]), "laptop"), false, "another runtime's work draws no button");
    assert.equal(T.runtimeOfKey("a:b:c"), "a:b", "split on the LAST ':'");
});

test("task fixture: a summary at the 120-character cap ends in its ellipsis", () => {
    assert.equal(SUMMARY_AT_CAP.length, 120);
    assert.ok(SUMMARY_AT_CAP.endsWith("…"));
});
