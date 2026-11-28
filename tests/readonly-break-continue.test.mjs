"use strict";
// readonly-break-continue.test.mjs — unlabelled `break`, unlabelled `continue` and the classic `for (init; test; update)` in
// the read-only exec dialect, exec realm only. Semantics as JavaScript's; the step budget bounds every turn. The rows that
// pin what stays out (labels, `throw`, `switch`) are in tests/readonly-while.test.mjs. docs/dev/readonly-exec.md, "Halting".
import { test } from "node:test";
import assert from "node:assert";
import { JSDOM } from "jsdom";
import { evalReadonly, NotInDialect, Denied, ResourceStop } from "../src/readonly-exec.ts";
import { AnswerSet, makeAnswerFacade } from "../src/pointers/answer-set.ts";
import { evalReadonlyInWorker } from "../src/sw/sw-readonly.ts";
import { readonlyRefused } from "../src/agent/approval.ts";
import { evalPolicy } from "../src/readonly-exec.ts";

const doc = () => new JSDOM("<!doctype html><title>t</title><body><p id='p'>hi</p></body>").window.document;
const BUDGET = 20_000;
const ml = () => ({ getModel: async function () { return "m"; }, range: (n) => Array.from({ length: n }, (_, i) => i) });
/** Runs `js` in the page realm with a small budget, so a trip costs milliseconds. */
const run = (js, opts = {}, host = ml()) => evalReadonly(js, doc(), host, undefined, { stepBudget: BUDGET, ...opts });
const val = async (js) => (await run(js)).value;
const stepsTrip = (js) => assert.rejects(run(js), (e) => e instanceof ResourceStop && e.kind === "steps" && !(e instanceof NotInDialect) && !(e instanceof Denied) && readonlyRefused(e) === false, js);
const loopRefused = async (js) => {
    const host = ml();
    let ran = 0;
    host.getModel = async () => { ran++; return "m"; };
    await assert.rejects(run(`await ml.getModel(); ${js}`, {}, host), (e) => e instanceof ResourceStop && e.kind === "loop" && readonlyRefused(e) === false, js);
    assert.equal(ran, 0, `${js}: refused when parsed, before anything ran`);
};
const asks = (js) => assert.rejects(run(js), (e) => (e instanceof NotInDialect || e instanceof Denied) && readonlyRefused(e) === true, js);

// --- break and continue, in every loop the dialect has ---------------------------------------------------------------------

test("`break` leaves the innermost loop and `continue` starts its next turn, in while, do…while, for…of and for", async () => {
    assert.equal(await val("let i = 0; while (true) { i++; if (i >= 4) break } i"), 4);
    assert.equal(await val("let i = 0; do { i++; if (i >= 4) break } while (true); i"), 4);
    assert.equal(await val("let n = 0; for (const x of [1, 2, 3, 4]) { if (x === 3) break; n += x } n"), 3);
    assert.equal(await val("let n = 0; for (let i = 0; i < 10; i++) { if (i === 4) break; n += i } n"), 6);
    assert.equal(await val("let n = 0; let i = 0; while (i < 6) { i++; if (i % 2) continue; n += i } n"), 12);
    assert.equal(await val("let n = 0; for (const x of [1, 2, 3, 4]) { if (x % 2) continue; n += x } n"), 6);
    assert.equal(await val("let n = 0; for (let i = 0; i < 6; i++) { if (i % 2) continue; n += i } n"), 6, "continue in a for runs the update");
    assert.equal(await val("let i = 0; while (i < 3) { i++; break; i = 99 } i"), 1, "nothing after a break runs");
    assert.equal(await val("let i = 0\nwhile (i < 3) { i++\nbreak\n} i"), 1, "no semicolons");
});

test("in a `do…while`, `continue` goes to the test, not past it", async () => {
    assert.equal(await val("let i = 0; let n = 0; do { i++; if (i < 3) continue; n++ } while (i < 5); n"), 3);
    // A false test after `continue` ends the loop: the body is not re-entered.
    assert.equal(await val("let i = 0; do { i++; continue } while (i < 1); i"), 1);
    assert.equal(await val("let i = 0; do { i++; continue } while (false); i"), 1);
});

test("`break` and `continue` leave only their own loop: nested loops, and the outer one carries on", async () => {
    assert.equal(await val("let n = 0; for (const a of [1, 2, 3]) { for (const b of [1, 2, 3]) { if (b === 2) break; n++ } } n"), 3);
    assert.equal(await val("let n = 0; for (let i = 0; i < 3; i++) { let j = 0; while (true) { j++; if (j > 2) break; if (j === 1) continue; n++ } } n"), 3);
    assert.equal(await val("let n = 0; for (const a of [1, 2]) { for (const b of [1, 2, 3]) { if (b === 2) continue; n++ } } n"), 4);
    assert.equal(await val("let r = 0; for (let i = 0; i < 5; i++) { for (let j = 0; j < 5; j++) { if (j > i) break; r++ } } r"), 15);
});

test("a `break` or `continue` inside a block, an `if`/`else` and a `try` reaches its loop", async () => {
    assert.equal(await val("let n = 0; for (const x of [1, 2, 3]) { { if (x === 2) { break } } n++ } n"), 1);
    assert.equal(await val("let n = 0; for (const x of [1, 2, 3]) { if (x === 2) continue; else n++ } n"), 2);
    assert.equal(await val("let n = 0; for (const x of [1, 2, 3]) { try { if (x === 2) break; n++ } catch (e) { n += 100 } } n"), 1);
    assert.equal(await val("let n = 0; for (const x of [1, 2, 3]) { try { JSON.parse('{') } catch (e) { continue } n++ } n"), 0, "a continue in a catch handler");
});

test("`break` and `continue` through `try`/`finally` run the finally body, once, as JavaScript does", async () => {
    assert.equal(await val("let f = 0; for (const x of [1, 2, 3]) { try { if (x === 2) break } finally { f++ } } f"), 2, "finally ran for x=1 and for the breaking turn");
    assert.deepEqual([...await val("let f = 0; let n = 0; for (const x of [1, 2, 3]) { try { if (x === 2) continue; n++ } finally { f++ } } [f, n]")], [3, 2]);
    assert.equal(await val("let log = ''; let i = 0; while (true) { try { i++; if (i > 1) break; log += 'a' } finally { log += 'f' } } log"), "aff");
    assert.equal(await val("let f = 0; for (let i = 0; i < 3; i++) { try { try { break } finally { f++ } } finally { f += 10 } } f"), 11, "nested finally bodies, inner first");
    // A `return` in the finally body overrides a pending break, as in JS.
    assert.equal(await val("for (const x of [1]) { try { break } finally { return 7 } } 0"), 7);
    // A `break` in the finally body overrides a pending `return`.
    assert.equal(await val("const f = () => { for (const x of [1]) { try { return 1 } finally { break } } return 2 }; f()"), 2);
});

test("a ResourceStop inside a try still runs NO finally, even with a break around it", async () => {
    // The finally would set a flag the script could see; the stop discards the cell, so the error is all there is.
    const e = await run("let f = 0; while (true) { try { for (;;) { if (f < 0) break; f++ } } finally { f = -1; break } }").catch((x) => x);
    assert.ok(e instanceof ResourceStop && e.kind === "steps", e?.message);
});

test("`break`, `continue` and a classic `for` work inside a callback a host method runs, and inside a function the script defines", async () => {
    assert.deepEqual(await val("[3, 4].map((n) => { let s = 0; for (let i = 0; i < n; i++) { if (i === 2) break; s++ } return s })"), [2, 2]);
    assert.equal(await val("const f = (xs) => { let n = 0; for (const x of xs) { if (x < 0) continue; if (x > 5) break; n += x } return n }; f([1, -1, 2, 9, 3])"), 3);
    assert.equal(await val("let n = 0; for (let i = 0; i < 3; i++) { await ml.getModel(); n++ } n"), 3);
});

test("the position of a break or continue: outside a loop, or across a function boundary, is a parse refusal (JS's syntax error)", async () => {
    for (const js of [
        "break", "continue", "break;", "if (true) { break }", "{ continue }", "try { break } finally { }",
        "while (true) { const f = () => { break }; return 1 }", "while (true) { const f = () => { continue }; return 1 }",
        "for (const x of [1]) { [1].map((y) => { break }) }", "for (let i = 0; i < 2; i++) { const f = function () { continue } }",
        "while (true) { [1].forEach((x) => { if (x) break }); return 1 }",
        "const f = () => { break }; while (true) { f(); return 1 }",
        // An arrow's EXPRESSION body is no statement list, and a loop beside the function does not enclose it.
        "let i = 0; while (i < 1) { i++ } const g = () => { break }",
    ]) await assert.rejects(run(js), NotInDialect, js);
    // And after a function that holds its own loop, the outer loop still has its own.
    assert.equal(await val("let n = 0; for (const x of [1, 2, 3]) { const f = () => { for (const y of [1, 2]) { if (y === 2) break } }; f(); if (x === 2) break; n++ } n"), 1);
    assert.equal(await val("let n = 0; for (const x of [1, 2]) { [1].map((y) => y); if (x === 1) continue; n++ } n"), 1);
});

test("a label is refused as NotInDialect, on `break` and on `continue`", async () => {
    for (const js of ["outer: while (true) { break outer }", "while (true) { break outer }", "for (const x of [1]) { continue outer }", "while (true) { continue outer; }"])
        await assert.rejects(run(js), NotInDialect, js);
});

// --- the classic for -----------------------------------------------------------------------------------------------------

test("a classic `for` runs: a counter, an empty init, test and update, an expression init, and `var`", async () => {
    assert.equal(await val("let n = 0; for (let i = 0; i < 5; i++) n += i; n"), 10);
    assert.equal(await val("let n = 0; for (let i = 0; i < 5; i++) { n += i } n"), 10);
    assert.equal(await val("let n = 0; for (let i = 5; i > 0; i -= 2) n++; n"), 3);
    assert.equal(await val("let i = 0; for (; i < 3; i++) { } i"), 3, "empty init");
    assert.equal(await val("let i = 0; for (i = 2; i < 3; i++) { } i"), 3, "an expression init");
    assert.equal(await val("let i = 0; for (; ; i++) { if (i > 4) break } i"), 5, "an empty test is true");
    assert.equal(await val("let i = 0; for (; i < 3; ) { i++ } i"), 3, "an empty update");
    assert.deepEqual([...await val("let n = 0; for (var i = 0; i < 3; i++) n++; [n, i]")], [3, 3], "a var is visible after the loop, as in JS");
    assert.equal(await val("let n = 0; for (const i = 0; i < 1; ) { n++; if (n > 2) break } n"), 3, "a const that nothing updates");
    assert.equal(await val("let n = 0; for (let i = 0; false; i++) n++; n"), 0, "zero turns");
    assert.equal(await val("let s = ''; for (let i = 0; i < 1; i++) s += i; s"), "0");
    assert.equal(await val("let t = 0; for (let i = 0; i < 4; i++) { if (i === 1) { return i } t++ } t"), 1, "return from a for");
});

test("a `let` loop variable is a fresh binding every turn, as in JS: an arrow made in turn i sees i", async () => {
    assert.deepEqual(await val("const fs = []; for (let i = 0; i < 3; i++) { fs.push(() => i) } fs.map((f) => f())"), [0, 1, 2]);
    assert.deepEqual(await val("const fs = []; for (let i = 0; i < 3; i++) { fs.push(() => i); i++ } fs.map((f) => f())"), [1, 3], "a body's own write to i is seen by its closure, and carried to the next turn");
    assert.deepEqual(await val("const fs = []; for (const i = 0; fs.length < 2; ) { fs.push(() => i) } fs.map((f) => f())"), [0, 0]);
    assert.deepEqual(await val("const fs = []; for (var i = 0; i < 3; i++) { fs.push(() => i) } fs.map((f) => f())"), [3, 3, 3], "a var is ONE binding, as in JS");
    // The update runs on the NEW copy: a closure made in the body does not see the increment.
    assert.deepEqual(await val("const fs = []; for (let i = 0; i < 2; i++) { fs.push(() => i) } fs.map((f) => f())"), [0, 1]);
    // A closure made in the TEST or the update sees that turn's binding too, not the loop's first.
    assert.equal(await val("let g = 0; for (let i = 0; (g = () => i) && i < 2; i++) { } g()"), 2);
});

test("`const` as a classic for's variable: an update that assigns it fails as it does for any assignment to a const", async () => {
    // This dialect answers an assignment to a const with NotInDialect (a refusal that asks), not JS's TypeError: a loop
    // does not change that, and the text names the variable.
    await assert.rejects(run("for (const i = 0; i < 3; i++) { }"), (e) => e instanceof NotInDialect && /'i' was declared const/.test(e.message));
    await assert.rejects(run("let n = 0; for (const i = 0; i < 3; i += 1) n++"), (e) => e instanceof NotInDialect && /'i' was declared const/.test(e.message));
    assert.equal(await val("let n = 0; for (const i = 0; n < 3; n++) { }  n"), 3, "a const nothing assigns is fine");
    assert.equal(await val("let n = 0; for (const i = 5; n < 2; n++) { n += i - 5; n++ } n"), 2);
});

test("the init is ONE declarator or one expression, with no comma operator: anything else is a parse refusal", async () => {
    for (const js of [
        "for (let i = 0, j = 0; i < 1; i++) { }", "for (let i = 0; i < 1; i++, j++) { }", "for (i = 0, j = 0; i < 1; ) { }",
        "for (let i; i < 1; i++) { }", "for (let [a] = [1]; a < 2; a++) { }", "for (let i = 0; i < 1) { }", "for (let i = 0; i < 1; i++; i++) { }",
        "for (let i = 0 i < 1; i++) { }", "for (const k in {}) { }", "for (let i = 0; i < 2; i++", "for await (const x of []) { }",
        "for (x of [1]) { }",
    ]) await assert.rejects(run(js), NotInDialect, js);
});

test("a loop variable is scoped to its loop, `let` and `const`, and shadowing an outer name restores it", async () => {
    assert.equal(await val("let i = 100; for (let i = 0; i < 3; i++) { } i"), 100);
    await assert.rejects(run("for (let k = 0; k < 2; k++) { } k"), Denied, "k is not visible after the loop");
    assert.equal(await val("let t = 0; for (let i = 0; i < 2; i++) { for (let i = 10; i < 12; i++) t++ } t"), 4, "an inner loop's own i");
});

// --- every turn is charged -----------------------------------------------------------------------------------------------

test("every turn of a classic `for` spends steps, so a test the update never changes is stopped by the budget (an error, not a card)", async () => {
    await stepsTrip("for (let i = 0; i < 10; ) { }");
    await stepsTrip("let n = 0; for (let i = 0; i >= 0; n++) { }");
    await stepsTrip("for (let i = 0; i < 10; i = i) { }");
    await stepsTrip("for (let i = 0; i >= 0; i++) { }");
    await stepsTrip("for (let i = 0; i < 10; ) { continue }");
    await stepsTrip("let n = 0; for (; n >= 0; n++) { continue }");
    await stepsTrip("for (var i = 0; i < 10; ) { if (false) break }");
    await stepsTrip("let n = 0; while (n >= 0) { for (const x of [1]) { continue } n++ }");
    const e = await run("for (let i = 0; i < 10; ) { }").catch((x) => x);
    assert.equal(e.message, "Stopped: the script used its whole step budget (20,000 steps) and nothing it computed, printed or added was kept. Bound the loop or narrow the work.");
    // A loop that does end spends steps in proportion to its turns: the same loop with ten times the turns costs more.
    const spent = async (n) => (await run(`let s = 0; for (let i = 0; i < ${n}; i++) { s += i } s`, { stepBudget: 1_000_000 })).steps;
    if (typeof (await run("1")).steps === "number") assert.ok((await spent(100)) > (await spent(10)));
});

// --- the static refusal: what is an exit, what is not --------------------------------------------------------------------

test("`for (;;) {}` and `while (true) {}` are refused before running: an absent test is constant-true", async () => {
    for (const js of [
        "for (;;) { }", "for (;;) { continue }", "for (let i = 0; ; i++) { }", "for (let i = 0; ; ) { continue }", "for (var i = 0; true; i++) { }",
        "for (;;) 1", "for (; true; ) { }", "for (; 1; ) { continue; }", "for (;;) { if (true) continue }", "for (;;) { const f = () => { return 1 } }",
        "while (true) { continue }", "do { continue } while (true)", "while (1) { if (false) continue }",
    ]) await loopRefused(js);
});

test("a loop whose body can `break` is admitted: `break` joins `return` as an exit, `continue` does not", async () => {
    assert.equal(await val("let i = 0; for (;;) { i++; if (i > 3) break } i"), 4);
    assert.equal(await val("let i = 0; for (;;) { if (i++ > 3) return i }"), 5);
    assert.equal(await val("let i = 0; while (true) { if (i++ > 3) break } i"), 5);
    assert.equal(await val("let i = 0; do { if (i++ > 3) break } while (true); i"), 5);
    assert.equal(await val("let i = 0; for (let j = 0; ; j++) { if (j > 2) { i = j; break } } i"), 3);
    // A break that is never reached is bounded by the budget, like a return that is never reached.
    await stepsTrip("while (true) { if (false) break }");
    await stepsTrip("for (;;) { if (false) break }");
});

test("a `break` in a NESTED loop is no exit of the outer loop; a `return` there still is", async () => {
    for (const js of [
        "while (true) { for (const x of [1]) { break } }",
        "while (true) { for (const x of [1]) { if (x) break } }",
        "while (true) { for (let i = 0; i < 2; i++) { break } }",
        "while (true) { let i = 0; while (true) { i++; if (i > 2) break } }",
        "for (;;) { for (const x of [1]) { break } }",
        "for (;;) { do { break } while (true) }",
        "do { for (;;) { break } } while (true)",
        "while (true) { while (true) { for (;;) { break } break } continue }",
        // A break inside a function is no exit either (it is a parse refusal there, so use the callback's own loop).
        "while (true) { [1].map((x) => { for (const y of [1]) { break } return x }) }",
    ]) await loopRefused(js);
    // The inner `break` ends only the inner loop, and a `break` beside it ends the outer one.
    assert.equal(await val("let n = 0; while (true) { for (const x of [1, 2]) { n++; break } if (n > 2) break } n"), 3);
    assert.equal(await val("let n = 0; for (;;) { for (const x of [1, 2]) { if (x === 1) continue; break } n++; if (n > 1) break } n"), 2);
    assert.equal(await val("while (true) { for (const x of [1]) { break } return 5 }"), 5, "a return beside the nested loop is an exit");
    assert.equal(await val("while (true) { for (const x of [1]) { return 6 } }"), 6, "a return INSIDE the nested loop is an exit");
    assert.equal(await val("while (true) { for (const x of [1]) { break } if (true) break } 9"), 9, "the break after the nested loop counts");
    assert.equal(await val("let i = 0; while (true) { while (true) { break } i++; if (i > 1) break } i"), 2);
});

test("a break in a statement position that nests loops and an `if`: the exit is looked for in the right loop", async () => {
    // The break sits in the OUTER loop's body, after an inner loop that is a sibling, not an ancestor.
    assert.equal(await val("let n = 0; while (true) { for (const x of [1]) { n++ } if (n) break } n"), 1);
    assert.equal(await val("let n = 0; for (;;) { while (n < 2) n++; break } n"), 2);
    // A `try`/`catch`/`finally` around the break is no hindrance to its being seen.
    assert.equal(await val("let n = 0; while (true) { try { n++ } finally { if (n) break } } n"), 1);
});

// --- for…of keeps its hold, and every way out releases it ---------------------------------------------------------------

test("a `for…of` holds its iterable, and `break` releases the hold exactly as normal completion does", async () => {
    await assert.rejects(run("const a = [1, 2]; for (const x of a) { a.push(3) }"), Denied, "held while looping");
    await assert.rejects(run("const a = [1, 2]; for (const x of a) { if (x === 2) break; a.push(3) } "), Denied, "held on the turns before a break");
    assert.equal(await val("const a = [1, 2, 3]; for (const x of a) { if (x === 2) break } a.push(4); a.length"), 4, "released by break");
    assert.equal(await val("const a = [1, 2, 3]; for (const x of a) { continue } a.push(4); a.length"), 4, "released by completing after continues");
    assert.equal(await val("const a = [1, 2, 3]; for (const x of a) { } a.push(4); a.length"), 4, "released by normal completion");
    assert.equal(await val("const a = [1, 2, 3]; const f = () => { for (const x of a) { return x } }; f(); a.push(4); a.length"), 4, "released by return");
    assert.equal(await val("const a = [1, 2, 3]; try { for (const x of a) { JSON.parse('{') } } catch (e) { } a.push(4); a.length"), 4, "released by an error");
    assert.equal(await val("const a = [1, 2, 3]; for (const x of a) { try { break } finally { } } a.push(4); a.length"), 4, "released by a break through a finally");
    // Two holds: the break of the INNER loop releases only its own.
    await assert.rejects(run("const a = [1, 2]; for (const x of a) { for (const y of a) { break } a.push(3) }"), Denied, "the outer hold is still there");
    assert.equal(await val("const a = [1, 2]; for (const x of a) { for (const y of a) { break } } a.push(3); a.length"), 3);
    // The same collection held by a loop that breaks, then a second loop that breaks: the count returns to zero.
    assert.equal(await val("const a = [1, 2]; for (const x of a) { break } for (const x of a) { break } a.push(3); a.pop(); a.length"), 2);
    // A break inside a `while` inside a held loop does not release the outer hold either.
    await assert.rejects(run("const a = [1]; for (const x of a) { while (true) { break } a.push(2) }"), Denied);
});

test("a `for` (classic) holds nothing: its body may change what the test reads, and the budget bounds it", async () => {
    assert.equal(await val("const a = [1, 2, 3]; let n = 0; for (let i = 0; a.length > 0; i++) { a.pop(); n++ } n"), 3);
    await stepsTrip("const a = [1]; for (let i = 0; a.length > 0; i++) { a.push(1) }");
});

// --- adversarial: the new forms are no new way out of the dialect --------------------------------------------------------

test("ADVERSARIAL: the init, test and update expressions are mediated like any other; none reaches a realm, a constructor or a live method", async () => {
    for (const js of [
        "for (let i = [].constructor; ; ) { break }",
        "for (let i = 0; [].constructor; i++) { break }",
        "for (let i = 0; i < 2; [].constructor.constructor('return 1')()) { }",
        "for (let i = 0; i < 1; i++) { [].constructor; break }",
        "for (let f = (() => 1).constructor; ; ) { break }",
        "for (let w = window; ; ) { break }",
        "for (let w = globalThis; w; ) { break }",
        "for (let w = this; w; ) { break }",
        "for (let d = document.defaultView; d; ) { break }",
        "for (let f = Function; ; ) { break }",
        "for (let e = eval; ; ) { break }",
        "for (let p = Object.getPrototypeOf([]); ; ) { break }",
        "for (let i = 0; i < 1; i++) { const p = ({}).__proto__; break }",
        "for (let i = 0; document.body.remove(); i++) { break }",
        "for (; document.body.appendChild(document.createElement('p')); ) { break }",
        "for (let i = 0; i < 2; document.title = 'x') { continue }",
        "for (let i = 0; i < 2; location.href = 'x') { continue }",
        "for (let i = 0; i < 2; fetch('/x')) { continue }",
        "for (let i = 0; i < 2; i++) { fetch('/x'); break }",
        "for (let i = 0; i < 1; i++) { eval('1'); break }",
    ]) await assert.rejects(run(js), (e) => e instanceof NotInDialect || e instanceof Denied, js);
});

test("ADVERSARIAL: a live method bound in the init is the inert reference, and calling it through the loop refuses", async () => {
    for (const js of [
        "for (let push = [].push; ; ) { push(1); break }",
        "const a = [1]; for (let m = a.push; ; ) { m(2); break }",
        "for (let m = document.body.remove; ; ) { m(); break }",
        "for (let m = document.querySelector; ; ) { m('p'); break }",
        "const a = [1]; for (let m = a.push; m; ) { break } a.length",
        "for (let f = [].map.call; ; ) { f; break }",
        "for (let m = ml.fetch; ; m = m) { m('x'); break }",
        "for (let i = 0; i < 1; i++) { const g = document.getElementById; g('p'); break }",
    ]) {
        const out = await run(js).catch((e) => e);
        // Either refused outright, or the inert reference was read and its call refused: never a result from the live method.
        assert.ok(out instanceof NotInDialect || out instanceof Denied || (out && out.value === undefined) || (out && out.value === 1), `${js}: ${out?.message ?? JSON.stringify(out?.value)}`);
        assert.ok(!(out && typeof out.value === "object" && out.value?.nodeType), js);
    }
    await assert.rejects(run("const a = [1]; for (let m = a.push; ; ) { m(2); break }"), NotInDialect);
    await assert.rejects(run("for (let m = document.body.remove; ; ) { m(); break }"), (e) => e instanceof NotInDialect || e instanceof Denied);
    assert.equal(await val("const a = [1]; for (let m = a.push; m; ) { break } a.length"), 1, "reading the reference is harmless and pushes nothing");
});

test("ADVERSARIAL: a held collection cannot be changed by leaving a for…of with `break` and re-entering, nor by an update expression", async () => {
    // The hold is per loop, kept until THIS loop leaves: a mutation in a later turn, or from a nested classic for's update, is refused.
    await assert.rejects(run("const a = [1, 2, 3]; for (const x of a) { for (let i = 0; i < 2; a.push(9)) { continue } }"), Denied, "an update expression is not exempt");
    await assert.rejects(run("const a = [1, 2, 3]; for (const x of a) { for (let i = a.push(9); i < 0; ) { } }"), Denied, "nor is an init");
    await assert.rejects(run("const a = [1, 2, 3]; for (const x of a) { for (; a.pop(); ) { break } }"), Denied, "nor a test");
    await assert.rejects(run("const a = [1, 2, 3]; for (const x of a) { while (true) { a.push(1); break } }"), Denied);
    await assert.rejects(run("const a = [1, 2, 3]; let n = 0; for (const x of a) { if (n++ === 1) { a.push(1) } else continue }"), Denied, "a later turn");
    await assert.rejects(run("const a = [1, 2, 3]; for (const x of a) { try { break } finally { a.push(1) } }"), Denied, "a finally that a break passes through still runs held");
    await assert.rejects(run("const a = [1, 2, 3]; for (const x of a) { a.length = 0; break }"), Denied, "a length write");
    await assert.rejects(run("const a = [1, 2, 3]; for (const x of a) { a.sort(); break }"), Denied, "sort is a mutator");
    await assert.rejects(run("const a = [1, 2, 3]; for (const x of a) { a.splice(0, 1); continue }"), Denied);
    // Breaking out and re-entering over the same collection: each entry holds afresh, and a mutation in between is allowed only between loops.
    await assert.rejects(run("const a = [1, 2]; for (const x of a) { break } for (const x of a) { a.push(3); break }"), Denied);
    assert.equal(await val("const a = [1, 2]; for (const x of a) { break } a.push(3); for (const x of a) { break } a.push(4); a.length"), 4);
    // A for…of over a copy is free to change the original: the hold is on the iterable, not on its source.
    assert.equal(await val("const a = [1, 2]; for (const x of [...a]) { a.push(x); if (a.length > 3) break } a.length"), 4);
});

test("ADVERSARIAL: the new forms give no write to a name the script did not declare, nor to the environment", async () => {
    for (const js of [
        "for (undeclared = 0; undeclared < 1; undeclared++) { break }",
        "for (document = 0; ; ) { break }",
        "for (let i = 0; i < 2; ml = 0) { continue }",
        "for (let i = 0; i < 2; Math = 0) { continue }",
        "for (let i = 0; i < 2; console = 0) { continue }",
        "for (let i = 0; i < 1; i++) { window.x = 1; break }",
        "for (let i = 0; i < 1; i++) { document.body.innerHTML = 'x'; break }",
        "for (let i = 0; i < 2; document.body.innerHTML = 'x') { continue }",
    ]) await assert.rejects(run(js), (e) => e instanceof NotInDialect || e instanceof Denied, js);
});

test("ADVERSARIAL: `break`, `continue`, `for` are statements only: no use as a name, a property read, a call or an expression", async () => {
    for (const js of [
        "const x = break", "const x = continue", "(break)", "[1].map(break)",
        "x = for (;;) { }", "const x = for (let i = 0; i < 1; i++) { }", "f(for (;;) { break })", "() => for (;;) { break }",
        "for (const q of [1]) { const x = break }", "for (const q of [1]) { f(continue) }", "for (const q of [1]) { x ? break : 1 }", "for (const q of [1]) { if (1) (break) }",
    ]) await asks(js);
    // A property NAMED break/continue/for is just a name (as in JS) and reads through the same guard as any other member.
    assert.equal(await val("const o = { break: 1, continue: 2, for: 3 }; o.break + o.continue + o.for"), 6);
});

test("ADVERSARIAL: a break or continue cannot carry a value or a label out of the loop, and `switch`/`throw` stay out", async () => {
    for (const js of [
        "while (true) { break 1 }", "while (true) { break x; }", "for (const x of [1]) { continue 1 }", "while (true) { break outer }",
        "for (const x of [1]) { switch (x) { case 1: break } }", "for (const x of [1]) { throw 1 }", "while (true) { throw break }",
    ]) await assert.rejects(run(js), (e) => e instanceof NotInDialect || e instanceof Denied, js);
    // A `break` followed on the NEXT line by a name is a break (ASI), as in JS.
    assert.equal(await val("let n = 0; while (true) { n++\nbreak\n}\n n"), 1);
});

// --- halting ---------------------------------------------------------------------------------------------------------

test("HALTING: every loop that uses the new forms ends within the budget or is refused before it runs, wherever it sits", async () => {
    for (const js of [
        "for (let i = 0; i < 10; ) { }", "for (let i = 0; i >= 0; i++) { }", "for (let i = 0; i < 10; ) { continue }",
        "let a = [1]; for (let i = 0; i < 10; ) { a = [...a, a] }",
        "let f = (n) => { for (let i = 0; i >= 0; i++) { n++ } }; f(1)",
        "while (true) { for (const x of [1]) { break } if (false) break }",
        "let i = 0; while (i >= 0) { let j = 0; for (;;) { j++; if (j > 5) break } i++ }",
        "const g = (n) => n > 0 ? g(n - 1) : 0; for (let i = 0; i >= 0; i++) { g(100) }",
    ]) {
        const t0 = Date.now();
        await stepsTrip(js);
        assert.ok(Date.now() - t0 < 5_000, js);
    }
    // The refused ones never start: nothing they would do is done.
    for (const js of ["for (;;) { }", "for (;;) { continue }"]) await loopRefused(js);
});

test("HALTING: a for…of left by break while a nested while grows ANOTHER collection is stopped by the budget", async () => {
    // The while holds nothing, so it may grow `b`; the for…of's break does not end the while, the budget does.
    await stepsTrip("const a = [1, 2]; const b = [1]; for (const x of a) { while (b.length > 0) { b.push(1) } break }");
    await stepsTrip("const a = [1, 2]; const b = [1]; for (const x of a) { if (x === 1) break; } while (b.length) { b.push(1) }");
    // And the for…of's own collection stays held for the whole nested loop, whatever it does.
    await assert.rejects(run("const a = [1, 2]; for (const x of a) { while (a.length < 50) { a.push(1) } break }"), Denied);
    // A break leaves the for…of at once: the inner loop does not run for the turns that follow.
    assert.equal(await val("let n = 0; for (const x of ml.range(1000000)) { n++; break } n"), 1, "a break after one turn of a huge iterable");
});

test("HALTING: a script runs in the worker with the same bounds, and a trip is answered as an error, never asked", async () => {
    const out = await evalReadonlyInWorker({ js: "console.log('x'); for (let i = 0; i < 10; ) { }" }, { ml: ml() });
    assert.equal(out.kind, "answered");
    assert.match(out.result, /^Error: Stopped: the script used its whole step budget/);
    const refused = await evalReadonlyInWorker({ js: "for (;;) { continue }" }, { ml: ml() });
    assert.equal(refused.kind, "answered", "found when parsed: an error the model reads, not a card");
    assert.match(refused.result, /^Error: Not run: the loop has a test that is always true \(an empty `for` test is\) and no `return` or `break` in its body/);
    const ok = await evalReadonlyInWorker({ js: "let n = 0; for (let i = 0; ; i++) { if (i > 4) break; if (i % 2) continue; n++ } n" }, { ml: ml() });
    assert.equal(ok.kind, "answered");
    assert.match(ok.result, /3/);
    // A script that goes out of the dialect after using the new forms still asks.
    const asked = await evalReadonlyInWorker({ js: "for (let i = 0; i < 2; i++) { if (i) break } [].constructor" }, { ml: ml() });
    assert.equal(asked.kind, "refused");
});

// --- failure: a script that uses the new forms and then falls out of the dialect leaves nothing behind -----------------------

test("FAILURE: a script that loops with the new forms and then leaves the dialect keeps nothing: the answer set is restored", async () => {
    for (const tail of ["document.body.remove()", "[].constructor", "outer: while (true) { }", "throw 1"]) {
        const set = new AnswerSet();
        const facade = makeAnswerFacade(set);
        const lines = [];
        const e = await evalReadonly(`ml.answer.add("kept?"); console.log("printed"); for (let i = 0; i < 3; i++) { if (i === 1) continue; if (i === 2) break; ml.answer.add("in loop") } ${tail}`,
            doc(), { ...ml() }, facade, { stepBudget: BUDGET, checkpoint: () => set.checkpoint(), onLog: (l) => lines.push(l) }).catch((x) => x);
        assert.ok(e instanceof NotInDialect || e instanceof Denied, `${tail}: ${e?.message}`);
        assert.equal(set.dump().length, 0, `${tail}: the adds before the refusal were rolled back`);
        assert.equal(e.value, undefined, "no value comes with a refusal");
    }
});

test("FAILURE: a trip in a loop that used break/continue leaves nothing behind", async () => {
    const set = new AnswerSet();
    const facade = makeAnswerFacade(set);
    const e = await evalReadonly(`ml.answer.add("kept?"); for (const x of [1, 2]) { if (x === 1) continue; break } for (let i = 0; i < 9; ) { continue }`, doc(), { ...ml() }, facade,
        { stepBudget: BUDGET, checkpoint: () => set.checkpoint() }).catch((x) => x);
    assert.ok(e instanceof ResourceStop && e.kind === "steps");
    assert.equal(set.dump().length, 0);
    assert.equal(e.value, undefined);
});

test("FAILURE: a break through a finally that then throws a dialect refusal still escalates, and a catch cannot swallow it", async () => {
    await assert.rejects(run("for (const x of [1]) { try { break } finally { [].constructor } }"), (e) => e instanceof NotInDialect || e instanceof Denied);
    await assert.rejects(run("for (const x of [1]) { try { try { break } finally { document.body.remove() } } catch (e) { } }"), (e) => e instanceof NotInDialect || e instanceof Denied);
    await assert.rejects(run("for (let i = 0; i < 2; i++) { try { continue } finally { const a = [1]; a.constructor } }"), (e) => e instanceof NotInDialect || e instanceof Denied);
    // A catchable error in the update expression is caught by a try AROUND the loop, like any other.
    assert.equal(await val("let r = 'no'; try { for (let i = 0; i < 2; JSON.parse('{')) { } } catch (e) { r = 'caught' } r"), "caught");
});

// --- the policy realm ----------------------------------------------------------------------------------------------------

test("a policy containing `break` is broken when parsed", () => {
    const r = evalPolicy("(c) => { for (const x of [1]) { break } return true }", {}, "allow");
    assert.equal(r.decision, undefined);
    assert.match(r.broken, /^not allowed in a policy: `while`, `do…while`, the classic `for \(init; test; step\)`, `break` and `continue` are for scripts, not policies/);
});

test("a policy containing `continue` is broken when parsed", () => {
    const r = evalPolicy("(c) => { for (const x of [1]) { continue } return true }", {}, "allow");
    assert.equal(r.decision, undefined);
    assert.match(r.broken, /^not allowed in a policy: `while`, `do…while`, the classic `for \(init; test; step\)`, `break` and `continue` are for scripts, not policies/);
});

test("a policy containing a classic `for` is broken when parsed, even a bounded one, and a refused construct beside it is no way round", () => {
    for (const src of ["(c) => { for (let i = 0; i < 2; i++) { } return true }", "(c) => { for (;;) { } return true }", "(c) => { for (;;) { break } return true }",
        "(c) => { if (false) { for (let i = 0; i < 1; i++) { } } return true }", "(c) => { const f = () => { for (let i = 0; i < 1; i++) { } }; return true }"]) {
        const r = evalPolicy(src, {}, "allow");
        assert.equal(r.decision, undefined, src);
        assert.match(r.broken, /^not allowed in a policy: `while`, `do…while`, the classic `for \(init; test; step\)`, `break` and `continue` are for scripts, not policies/, src);
    }
    // for…of is still the policy's loop.
    assert.equal(evalPolicy("(c) => { for (const x of [1, 2]) { } return true }", {}, "allow").decision, "allow");
});
