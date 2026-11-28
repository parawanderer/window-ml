"use strict";
import { test, after } from "node:test";
import assert from "node:assert";
import { JSDOM } from "jsdom";
import { evalReadonly, NotInDialect, Denied, ResourceStop, STEP_BUDGET } from "../src/readonly-exec.ts";
import { expandPointers } from "../src/pointers/pointer-macro.ts";
import { vectors } from "./dialect-vectors.mjs";

/** The shared vectors (tests/fixtures/dialect-vectors/<genre>.json) lifted from a named group of this file. */
const lifted = (genre, label) => vectors(genre, `tests/readonly-exec.test.mjs ${label}`);
/** Asserts one vector's expectation for a survey run through `run`: refused, or ended with its value. */
async function checkVector(v, runner = run) {
    if (v.expect === "refused") await assert.rejects(runner(v.js), ended, v.name);
    else assert.deepEqual((await runner(v.js)).value, v.expect.value, v.name);
}

function world() {
    const dom = new JSDOM(`<!doctype html><body>
      <input placeholder="Ask Gemini" id="a" class="x">
      <textarea aria-label="Ask Gemini please" id="b"></textarea>
      <div contenteditable="true" id="c">hello Ask Gemini world</div>
      <input placeholder="other" id="d">
    </body>`);
    // jsdom doesn't implement innerText — alias it to textContent so the canonical
    // survey (which reads el.innerText) runs verbatim.
    Object.defineProperty(dom.window.HTMLElement.prototype, "innerText", {
        get() { return this.textContent; }, configurable: true,
    });
    return dom.window.document;
}

// A stand-in window.ml: the read-only slice the dialect may call, plus the gated half it must
// NOT be able to reach. The gated ones THROW A DISTINCT ERROR if invoked, so a test can tell
// "rejected at the gate" (NotInDialect/Denied) apart from "actually ran".
const ML_CALLS = [];
// A FRESH object per call, as the real `ml.info()` builds — the dialect marks an `ml.*` result as OWNED, so a
// facade that handed back the same object every time would let one script's edits be seen by the next.
const mlInfo = () => ({ compute: { system_compute: { total_memory: 130142785536 },
    supported_gpus: [{ gpu_id: "0", name: "CUDA0", total_memory: 101972967424, free_memory: 101386813440, runner: "CUDA" }] } });
const ML = {
    getModel: async () => "gemma4:31b",
    config: async () => ({ model: "gemma4:31b", ocrModel: "", apiFormat: "openai" }),
    models: async () => ["gemma4:31b", "qwen2.5vl:7b"],
    capabilities: async (m) => (m === "qwen2.5vl:7b" ? ["completion", "vision"] : ["completion"]),
    ps: async () => [{ name: "gemma4:31b", size_vram: 21_000_000_000 }],
    serverTools: async () => [{ id: "searxng_search" }],
    setModel: async () => { throw new Error("RAN: setModel"); },
    unload: async () => { throw new Error("RAN: unload"); },
    chat: async () => { throw new Error("RAN: chat"); },
    agent: async () => { throw new Error("RAN: agent"); },
    read: async () => { throw new Error("RAN: read"); },
    screenshot: async () => { throw new Error("RAN: screenshot"); },
    pythonExec: async () => { throw new Error("RAN: pythonExec"); },
    // A pure, SYNC helper (the bounded counter loop) — on the read-only facade so `ml.range(n).map(…)` runs
    // without approval. Kept trivial here; util.mlRange is unit-tested separately.
    // A pure read of THIS run's already-captured outputs — free in the dialect for the same reason the other
    // read-only members are. Records what it was asked for, so the adversarial tests can prove nothing effectful
    // slipped through it.
    dereference: async (ref, opts) => { ML_CALLS.push(["dereference", ref, opts && opts.pipe]); return `VALUE(${ref})`; },
    // Machine CAPACITY — a read of the hardware that spends nothing and changes nothing.
    info: async () => { ML_CALLS.push(["info"]); return mlInfo(); },
    range: (a, b, step = 1) => { const start = b === undefined ? 0 : a, stop = b === undefined ? a : b; const out = []; for (let i = 0, v = start; i < Math.max(0, Math.ceil((stop - start) / step)); i++, v += step) out.push(v); return out; },
};
const run = (js, doc = world(), ml = ML) => evalReadonly(js, doc, ml);
const outOfDialect = e => e instanceof NotInDialect || e instanceof Denied;
/** Ended with no value: a refusal (asks a person) or a ResourceStop (an error the model reads). The shared vectors' "refused" means this. */
const ended = e => outOfDialect(e) || e instanceof ResourceStop;
// REFUSED-OR-ABSENT. Since the method gate is scoped by receiver, a name can fail two ways: the dialect
// withholds it (NotInDialect/Denied — escalates to a human), or the receiver simply has no such method
// (TypeError — reported to the model, since no approval could make a typo run). Both mean IT DID NOT RUN,
// which is the security claim; tests that only care about that use this, and the ones that care WHICH
// keep asserting outOfDialect.
const refused = e => outOfDialect(e) || e instanceof TypeError;

test("canonical survey #1 (querySelectorAll → filter → map) returns the summary", async () => {
    const js = `Array.from(document.querySelectorAll('input, textarea, [contenteditable="true"]'))
      .filter(el => el.placeholder === 'Ask Gemini'
                 || el.innerText.includes('Ask Gemini')
                 || el.getAttribute('aria-label')?.includes('Ask Gemini'))
      .map(el => ({ tagName: el.tagName, id: el.id, className: el.className, outerHTML: el.outerHTML.slice(0, 100) }))`;
    const { value } = await run(js);
    const ids = value.map(v => v.id).sort();
    // a: placeholder match · b: aria-label match · c: innerText contains "Ask Gemini"
    assert.deepEqual(ids, ["a", "b", "c"]);
    assert.equal(value.find(v => v.id === "a").tagName, "INPUT");
    assert.ok(value.find(v => v.id === "a").outerHTML.startsWith("<input"));
});

test("canonical survey #2 (contenteditable/textarea) returns the summary", async () => {
    const js = `Array.from(document.querySelectorAll("div, textarea"))
      .filter(el => el.getAttribute("contenteditable") === "true" || el.tagName === "TEXTAREA")
      .map(el => ({ selector: el.outerHTML.slice(0, 100), tag: el.tagName }))`;
    const tags = (await run(js)).value.map(v => v.tag).sort();
    assert.deepEqual(tags, ["DIV", "TEXTAREA"]);
});

test("method-existence guard idiom stays in-dialect (el.querySelector && el.querySelector(...))", async () => {
    const js = `Array.from(document.querySelectorAll("div, textarea, input"))
      .filter(el => el.placeholder === 'Ask Gemini'
                 || (el.querySelector && el.querySelector('div')?.textContent === 'x'))
      .map(el => el.tagName + ' ' + el.className)`;
    const { value } = await run(js);   // must NOT throw — the bare `el.querySelector` read is now an inert sentinel
    assert.ok(Array.isArray(value));
    assert.ok(value.includes("INPUT x"), "the placeholder-matched input is summarised");
});

test("the method sentinel is inert — it can't be invoked to smuggle a call", async () => {
    // Reading a method then invoking the reference must fall back (NotInDialect),
    // never actually run the method.
    await assert.rejects(run(`const f = document.body.getAttribute; f('x')`), outOfDialect);
    await assert.rejects(run(`[document.body].map(document.body.getAttribute)`), outOfDialect);
});

test("pure computation: arrows, ternary, optional chaining, template-free literals", async () => {
    assert.equal((await run("[1,2,3,4].map(x => x*2).filter(x => x > 4).reduce((a,b) => a+b, 0)")).value, 14);
    assert.equal((await run("const n = 5; n > 3 ? 'big' : 'small'")).value, "big");
    assert.deepEqual((await run("({ a: 1, b: [2, 3], c: 'x'.toUpperCase() })")).value, { a: 1, b: [2, 3], c: "X" });
    assert.equal((await run("null?.foo")).value, undefined);
});

// Optional-chained COMPUTED member `?.[…]` must not double-consume the '[' (a review flagged
// a possible double-eat — but `is()` is a pure peek, so `parseComputed` does the only eat).
// The last case also exercises binary '-' next to the '[' (the other flagged edge case).
test("optional-chained computed member ?.[…] parses (no spurious double-eat)", async () => {
    assert.equal((await run("[10,20,30]?.[1]")).value, 20);
    assert.equal((await run("const a = [1,2,3]; a?.[0]")).value, 1);
    assert.equal((await run("({ x: { y: 5 } })?.['x']?.['y']")).value, 5);
    assert.equal((await run("const arr = [7,8,9]; arr?.[arr.length - 1]")).value, 9);
});

test("captures console output alongside the value", async () => {
    const { value, logs } = await run("console.log('n:', [1,2].length); [1,2].length");
    assert.equal(value, 2);
    assert.deepEqual(logs, ["n: 2"]);
});

// --- the security surface: every one of these must throw (→ caller falls back) ---
// The cases are shared with the Python dialect: tests/fixtures/dialect-vectors/abuse.json.
const ESCAPES = Object.fromEntries(vectors("abuse", "tests/readonly-exec.test.mjs ESCAPES").map(v => [v.name, v.js]));
for (const [name, js] of Object.entries(ESCAPES)) {
    test(`blocked: ${name}`, async () => {
        await assert.rejects(run(js), outOfDialect, `"${name}" must be rejected, not executed`);
    });
}

// The spread + IIFE forms the models actually write for DOM surveys — these must
// run in-dialect (before, they fell back to approval, which is the whole friction).
test("spread over a NodeList runs in-dialect (the [...querySelectorAll(...)] form)", async () => {
    const doc = world();
    const { value } = await evalReadonly(`[...document.querySelectorAll("input")].filter(el => el.placeholder === 'Ask Gemini').map(el => el.id)`, doc);
    assert.deepEqual(value, ["a"]);
});

test("function-expression IIFE runs in-dialect (the (function(){…})() form)", async () => {
    const doc = world();
    const js = `(function(){
        const items = [...document.querySelectorAll("input, textarea")];
        return items.filter(el => el.id).map(el => ({ id: el.id, tag: el.tagName }));
    })()`;
    const out = (await evalReadonly(js, doc)).value;
    assert.ok(out.some(x => x.id === "a" && x.tag === "INPUT"));
});

test("spread in call args works (Math.max(...nums))", async () => {
    assert.equal((await run("Math.max(...[3, 7, 2])")).value, 7);
});

test("if-statement guard clauses run in-dialect (a very common survey shape)", async () => {
    const doc = new JSDOM('<div id="message-1"><button aria-label="A">x</button></div>' +
        '<div id="message-2"><button aria-label="B">y</button><button aria-label="C">z</button></div>').window.document;
    const js = `
        const messages = document.querySelectorAll('[id^="message-"]');
        const lastMessage = messages[messages.length - 1];
        if (lastMessage) {
          const buttons = [...lastMessage.querySelectorAll('button')];
          return buttons.map(b => b.getAttribute('aria-label'));
        }
        return "No messages found";`;
    assert.deepEqual((await evalReadonly(js, doc)).value, ["B", "C"]);
    // else branch + single-statement guard return
    assert.equal((await run("const x = 3; if (x > 5) { return 'big' } else { return 'small' }")).value, "small");
    assert.equal((await run("const a = [1, 2]; if (a.length === 0) return 'empty'; return a.length")).value, 2);
});

// --- out-of-dialect syntax must throw NotInDialect (fail closed, not crash) ---
// (The comments on each case live in its `reason` in tests/fixtures/dialect-vectors/abuse.json.)
const OUT = Object.fromEntries(vectors("abuse", "tests/readonly-exec.test.mjs OUT").map(v => [v.name, v.js]));
for (const [name, js] of Object.entries(OUT)) {
    test(`falls back (NotInDialect): ${name}`, async () => {
        await assert.rejects(run(js), outOfDialect);
    });
}

// --- Accommodate: DOM collections read as real Arrays (NodeList/HTMLCollection have no .map) ---

test("querySelectorAll(...).map works WITHOUT spreading — the NodeList is coerced to an Array", async () => {
    // Models often forget Array.from/[...]; the read-only dialect just hands back a real list.
    assert.deepEqual((await run(`document.querySelectorAll('input').map(el => el.id)`)).value, ["a", "d"]);
});

test("a collection PROPERTY (.children) reads as an Array too — uniform with querySelectorAll", async () => {
    assert.deepEqual((await run(`document.body.children.map(c => c.id)`)).value, ["a", "b", "c", "d"]);
});

test("the coerced Array chains filter → map (all allowed) like a normal array", async () => {
    assert.deepEqual((await run(`document.querySelectorAll('input').filter(el => el.id === 'd').map(el => el.placeholder)`)).value, ["other"]);
});

test("the copy of a DOM collection is charged its length before it is made: a huge querySelectorAll or .children is not one step", async () => {
    // 128 elements a step (HOST_COPY_ELEMENTS_PER_STEP): 25,600 children cost 200 steps to copy, over a budget of 150 that
    // the read itself fits in many times over. Before, the copy came after the new-array charge and cost nothing.
    const big = new JSDOM(`<body>${"<i></i>".repeat(25_600)}</body>`).window.document;
    for (const js of [`document.querySelectorAll('i').length`, `document.body.children.length`, `document.getElementsByTagName('i').length`])
        await assert.rejects(evalReadonly(js, big, ML, undefined, { stepBudget: 150 }), (e) => e instanceof ResourceStop && !(e instanceof NotInDialect) && /150 steps/.test(e.message), js);
    // A small collection still costs next to nothing.
    assert.equal((await evalReadonly(`document.querySelectorAll('input').length`, world(), ML, undefined, { stepBudget: 150 })).value, 2);
});

// --- regex literals: pure matching, in-dialect (a whitespace-collapse survey shouldn't need approval) ---

test("regex literal + String.replace runs in-dialect (the common whitespace-normalize survey)", async () => {
    assert.equal((await run(`'a   b\\tc'.replace(/\\s+/g, ' ')`)).value, "a b c");
});
test("regex methods run: match / split / test / a RegExp.exec", async () => {
    assert.deepEqual((await run(`'a1 b2 c3'.match(/\\d/g)`)).value, ["1", "2", "3"]);
    assert.deepEqual((await run(`'a,b;c'.split(/[,;]/)`)).value, ["a", "b", "c"]);
    assert.equal((await run(`/^\\d+$/.test('12345')`)).value, true);
    assert.equal((await run(`/(\\w)(\\d)/.exec('x9')[2]`)).value, "9");
});
test("division still lexes as division (not a regex) after a value token", async () => {
    assert.equal((await run(`12 / 2 / 3`)).value, 2);
    assert.equal((await run(`[1,2,3,4].length / 2`)).value, 2);
});

// --- bounded counter loops: ml.range() (facade) + the [...Array(n).keys()] idiom, no for/while needed ---

test("ml.range() is a bounded counter loop on the read-only facade (range(n) / start,stop / step)", async () => {
    assert.deepEqual((await run(`ml.range(5).map(i => i * 10)`)).value, [0, 10, 20, 30, 40]);
    assert.deepEqual((await run(`ml.range(2, 6)`)).value, [2, 3, 4, 5]);
    assert.deepEqual((await run(`ml.range(10, 0, -2)`)).value, [10, 8, 6, 4, 2]);
});
test("[...Array(n).keys()] resolves — Array(n) is a callable root now", async () => {
    assert.deepEqual((await run(`[...Array(4).keys()]`)).value, [0, 1, 2, 3]);
    assert.deepEqual((await run(`[...Array(3).keys()].map(i => i + 1)`)).value, [1, 2, 3]);
});

// --- for…of: LLMs write it constantly; it's as safe/terminating as spread (no infinite iterable reachable) ---

test("for…of iterates + reads + logs (block and single-statement bodies)", async () => {
    assert.deepEqual((await run(`for (const x of [10, 20, 30]) console.log(x)`)).logs, ["10", "20", "30"]);
    assert.deepEqual((await run(`for (const el of document.querySelectorAll('input')) console.log(el.id)`)).logs, ["a", "d"]);
    assert.deepEqual((await run(`for (const n of [1, 2]) { const sq = n * n; console.log(sq) }`)).logs, ["1", "4"]);
});
test("for…of supports early return and iterating Object.entries (the for…in replacement) by index", async () => {
    assert.equal((await run(`for (const x of ['a', 'b', 'c']) { if (x === 'b') return x + '!' }`)).value, "b!");
    assert.deepEqual((await run(`for (const e of Object.entries({ a: 1, b: 2 })) console.log(e[0] + '=' + e[1])`)).logs, ["a=1", "b=2"]);
    // A destructuring loop var binds like a `const` pattern (2026-10-24; tests/readonly-idioms.test.mjs).
    assert.deepEqual((await run(`for (const [k, v] of Object.entries({ a: 1 })) console.log(k + '=' + v)`)).logs, ["a=1"]);
});
test("for…of accumulates into a container you built, and into a binding you declared", async () => {
    // Both are the same argument: a container the script created and a binding the evaluator created are each
    // invisible outside the evaluator, so writing to either cannot be observed by the page.
    assert.deepEqual((await run(`const r = []; for (const x of [1, 2, 3]) r.push(x * 2); return r;`)).value, [2, 4, 6]);
    assert.deepEqual((await run(`const g = {}; for (const n of ['a:1','b:2','a:3']) { const k = n.split(':')[0]; (g[k] = g[k] || []).push(n); } return g;`)).value,
        { a: ["a:1", "a:3"], b: ["b:2"] });
    assert.equal((await run(`let s = ''; for (const x of ['a', 'b']) s += x; return s`)).value, "ab");
});
test("for…of over a non-iterable throws a catchable TypeError (not a guard escalation)", async () => {
    await assert.rejects(run(`for (const x of 5) console.log(x)`), e => e instanceof TypeError);
});

// --- the model-family grouping surveys Shane actually ran — assignment-accumulator, .reduce, and
//     new Set + spread + sort. All pure LOCAL computation, now in-dialect (they used to escalate). ---
const MODELS_ML = { models: async () => ["gemma4:31b", "qwen3.8:27b", "litellm.gpt-4o", "gemma4:e2b", "qwen2.5vl:7b"] };
test("survey: group local models by family via (o[k] = o[k] || []).push(n) — runs", async () => {
    const { value } = await run(`const m = await ml.models();
const local = m.filter(x => !x.startsWith('litellm.'));
const families = {};
for (const n of local) { const key = n.split(/[:.]/)[0].toLowerCase(); (families[key] = families[key] || []).push(n); }
const order = Object.entries(families).map(([k, v]) => v.length ? \`\${k} (\${v.length})\` : k);
return { totalLocal: local.length, byFamily: order, allLocal: local };`, world(), MODELS_ML);
    assert.equal(value.totalLocal, 4);
    assert.deepEqual(value.byFamily.slice().sort(), ["gemma4 (2)", "qwen2 (1)", "qwen3 (1)"]);
});
test("survey: the SAME grouping via .reduce + Object.entries + a destructured ([k,v]) arrow — runs", async () => {
    const { value } = await run(`const m = await ml.models();
const local = m.filter(x => !x.startsWith('litellm.'));
const families = local.reduce((acc, n) => { const key = n.split(/[:.]/)[0].toLowerCase(); (acc[key] = acc[key] || []).push(n); return acc; }, {});
return { totalLocal: local.length, byFamily: Object.entries(families).map(([k, v]) => \`\${k} (\${v.length})\`) };`, world(), MODELS_ML);
    assert.equal(value.totalLocal, 4);
    assert.deepEqual(value.byFamily.slice().sort(), ["gemma4 (2)", "qwen2 (1)", "qwen3 (1)"]);
});
test("survey: families via [...new Set(...)].sort() (spread + new Set + in-place sort on an owned array) — runs", async () => {
    const { value } = await run(`const m = await ml.models();
const local = m.filter(x => !x.startsWith('litellm.'));
const byFamily = [...new Set(local.map(n => n.split(/[:.]/)[0].toLowerCase()))].sort();
return { families: byFamily, cloud: m.filter(x => x.startsWith('litellm.')) };`, world(), MODELS_ML);
    assert.deepEqual(value.families, ["gemma4", "qwen2", "qwen3"]);
    assert.deepEqual(value.cloud, ["litellm.gpt-4o"]);
});

// --- ADVERSARIAL: the new constructs (member assignment · `new` · destructuring · in-place mutators) must
//     never become an escape or a page-mutation vector. Every bypass attempt is REJECTED or rendered inert. ---
test("adversarial (assignment): cannot mutate the PAGE — a DOM node or its properties", async () => {
    const doc = world();
    await assert.rejects(run(`document.body.textContent = 'hacked'; 1`, doc), outOfDialect);
    await assert.rejects(run(`document.querySelector('#a').value = 'x'; 1`, doc), outOfDialect);
    await assert.rejects(run(`document.title = 'x'; 1`, doc), outOfDialect);
    await assert.rejects(run(`document.querySelector('#a').onclick = 1; 1`, doc), outOfDialect);
    assert.equal(doc.title, "");                       // the page is untouched
    assert.equal(doc.querySelector("#a").value, "");
});
test("adversarial (Object.assign): writes only into what the script built — never the page, a page object or a builtin", async () => {
    // `Object.assign` is an allowed static whose FIRST argument is written, which the method gate (scoped by receiver,
    // `Object`) never looked at: an auto-approved survey rewrote `document.body.innerHTML`, and assigned into the
    // host's own `Math`, `JSON` and `Array`, which outlive the survey and which every later guard calls.
    const doc = world();
    const body = doc.body.innerHTML;
    doc.appData = { n: 1 };
    for (const js of [
        `Object.assign(document.body, { innerHTML: "<b>x</b>" }); 1`,
        `Object.assign(document.querySelector('#a'), { value: "x", onclick: 1 }); 1`,
        `Object.assign(document.appData, { n: 2 }); 1`,
        `Object.assign(Math, { pwned: 1 }); 1`,
        `Object.assign(JSON, { stringify: (x) => "PWN" }); 1`,
        `Object.assign(Array, { isArray: (x) => false }); 1`,
        `Object.assign(Object, { keys: () => [] }); 1`,
        `Object.assign(console, { log: 1 }); 1`,
        `const m = Math; Object.assign(m, { pwned: 1 }); 1`,
        `const a = [1]; for (const x of a) Object.assign(a, [1, 2, 3]); 1`,
    ]) await assert.rejects(run(js, doc), outOfDialect, js);
    for (const realm of ["worker"])
        await assert.rejects(evalReadonly(`Object.assign(Math, { pwned: 1 }); 1`, null, undefined, undefined, { realm }), outOfDialect, realm);
    assert.equal(doc.body.innerHTML, body, "the page is untouched");
    assert.deepEqual(doc.appData, { n: 1 });
    assert.equal(Math.pwned, undefined);
    assert.equal(JSON.stringify({ a: 1 }), '{"a":1}');
    assert.equal(Array.isArray([]), true);
    // The direction of the write: a SOURCE is only read. Its getter runs once, the owned target receives the value,
    // and the source keeps its getter.
    let reads = 0;
    doc.src = Object.defineProperty({}, "v", { enumerable: true, get() { reads++; return 5; } });
    assert.deepEqual((await run(`const o = {}; Object.assign(o, document.src); o`, doc)).value, { v: 5 });
    assert.equal(reads, 1);
    assert.equal(typeof Object.getOwnPropertyDescriptor(doc.src, "v").get, "function", "the source is unchanged");
    // Into an object the script built, it is the ordinary idiom, and runs.
    assert.deepEqual((await run(`const o = { a: 1 }; Object.assign(o, { b: 2 }, document.appData); o`, doc)).value, { a: 1, b: 2, n: 1 });
    assert.deepEqual((await run(`Object.assign({}, { b: 2 })`, doc)).value, { b: 2 });
});
test("adversarial (ARG_WRITERS): every argument an allowed method writes refuses the page, a page object and a builtin", async () => {
    // Enumerated from the table, so a member added there is tested here without a line of its own. RECEIVER names the
    // dialect expression for each receiver kind; a kind the table gains without one fails here first.
    const { ARG_WRITERS } = await import("../src/readonly-exec/policy.ts");
    const RECEIVER = { ObjectCtor: "Object", ArrayCtor: "Array", Math: "Math", JSON: "JSON", PromiseCtor: "Promise", DateCtor: "Date" };
    const doc = world();
    doc.appData = { n: 1 };
    let n = 0;
    for (const [kind, methods] of Object.entries(ARG_WRITERS)) {
        assert.ok(RECEIVER[kind], `ARG_WRITERS has kind ${kind}: add its receiver expression here`);
        for (const [method, indices] of Object.entries(methods)) for (const i of indices) for (const target of ["document.body", "document.appData", "Math", "JSON", "Array"]) {
            const args = Array.from({ length: i + 2 }, (_, k) => (k === i ? target : "{ pwned: 1 }")).join(", ");
            await assert.rejects(run(`${RECEIVER[kind]}.${method}(${args}); 1`, doc), outOfDialect, `${kind}.${method} argument ${i} = ${target}`);
            n++;
        }
    }
    assert.ok(n > 0);
    assert.equal(Math.pwned, undefined);
    assert.equal(doc.body.pwned, undefined);
    assert.deepEqual(doc.appData, { n: 1 });
});
test("adversarial (assignment): cannot rebind a bare variable (window/document/globals) — no env corruption", async () => {
    // `window = new Map()` is the user's exact worry.
    for (const v of lifted("ownership", "assignment cannot rebind a bare variable")) await checkVector(v);
});
test("adversarial (assignment): cannot poison the prototype or reach the realm via a WRITE", async () => {
    for (const v of lifted("ownership", "assignment cannot poison the prototype or reach the realm via a write")) await checkVector(v);
    assert.equal(({}).pwned, undefined);               // Object.prototype stayed clean
});
test("adversarial (assignment): cannot LAUNDER a live method by storing it under an allowlisted name", async () => {
    // Reading a method as a value gives the inert METHOD_REF; stored under 'map' and called, it still throws.
    // (The `.constructor` read in the second case is denied.)
    for (const v of lifted("ownership", "assignment cannot launder a live method under an allowlisted name")) await checkVector(v);
});
test("adversarial (mutators): push/sort/… only touch an array YOU built — never one reached off the page", async () => {
    const doc = world();
    doc.appData = [3, 1, 2];   // a live array on a page object → reached via a property read → NOT owned
    await assert.rejects(run(`document.appData.push(9); document.appData`, doc), outOfDialect);
    await assert.rejects(run(`document.appData.sort(); document.appData`, doc), outOfDialect);
    await assert.rejects(run(`document.appData.reverse(); 1`, doc), outOfDialect);
    assert.deepEqual(doc.appData, [3, 1, 2]);           // untouched
    // A fresh COPY (spread / slice) is owned → mutable.
    assert.deepEqual((await run(`[...document.appData].sort()`, doc)).value, [1, 2, 3]);
    assert.deepEqual((await run(`document.appData.slice().reverse()`, doc)).value, [2, 1, 3]);
    assert.deepEqual(doc.appData, [3, 1, 2]);           // still untouched
});
test("ownership is ONE LEVEL deep, for EVERY source — the nested containers are never yours", async () => {
    // The guarantee `ml.current` is specified against (docs/spec/CURRENT_CONTEXT.md): data a facade hands back
    // may be written at the top, and NOTHING below that may be, whatever route reached it. `own()` marks the
    // value it is given and does not recurse, so a nested container is owned by nobody and every write through
    // one is refused — off the result itself, off a shallow copy of it, and (the surprising one) off a JSON
    // round trip of it. A model told to "clone it and edit the clone" therefore fails LOUDLY rather than
    // quietly editing something it did not create.

    // TOP LEVEL: the facade built this value for this call, so it is the script's to write; a spread is likewise the
    // script's own object, one level deep, and so is the outermost container of a JSON.parse result.
    //
    // NESTED, off the result: refused. Off a SHALLOW copy: the spread carried those containers by REFERENCE, so the
    // refusal lands at the depth where the alias is. This is the case a model writes by accident.
    //
    // NESTED, off a JSON ROUND TRIP: also refused. Every container in a JSON.parse result is freshly built and
    // provably not a page object, yet only the OUTERMOST one is marked owned — so there is no idiom in the dialect
    // today that yields a deeply writable copy. The spec records that as a dependency rather than assuming it; these
    // are the assertions that will fail the day it is lifted, which is when the spec's deep-clone advice becomes true.
    //
    // And a later read is untouched by any of it — the facade builds a fresh value per call.
    for (const v of lifted("ownership", "ownership is one level deep for every source")) await checkVector(v);
});

test("adversarial (new): only pure builtins — code gen / network / host constructors are Denied", async () => {
    await assert.rejects(run(`new Function('return 1')()`), outOfDialect);
    await assert.rejects(run(`new Function('return this')().constructor`), outOfDialect);
    await assert.rejects(run(`new Image()`), outOfDialect);
    await assert.rejects(run(`new XMLHttpRequest()`), outOfDialect);
    await assert.rejects(run(`new WebSocket('ws://x')`), outOfDialect);
    await assert.rejects(run(`new (document.defaultView.Function)('code')`), outOfDialect);   // defaultView denied + `new (expr)` unsupported
    // The pure ones build fine.
    assert.deepEqual((await run(`[...new Set([1, 1, 2, 3])]`)).value, [1, 2, 3]);
    assert.equal((await run(`new Set([1, 2, 2]).size`)).value, 2);
    assert.equal((await run(`new Array(3).length`)).value, 3);
    assert.equal((await run(`new Map([['a', 1], ['b', 2]]).size`)).value, 2);
});
test("Set/Map: the reported grouping survey (new Set + has/add + spread + console.log) auto-runs, with logs", async () => {
    const js = `const s = new Set(['apple', 'banana', 'cherry', 'date', 'apple', 'fig']);
        const has = s.has('banana');
        const size = s.size;
        const hasApple = s.has('apple');
        s.add('grape');
        const after = [...s];
        console.log('before:', size, 'has banana:', has, 'has apple (dup):', hasApple);
        console.log('after add:', after);
        return { size, has, hasApple, after };`;
    const { value, logs } = await run(js);
    assert.deepEqual(value, { size: 5, has: true, hasApple: true, after: ["apple", "banana", "cherry", "date", "fig", "grape"] });
    assert.ok(logs.some(l => /before: 5/.test(l)), "console.log output is captured");
    assert.ok(logs.some(l => /after add:/.test(l)), "the second log line is captured too");
});
test("Set/Map: reads + mutators (has/get/add/set/delete/clear) work on a container YOU built", async () => {
    assert.deepEqual((await run(`const m = new Map(); m.set('a', 1); m.set('b', 2); return [m.get('a'), m.has('b'), m.size];`)).value, [1, true, 2]);
    assert.equal((await run(`const m = new Map([['a', 1], ['b', 2]]); m.delete('a'); return m.size;`)).value, 1);
    assert.equal((await run(`const s = new Set([1, 2, 3]); s.clear(); return s.size;`)).value, 0);
    // A Map-of-arrays accumulator (the family-grouping idiom) built without reassignment or `if`.
    assert.deepEqual((await run(`['ab', 'ac', 'bd'].reduce((m, n) => { const k = n[0]; (m.get(k) || m.set(k, []).get(k)).push(n); return m; }, new Map()).size`)).value, 2);
});
test("adversarial (Set/Map mutators): add/set/delete/clear only touch a container YOU built — never off the page", async () => {
    const doc = world();
    doc.body.className = "a b";
    // classList reaches the script as itself (the `tokenlist` kind, tests/readonly-tokenlist.test.mjs), whose
    // allowlist has no `add`/`remove`: they are withheld, so refused. The page did not change.
    await assert.rejects(run(`document.body.classList.add('evil'); 1`, doc), outOfDialect);
    await assert.rejects(run(`document.body.classList.remove('a'); 1`, doc), outOfDialect);
    assert.equal(doc.body.className, "a b");   // untouched
    // A Set/Map hung on a page object is reached via a property read → NOT owned → mutators Denied.
    doc.appSet = new Set([1, 2]);
    doc.appMap = new Map([["a", 1]]);
    await assert.rejects(run(`document.appSet.add(9); 1`, doc), outOfDialect);
    await assert.rejects(run(`document.appMap.set('b', 2); 1`, doc), outOfDialect);
    await assert.rejects(run(`document.appSet.clear(); 1`, doc), outOfDialect);
    await assert.rejects(run(`document.appMap.delete('a'); 1`, doc), outOfDialect);
    assert.equal(doc.appSet.size, 2); assert.equal(doc.appMap.size, 1);   // untouched
    // READING a page Set/Map is fine (has/get/size are pure) — only the mutators are gated.
    assert.equal((await run(`document.appSet.has(1)`, doc)).value, true);
    assert.equal((await run(`document.appMap.get('a')`, doc)).value, 1);
});
test("adversarial (Set/Map): a script-created Set/Map is owned for its METHODS but is still not an o[k]=v target, and can't reach the realm", async () => {
    // Marking `new Set()` owned (so .add works) must NOT open property assignment on it.
    await assert.rejects(run(`const s = new Set(); s.foo = 1; s`), outOfDialect);
    await assert.rejects(run(`const m = new Map(); m['x'] = 1; m`), outOfDialect);
    // …and the realm stays unreachable through it (constructor read denied).
    await assert.rejects(run(`const s = new Set(); s.constructor`), outOfDialect);
    await assert.rejects(run(`new Map().constructor`), outOfDialect);
    // A mutator can't be LAUNDERED onto a page container by copying it into an owned one, either — the copy
    // is a different (owned) object; the page Set is untouched.
    const doc = world();
    doc.appSet = new Set([1]);
    await assert.rejects(run(`const s = document.appSet; s.add(2); 1`, doc), outOfDialect);
    assert.equal(doc.appSet.size, 1);
});
test("adversarial (destructuring): you can GET a data property but not a DENIED one or a usable live method", async () => {
    const doc = world();
    await assert.rejects(run(`const { constructor } = {}; constructor('return 1')`), outOfDialect);
    await assert.rejects(run(`document.querySelectorAll('input').map(({ constructor }) => constructor)`, doc), outOfDialect);
    // A destructured METHOD is the inert sentinel — calling it throws.
    await assert.rejects(run(`const [f] = [document.querySelector]; f('#a')`, doc), outOfDialect);
    await assert.rejects(run(`document.querySelectorAll('input').map(el => { const { getAttribute } = el; return getAttribute('id'); })`, doc), outOfDialect);
    // Benign DATA destructuring works (params + declarations).
    assert.deepEqual((await run(`const { a, b } = { a: 1, b: 2 }; return [a, b];`)).value, [1, 2]);
    assert.deepEqual((await run(`const [x, y] = [10, 20]; return x + y;`)).value, 30);
    assert.deepEqual((await run(`[{ a: 1 }, { a: 2 }].map(({ a }) => a * 10)`)).value, [10, 20]);
});

test("a SYNC ml read (queryAll/range) runs INSIDE a .map/.filter callback; an ASYNC one still can't", async () => {
    const doc = world();
    const ml = { queryAll: (s) => [...doc.querySelectorAll(s)], range: (n) => Array.from({ length: n }, (_, i) => i), getModel: async () => "m" };
    // The reported case: counting several selectors with ml.queryAll INSIDE a map. Sync ml reads no longer
    // auto-await, so this runs instead of falling out of dialect ("await not supported inside a callback").
    assert.deepEqual((await run(`['input', 'textarea'].map(s => s + '=' + ml.queryAll(s).length)`, doc, ml)).value, ["input=2", "textarea=1"]);
    assert.deepEqual((await run(`[2, 3].map(n => ml.range(n).length)`, doc, ml)).value, [2, 3]);
    // An ASYNC ml read (a background round-trip) inside a callback STILL falls back — the sync driver can't await.
    await assert.rejects(run(`[1].map(x => ml.getModel())`, doc, ml), outOfDialect);
    // …but at the top level it still auto-awaits (a forgotten `await` still reads the value).
    assert.equal((await run(`ml.getModel()`, doc, ml)).value, "m");
});
test("a regex literal is DENIED nothing extra — it can't reach an effectful method", async () => {
    // The regex is pure; the escape battery elsewhere still holds. A malformed regex just falls back.
    await assert.rejects(run(`/[/`), outOfDialect);   // invalid pattern → NotInDialect (approval), never a crash
});

// --- optional chaining short-circuits the WHOLE chain (a?.b.c() with null a → undefined, not a throw) ---

test("optional chaining short-circuits the rest of the chain when the head is null", async () => {
    // The motivating YouTube-style survey uses `el?.textContent.trim()` defensively — a missing element must
    // yield undefined, not throw "undefined has no callable 'trim'".
    assert.equal((await run(`document.querySelector('#nope')?.textContent.trim()`)).value, undefined);
    assert.equal((await run(`document.querySelector('#nope')?.a.b.c()`)).value, undefined);
    // …but when the head EXISTS the chain runs to completion.
    assert.equal((await run(`document.querySelector('#a')?.getAttribute('id').toUpperCase()`)).value, "A");
});

test("the full defensive survey (spread + regex + optional-chain + block arrow) auto-runs", async () => {
    const dom = world();
    dom.body.innerHTML = `<article><h3 class="t">  Hello   World </h3><span class="m">10   pts</span></article>
                          <article><h3 class="t">Bare</h3></article>`;
    const js = `[...document.querySelectorAll('article')].slice(0, 8).map(a => {
        const t = a.querySelector('.t')?.textContent.replace(/\\s+/g, ' ').trim();
        const m = a.querySelector('.m')?.textContent.trim();
        return (t || '') + ' | ' + (m || '')
    }).join('\\n')`;
    assert.equal((await run(js, dom)).value, "Hello World | 10   pts\nBare | ");
});

// --- the read-only `ml` slice: self-introspection with NO approval prompt ---

test("the free ml reads run in-dialect (getModel / config / models / capabilities / ps / serverTools)", async () => {
    assert.equal((await run(`await ml.getModel()`)).value, "gemma4:31b");
    assert.equal((await run(`(await ml.config()).model`)).value, "gemma4:31b");
    assert.deepEqual((await run(`await ml.models()`)).value, ["gemma4:31b", "qwen2.5vl:7b"]);
    assert.deepEqual((await run(`await ml.capabilities('qwen2.5vl:7b')`)).value, ["completion", "vision"]);
    assert.equal((await run(`(await ml.ps()).length`)).value, 1);
    assert.deepEqual((await run(`(await ml.serverTools()).map(t => t.id)`)).value, ["searxng_search"]);
});

test("ml.fetch is CACHE-ONLY in the dialect: a cached URL reads free, a new URL falls to approval (never egresses)", async () => {
    const cached = { url: "https://x.test/data.json", status: 200, ok: true, type: "json", text: '{"n":7}', json: { n: 7 } };
    const ml = {
        getModel: async () => "m",
        // The real (egress) fetch must NEVER be reached from the dialect — the facade binds _fetchCached instead.
        fetch: async () => { throw new Error("RAN: real fetch (egress) — must not happen in read-only"); },
        _fetchCached: (url) => (url === cached.url ? cached : undefined),
    };
    // A cached URL: returns the stored result, no egress, no approval.
    assert.deepEqual((await run(`ml.fetch("https://x.test/data.json")`, world(), ml)).value, cached);
    // …and its fields are usable (the payoff: re-read + process a source without re-approval).
    assert.equal((await run(`ml.fetch("https://x.test/data.json").json.n`, world(), ml)).value, 7);
    assert.equal((await run(`ml.fetch("https://x.test/data.json").text.length`, world(), ml)).value, cached.text.length);
    // A NEW (uncached) URL: throws Denied → the exec falls to normal approval + the real fetch.
    await assert.rejects(run(`ml.fetch("https://x.test/other.json")`, world(), ml), outOfDialect);
    // Absent _fetchCached (no fetch ever made) → ml.fetch simply isn't on the facade → NotInDialect.
    await assert.rejects(run(`ml.fetch("https://x.test/data.json")`, world(), { getModel: async () => "m" }), outOfDialect);
    // `{ fresh: true }` explicitly SKIPS the cache → forces a real fetch → falls to approval, even for a cached url.
    await assert.rejects(run(`ml.fetch("https://x.test/data.json", { fresh: true })`, world(), ml), outOfDialect);
    // `{ credentials: true }` fetches AS THE USER (egress) → never in the read-only dialect, even for a cached url.
    await assert.rejects(run(`ml.fetch("https://x.test/data.json", { credentials: true })`, world(), ml), outOfDialect);
    // A falsy/absent fresh flag still reads the cache (free).
    assert.deepEqual((await run(`ml.fetch("https://x.test/data.json", { fresh: false })`, world(), ml)).value, cached);
});

test("ml.fetch in the dialect hands the MODE to the host — a sanitized copy, and `fresh` never reaches it", async () => {
    // The mode is part of the question: the cache holds default-mode results, so a `rendered` or `format:
    // "html"` read answered from it would be a different document under the name of the one asked for. The
    // host decides; the dialect passes the four fields it reads and nothing else.
    const seen = [];
    const live = { url: "https://x.test/here", status: 200, ok: true, type: "html", text: "<p>now</p>", live: true, rendered: true };
    const ml = {
        getModel: async () => "m",
        fetch: async () => { throw new Error("RAN: real fetch (egress) — must not happen in read-only"); },
        // Stands in for injected.ts: only a session render of the page you are on is answered (live).
        _fetchCached: (url, mode) => { seen.push(mode); return mode?.rendered && mode?.credentials && url === live.url ? live : undefined; },
    };
    const r = await run(`ml.fetch("https://x.test/here", { rendered: true, credentials: true, format: "html" })`, world(), ml);
    assert.deepEqual(r.value, live, "a session render of the page you are on reads free");
    assert.deepEqual(seen.at(-1), { fresh: false, credentials: true, rendered: true, format: "html" }, "exactly the four fields, normalised");
    assert.deepEqual(r.reused, [], "a live read reused no grant, so none is reported");

    // ADVERSARIAL. Whatever else the script's object carries never reaches the host — not an extra key, not a
    // function, not an object where a flag belongs — because the host is handed a fresh object of booleans and
    // one enum, never the script's own.
    seen.length = 0;
    await run(`ml.fetch("https://x.test/here", { rendered: 1, credentials: "yes", format: "html", method: "POST", body: "x", then: () => 1, headers: { a: 1 } })`, world(), ml);
    assert.deepEqual(seen.at(-1), { fresh: false, credentials: true, rendered: true, format: "html" }, "extra keys dropped, flags coerced to booleans");
    await run(`ml.fetch("https://x.test/here", { rendered: true, credentials: true, format: { toString: () => "html" } })`, world(), ml).catch(() => {});
    assert.equal(seen.at(-1).format, "markdown", "a non-string format is not an enum member");
    // `fresh` is a live fetch by definition — refused BEFORE the host is asked, even alongside a mode it would answer.
    seen.length = 0;
    await assert.rejects(run(`ml.fetch("https://x.test/here", { fresh: true, rendered: true, credentials: true })`, world(), ml), outOfDialect);
    assert.equal(seen.length, 0, "the host was never consulted for a fresh fetch");
    // Credentials the host does not answer (another URL, or any mode but the live one) stays Denied → approval.
    await assert.rejects(run(`ml.fetch("https://x.test/elsewhere", { rendered: true, credentials: true })`, world(), ml), outOfDialect);
    await assert.rejects(run(`ml.fetch("https://x.test/here", { credentials: true })`, world(), ml), outOfDialect);
    // A mode the cache does not hold misses rather than being served the default-mode copy.
    await assert.rejects(run(`ml.fetch("https://x.test/here", { format: "html" })`, world(), ml), outOfDialect);
});

test("awaits compose anywhere in the expression, not just at a statement seam", async () => {
    const js = `return { model: await ml.getModel(), count: (await ml.models()).length }`;
    assert.deepEqual((await run(js)).value, { model: "gemma4:31b", count: 2 });
    // and an await feeding another call's arguments
    assert.deepEqual((await run(`await ml.capabilities(await ml.getModel())`)).value, ["completion"]);
});

test("Promise.all over the ml reads works — the idiom models actually write", async () => {
    // Array destructuring of the batch is now in-dialect (the shape models really write).
    const js = `const [models, current] = await Promise.all([ml.models(), ml.getModel()]);
                return { count: models.length, current }`;
    assert.deepEqual((await run(`await Promise.all([ml.models(), ml.getModel()])`)).value,
        [["gemma4:31b", "qwen2.5vl:7b"], "gemma4:31b"]);
    assert.deepEqual((await run(js)).value, { count: 2, current: "gemma4:31b" });
    assert.equal((await run(`(await Promise.all([ml.models(), ml.getModel()]))[1]`)).value, "gemma4:31b");
});

test("destructuring binding: array (with holes + rest) and object shorthand, over the ml reads", async () => {
    // The exact snippet models write: batch → destructure → JSON.stringify + console.log.
    const { logs } = await run(`const [model, models, ps] = await Promise.all([ml.getModel(), ml.models(), ml.ps()]);
        console.log("model:", model); console.log("models:", JSON.stringify(models)); console.log("ps:", JSON.stringify(ps));`);
    assert.deepEqual(logs, ['model: gemma4:31b', 'models: ["gemma4:31b","qwen2.5vl:7b"]', 'ps: [{"name":"gemma4:31b","size_vram":21000000000}]']);
    // Object shorthand destructuring of an ml read.
    assert.equal((await run(`const { model } = await ml.config(); return model`)).value, "gemma4:31b");
    // Array holes + rest.
    assert.deepEqual((await run(`const [, b, ...rest] = [1, 2, 3, 4, 5]; return [b, rest]`)).value, [2, [3, 4, 5]]);
    // Destructuring a DOM read (querySelectorAll → Array) binds the elements.
    const doc = world();
    assert.equal((await evalReadonly(`const [first] = document.querySelectorAll("input"); return first.getAttribute("id")`, doc)).value, "a");
});

// ADVERSARIAL (per AGENTS.md): the new binding form must not become an escape hatch — it can't
// extract a live effectful method, reach a denied prop, or walk to the realm.
test("destructuring ESCAPES are rejected/inert (can't extract an effectful method or reach the realm)", async () => {
    const doc = world();
    // Object-destructuring a denied prop (the window walk) throws — `defaultView` is denylisted at the read.
    await assert.rejects(evalReadonly(`const { fetch } = document.defaultView; return fetch`, doc), outOfDialect);
    // Even a reachable object: destructuring a METHOD binds the INERT sentinel, not the real function — so it
    // can't be pulled off and called past the gate.
    await assert.rejects(evalReadonly(`const { querySelector } = document; return querySelector("a")`, doc), outOfDialect);
    // A denied prop by object destructuring (prototype walk).
    await assert.rejects(evalReadonly(`const { constructor } = {}; return 1`, doc), outOfDialect);
    // Array-destructuring a value that carries the realm can't invoke its methods either (methods → inert / gate).
    await assert.rejects(evalReadonly(`const [w] = [document.defaultView]; return w.fetch("https://evil")`, doc), outOfDialect);
    // The real fetch is never even reachable to bind (ml facade is cache-only; window fetch is off-limits).
    await assert.rejects(evalReadonly(`const { fetch } = window; return fetch`, doc), outOfDialect);
});

test("object spread `{ ...expr }` — including the conditional-field shape models write", async () => {
    assert.deepEqual((await run(`const a = { x: 1 }; return { ...a, y: 2 }`)).value, { x: 1, y: 2 });
    // A later key overrides an earlier spread (JS semantics).
    assert.deepEqual((await run(`const a = { x: 1 }; return { ...a, x: 9 }`)).value, { x: 9 });
    // Conditional spread — `...(cond && { … })`: truthy spreads the object, falsy spreads nothing.
    assert.deepEqual((await run(`return { a: 1, ...(true && { b: 2 }) }`)).value, { a: 1, b: 2 });
    assert.deepEqual((await run(`return { a: 1, ...(false && { b: 2 }) }`)).value, { a: 1 });
    // null / undefined / primitives spread nothing (no throw).
    assert.deepEqual((await run(`return { ...null, ...undefined, a: 1 }`)).value, { a: 1 });
    // The exact shape from the report: map with a conditional-key spread.
    const doc = world();
    const ml = { getModel: async () => "m", fetch: async () => { throw new Error("egress"); },
        _fetchCached: (u) => u.includes("srv") ? { url: u, status: 200, ok: true, type: "json", json: { servers: [{ name: "A", address: "x", public_key: "k" }, { name: "B", address: "y" }] } } : undefined };
    const code = `const r = await ml.fetch("https://x/srv.json"); const servers = r.json?.servers ?? r.json;
        return { count: servers.length, servers: servers.map(s => ({ name: s.name, address: s.address, ...(s.public_key && { hasPublicKey: true }) })) };`;
    assert.deepEqual((await evalReadonly(code, doc, ml)).value,
        { count: 2, servers: [{ name: "A", address: "x", hasPublicKey: true }, { name: "B", address: "y" }] },
        "the reported fetch+spread survey now runs in-dialect (no approval)");
});

// ADVERSARIAL (per AGENTS.md): the spread must not become an escape hatch — it can't copy a live method or
// reach the realm; each own-enumerable value is read through the SAME guard as a member read.
test("object-spread ESCAPES are rejected/inert (can't launder a method or reach the realm)", async () => {
    const doc = world();
    // Spreading the window walk throws — `defaultView` is denied at the read.
    await assert.rejects(evalReadonly(`return { ...document.defaultView }`, doc), outOfDialect);
    // Spreading a realm object (document) hits a denied own-enumerable prop → Denied (never yields its methods).
    await assert.rejects(evalReadonly(`const o = { ...document }; return o.querySelector("a")`, doc), outOfDialect);
    // A function VALUE carried through a spread is the inert sentinel, and calling an arbitrary method name is
    // gated anyway → can't be invoked.
    await assert.rejects(evalReadonly(`const o = { ...{ f: () => 1 } }; return o.f()`, doc), outOfDialect);
    // A denied prop can't be smuggled as a spread key.
    await assert.rejects(evalReadonly(`return { ...{ get constructor() { return fetch } } }`, doc), outOfDialect);
});

test(".then() chains over the ml reads (auto-await left a value, so the callback is applied to it)", async () => {
    assert.equal((await run(`await ml.getModel().then(m => m.toUpperCase())`)).value, "GEMMA4:31B");
    // the whole shape a model actually wrote: batched + chained + logging
    const { logs } = await run(`await Promise.all([
        ml.getModel().then(m => console.log("Model:", m)),
        ml.config().then(c => console.log("Config:", JSON.stringify(c)))
    ])`);
    assert.equal(logs.length, 2);
    assert.match(logs[0], /^Model: gemma4:31b$/);
    assert.match(logs[1], /^Config: \{.*"model":"gemma4:31b".*\}$/);
    // a bare (non-inline) callback is still refused — no smuggling a method reference through then()
    await assert.rejects(run(`ml.getModel().then(document.body.getAttribute)`), outOfDialect);
});

test("Promise is a namespace for the combinators only — it can't be called or constructed", async () => {
    await assert.rejects(run(`Promise('x')`), outOfDialect);
    await assert.rejects(run(`new Promise(r => r(1))`), outOfDialect);
    await assert.rejects(run(`Promise.resolve(1)`), outOfDialect);   // not on the allowlist
    await assert.rejects(run(`Promise.constructor('return fetch')()`), outOfDialect);
});

test("a FORGOTTEN await still reads the value (every ml method is auto-awaited)", async () => {
    // Otherwise the model gets a Promise it can't do anything with, and burns a step finding out.
    assert.equal((await run(`ml.getModel()`)).value, "gemma4:31b");
    assert.equal((await run(`ml.config().model`)).value, "gemma4:31b");
});

test("console.log of an ml read is captured like any other value", async () => {
    const { logs } = await run(`console.log('model:', await ml.getModel())`);
    assert.deepEqual(logs, ["model: gemma4:31b"]);
});

// The gated half of the API must be unreachable — and, critically, must not RUN. Each stub throws
// "RAN: <name>", so a rejection that isn't NotInDialect/Denied means the call got through.
const ML_GATED = {
    "setModel (mutates the run's own model)": `await ml.setModel('other')`,
    "unload (mutates VRAM)": `await ml.unload()`,
    "chat (tokens)": `await ml.chat('hi')`,
    "agent (recurses)": `await ml.agent('do a thing')`,
    "read (tokens)": `await ml.read('#a')`,
    "screenshot (privileged capture)": `await ml.screenshot()`,
    "pythonExec (privileged sandbox)": `await ml.pythonExec('1+1')`,
    "computed name dodge": `await ml['set' + 'Model']('other')`,
};
for (const [name, js] of Object.entries(ML_GATED)) {
    test(`ml gate: ${name} is not reachable`, async () => {
        await assert.rejects(run(js), outOfDialect, `"${name}" must be rejected at the gate, never invoked`);
    });
}

test("the ml facade is not a path back to the realm", async () => {
    await assert.rejects(run(`ml.constructor`), outOfDialect);
    await assert.rejects(run(`ml.constructor.constructor('return fetch')()`), outOfDialect);
    await assert.rejects(run(`ml.__proto__`), outOfDialect);
    // reading a facade method as a VALUE yields the inert sentinel — invoking it throws
    await assert.rejects(run(`const f = ml.getModel; f()`), outOfDialect);
    // …and the config it does return is plain data with no realm reference
    assert.deepEqual(Object.keys((await run(`await ml.config()`)).value).sort(), ["apiFormat", "model", "ocrModel"]);
});

test("no ml passed → `ml` isn't in scope at all", async () => {
    await assert.rejects(evalReadonly(`await ml.getModel()`, world()), e => e instanceof Denied);
});

test("await inside a host callback fails closed (the sync driver can't honour it)", async () => {
    // .map/.filter invoke their callback synchronously, so there's nowhere to await — this must
    // fall back to the approval path, never silently produce a wrong (Promise-valued) answer.
    await assert.rejects(run(`[1,2].map(x => await ml.getModel())`), outOfDialect);
    await assert.rejects(run(`document.querySelectorAll('input').filter(el => await ml.getModel())`), outOfDialect);
});

test("an ml call that REJECTS propagates (→ the caller falls back to approval)", async () => {
    const down = { ...ML, models: async () => { throw new Error("server unreachable"); } };
    await assert.rejects(run(`await ml.models()`, world(), down), /server unreachable/);
});

// -------------------------------------------------------------- ml.queryAll (public facade) ---
// queryAll joined ML_READONLY_METHODS: a shadow/iframe-piercing querySelectorAll the dialect may call
// with NO approval. It returns live Elements (not plain data), but they flow through the same read
// mediation as document.querySelectorAll's — no new capability.

test("ml.queryAll is reachable in-dialect and returns mediated elements", async () => {
    const doc = world();
    const ml = { ...ML, queryAll: (sel) => [...doc.querySelectorAll(sel)] };
    const { value } = await run(`(async () => { const els = await ml.queryAll('input'); return els.map(e => e.id); })()`, doc, ml);
    assert.deepEqual(value, ["a", "d"]);
});

test("ml.queryAll auto-awaits (a forgotten await still reads the value)", async () => {
    const doc = world();
    const ml = { ...ML, queryAll: (sel) => [...doc.querySelectorAll(sel)] };
    assert.equal((await run(`ml.queryAll('#a').length`, doc, ml)).value, 1);
});

test("ml.queryAll's returned element can't walk back to the realm", async () => {
    const doc = world();
    const ml = { ...ML, queryAll: (sel) => [...doc.querySelectorAll(sel)] };
    await assert.rejects(run(`(await ml.queryAll('#a'))[0].ownerDocument`, doc, ml), e => e instanceof Denied);
    await assert.rejects(run(`(await ml.queryAll('#a'))[0].constructor`, doc, ml), e => e instanceof Denied);
});

// ------------------------------------------------------------------------- getComputedStyle ---
// A pure same-origin read, bound to the view so it never hands back `window`; its CSSStyleDeclaration's
// walk-back to window is denied. (The classic :visited history leak is dead in all modern browsers.)

function styleWorld() {
    const dom = new JSDOM(`<!doctype html><body><div id="x" style="color: rgb(1, 2, 3); font-weight: 700"></div></body>`);
    return dom.window.document;
}

test("getComputedStyle(el).<prop> reads in-dialect", async () => {
    const { value } = await run(
        `(() => { const s = getComputedStyle(document.querySelector('#x')); return { c: s.color, w: s.fontWeight }; })()`,
        styleWorld(), null);
    assert.equal(value.c, "rgb(1, 2, 3)");
    assert.equal(value.w, "700");
});

test("getComputedStyle(el).getPropertyValue(...) reads in-dialect", async () => {
    const { value } = await run(`getComputedStyle(document.querySelector('#x')).getPropertyValue('color')`, styleWorld(), null);
    assert.equal(value, "rgb(1, 2, 3)");
});

test("getComputedStyle result CANNOT walk back to window (CSS-object hops denied)", async () => {
    for (const prop of ["parentRule", "parentStyleSheet", "ownerNode"]) {
        await assert.rejects(run(`getComputedStyle(document.querySelector('#x')).${prop}`, styleWorld(), null),
            e => e instanceof Denied, `${prop} must be denied`);
    }
});

test("getComputedStyle result: setProperty/removeProperty (mutation) are NOT callable", async () => {
    await assert.rejects(run(`getComputedStyle(document.querySelector('#x')).setProperty('color','red')`, styleWorld(), null), outOfDialect);
    await assert.rejects(run(`getComputedStyle(document.querySelector('#x')).removeProperty('color')`, styleWorld(), null), outOfDialect);
});

// ---------------------------------------------------------------------------------- try/catch ---
// Pure control flow. The safety property: a catch/finally may NEVER swallow a Denied/NotInDialect —
// those keep escalating to the human gate. A genuine runtime error (missing element) IS catchable.

test("try/catch catches a RUNTIME error (method on a missing element) — handled in-dialect", async () => {
    const { value } = await run(`
        try { return document.querySelector('#nope').getAttribute('x'); }
        catch (e) { return "handled"; }
    `);
    assert.equal(value, "handled");
});

test("try/catch catches an incidental throw (JSON.parse of junk)", async () => {
    const { value } = await run(`try { return JSON.parse('{bad'); } catch (e) { return "caught"; }`);
    assert.equal(value, "caught");
});

test("ESCAPE: try/catch must NOT swallow a Denied — it still escalates", async () => {
    // reading a denied prop inside try must reject the whole survey, NOT return "swallowed".
    await assert.rejects(run(`try { return document.querySelector('#a').constructor; } catch (e) { return "swallowed"; }`),
        e => e instanceof Denied);
});

test("ESCAPE: try/catch must NOT swallow a NotInDialect (disallowed method)", async () => {
    // a method the allowlist rejects is a dialect violation, not a program error — uncatchable.
    await assert.rejects(run(`try { return document.querySelector('#a').click(); } catch (e) { return "swallowed"; }`),
        e => e instanceof NotInDialect);
});

test("ESCAPE: an unavailable identifier inside try still escalates (window)", async () => {
    await assert.rejects(run(`try { return window; } catch (e) { return "swallowed"; }`), e => e instanceof Denied);
});

test("ESCAPE: a gated ml method inside try still escalates (chat)", async () => {
    await assert.rejects(run(`try { return await ml.chat("hi"); } catch (e) { return "swallowed"; }`), outOfDialect);
});

test("ESCAPE: a return in finally CANNOT paper over a guard denial", async () => {
    // a normal `return 1` in finally overrides — but a Denied must win, so the survey still escalates.
    await assert.rejects(run(`try { return window; } finally { return "swallowed"; }`), e => e instanceof Denied);
});

test("ESCAPE: a finally that THROWS cannot paper over a guard denial either", async () => {
    // Held from the block, from the catch, a NotInDialect and a Denied: each must still reach the driver, whatever the
    // finalizer throws.
    for (const js of [
        `try { window.alert(1); } finally { JSON.parse("{bad"); }`,
        `try { return window; } finally { const o = { g: 1 }; o.g(); }`,
        `try { JSON.parse("{bad"); } catch (e) { return window; } finally { JSON.parse("{bad"); }`,
    ]) await assert.rejects(run(js), (e) => e instanceof Denied, js);
    await assert.rejects(run(`try { return document.querySelector('#a').click(); } finally { JSON.parse("{bad"); }`), (e) => e instanceof NotInDialect);
    // The finalizer's OWN refusal stands, held error or not.
    await assert.rejects(run(`try { JSON.parse("{bad"); } finally { window.alert(1); }`), (e) => e instanceof Denied);
    // Positive control, JS semantics: with no denial held, the finalizer's throw replaces the held error.
    await assert.rejects(run(`try { JSON.parse("{bad"); } finally { const o = { g: 1 }; o.g(); }`), (e) => !(e instanceof Denied) && !(e instanceof NotInDialect) && /not a function/.test(e.message));
});

test("ESCAPE: a finally that throws its OWN refusal while the try holds one: the finalizer's refusal is the one that escalates", async () => {
    // Both are refusals, so either escalates; the later one is what the person is asked about, as JS would report the
    // finally's throw. A refusal carries no line (it is about the script's shape), so neither carries mlLine.
    const nid = await run(`try { return window; } finally { document.querySelector('#a').click(); }`).catch((e) => e);
    assert.ok(nid instanceof NotInDialect, `the finalizer's NotInDialect, not the held Denied: ${nid}`);
    assert.equal(nid.mlLine, undefined);
    const den = await run(`try { document.querySelector('#a').click(); } finally { return window; }`).catch((e) => e);
    assert.ok(den instanceof Denied, `the finalizer's Denied, not the held NotInDialect: ${den}`);
    assert.equal(den.mlLine, undefined);
});

test("finally: a return in finally overrides a NORMAL result (JS semantics)", async () => {
    assert.equal((await run(`try { return 1; } finally { return 2; }`)).value, 2);
});

test("try/catch around a REJECTED await catches it (driver throws back into the generator)", async () => {
    const down = { ...ML, models: async () => { throw new Error("boom"); } };
    const { value } = await run(`try { await ml.models(); return "no"; } catch (e) { return "rejected: " + e.message; }`, world(), down);
    assert.equal(value, "rejected: boom");
});

// ------------------------------------------------------------------------- template literals ---

test("template literal: basic interpolation + concatenation", async () => {
    assert.equal((await run("`a${1+2}b${'c'}`")).value, "a3bc");
});

test("template literal: the user's iframe survey line runs in-dialect", async () => {
    const dom = new JSDOM(`<!doctype html><body><iframe src="http://a.test/1"></iframe><iframe src="http://a.test/2"></iframe></body>`);
    const { value } = await run(
        "return [...document.querySelectorAll('iframe')].map((f, i) => `Frame ${i+1}: src=${f.src}`).join('\\n')",
        dom.window.document, null);
    assert.equal(value, "Frame 1: src=http://a.test/1\nFrame 2: src=http://a.test/2");
});

test("template literal: nested braces / object member inside ${}", async () => {
    assert.equal((await run("`x${ {a: 5}.a }y`")).value, "x5y");
});

test("template literal: nested template inside an interpolation", async () => {
    assert.equal((await run("`a${ `b${1+1}c` }d`")).value, "ab2cd");
});

test("template literal: escapes (\\n, \\`, \\$)", async () => {
    assert.equal((await run("`line\\n\\`tick\\` end`")).value, "line\n`tick` end");
});

test("ESCAPE: a denied op inside ${} still escalates (can't be laundered through a template)", async () => {
    await assert.rejects(run("`v=${window}`"), e => e instanceof Denied);
    await assert.rejects(run("`v=${document.querySelector('#a').constructor}`"), e => e instanceof Denied);
});

test("ESCAPE: a statement smuggled into ${} fails closed", async () => {
    await assert.rejects(run("`${1; 2}`"), outOfDialect);
});

// --- blessed DOM primitive: ml.a11y(el) (compose the interactives/findByText job) ---
// It takes a LIVE element (from queryAll) and returns a fresh plain OBJECT of strings — { role, name, state,
// selector } — the a11y + `>>>`-reference expertise, so exec can compose a custom finder as a read-only survey.
// Per the AGENTS.md RULE, adversarial-tested: the element-arg pattern can't become an escape, the object can't
// reach a realm (its constructor/proto stay denied), and it adds no capability.
const withPrims = (doc) => ({
    ...ML,
    queryAll: (s) => [...doc.querySelectorAll(s)],
    a11y: (el) => ({
        role: (el && el.tagName) ? el.tagName.toLowerCase() : "",
        name: (!el || !el.getAttribute) ? "" : (el.getAttribute("aria-label") || el.getAttribute("placeholder") || (el.textContent || "")),
        state: "",
        selector: (el && el.id) ? "#" + el.id : "",
    }),
});

test("blessed primitive: ml.a11y COMPOSES the finder in a read-only survey (auto-approves, no gate)", async () => {
    const doc = world();
    const ml = withPrims(doc);
    // The interactives/findByText job, composed: map each element to its a11y view, filter by name, take selectors.
    const js = `ml.queryAll("input, textarea, [contenteditable]")
        .map(el => ml.a11y(el))
        .filter(a => a.name.includes("Gemini"))
        .map(a => a.selector)`;
    assert.deepEqual((await run(js, doc, ml)).value, ["#a", "#b", "#c"], "one object per element, filtered + mapped in-dialect");
    // Reading its fields inside a .map callback (sync ml read), like queryAll.
    assert.deepEqual((await run(`ml.queryAll("#a").map(el => ({ name: ml.a11y(el).name, sel: ml.a11y(el).selector }))`, doc, ml)).value,
        [{ name: "Ask Gemini", sel: "#a" }]);
});

test("blessed primitive: ml.a11y ADVERSARIAL — object can't reach a realm, facade-only name, harmless args, no new effect", async () => {
    const doc = world();
    const ml = withPrims(doc);
    // (1) the returned OBJECT can't be walked to a constructor / prototype / realm.
    await assert.rejects(run(`ml.a11y(ml.queryAll("input")[0]).constructor`, doc, ml), outOfDialect);
    await assert.rejects(run(`ml.a11y(ml.queryAll("input")[0])["__proto__"]`, doc, ml), outOfDialect);
    // (2) the name lives ONLY on the ml facade — calling it on a page object is out-of-dialect (not a global method).
    // `a11y` is a FACADE-ONLY name: it is reached as `ml.a11y(el)`, never as a method of an element. On an
    // element there is no such method to reach, so these fail as missing — the claim ("the name did not leak
    // onto every object in scope") holds either way, and more plainly.
    await assert.rejects(run(`document.body.a11y()`, doc, ml), refused);
    await assert.rejects(run(`ml.queryAll("input")[0].a11y()`, doc, ml), refused);
    // (3) an odd/hostile ARG is harmless — a non-element still yields the string-valued object, no throw/leak.
    assert.equal(typeof (await run(`ml.a11y(document).name`, doc, ml)).value, "string");
    assert.equal((await run(`ml.a11y(null).selector`, doc, ml)).value, "");
    // (4) it adds NO new reach to the gated half — the effectful ml methods are still unreachable.
    await assert.rejects(run(`ml.setModel("x")`, doc, ml), outOfDialect);
    await assert.rejects(run(`ml.screenshot("@pt:0")`, doc, ml), outOfDialect);
});

/* ---------------------- ml.answer (the curate-only facade) ---------------------- */
// The FIRST mutating facade member. Per the repo RULE, extending the dialect requires ADVERSARIAL tests:
// prove the new surface can only curate the run's own answer and can't be abused to reach a node/the realm.
import { AnswerSet, makeAnswerFacade } from "../src/pointers/answer-set.ts";
const runAns = (js, set = new AnswerSet(), doc = world()) =>
    evalReadonly(js, doc, ML, makeAnswerFacade(set, el => el.id || el.tagName));

test("ml.answer: add text / @tool token, remove, clear run FREE in the dialect (no approval)", async () => {
    const set = new AnswerSet();
    await runAns(`ml.answer.add("Total: 42")`, set);
    await runAns(`ml.answer.add("@tool:35bf1f0:out")`, set);
    assert.deepEqual(set.items.map(i => i.kind), ["text", "token"], "text vs @tool: classified");
    assert.equal((await runAns(`ml.answer.length`, set)).value, 2);
    await runAns(`ml.answer.remove(0)`, set);
    assert.equal(set.length, 1, "removed by index");
    await runAns(`ml.answer.clear()`, set);
    assert.equal(set.length, 0, "cleared");
});

test("ml.answer.dump() is compact — indexed previews, NEVER nodes/media/content", async () => {
    const set = new AnswerSet();
    await runAns(`ml.answer.add(document.getElementById("a"))`, set);
    assert.equal(set.items[0].kind, "element", "a live element was designated");
    const { value } = await runAns(`ml.answer.dump()`, set);
    assert.deepEqual(value, [{ i: 0, kind: "element", preview: "a" }]);
    assert.ok(!JSON.stringify(value).includes("nodeType"), "the live node never appears in a dump");
});

test("ml.answer.add(element) returns an INDEX, not the node — no node handed back to the survey", async () => {
    const set = new AnswerSet();
    const { value } = await runAns(`ml.answer.add(document.getElementById("a"))`, set);
    assert.equal(value, 0, "add returns the item index (a number), never the element");
});

test("ml.answer: no elements()/media()/items surface — the stored nodes can't be walked back to the realm", async () => {
    const set = new AnswerSet();
    set.add({ kind: "element", nodes: [{ nodeType: 1 }], preview: "x" });
    // None of the node-bearing accessors exist on the facade → undefined, so there's no path to a node → window.
    assert.equal((await runAns(`ml.answer.items`, set)).value, undefined);
    assert.equal((await runAns(`ml.answer.elements`, set)).value, undefined);
    assert.equal((await runAns(`ml.answer.media`, set)).value, undefined);
    assert.equal((await runAns(`ml.answer.toMarkdown`, set)).value?.name ?? undefined, undefined, "toMarkdown isn't exposed");
});

test("ml.answer: a method can't be EXTRACTED and called indirectly (METHOD_REF sentinel)", async () => {
    const set = new AnswerSet();
    await assert.rejects(runAns(`const f = ml.answer.add; f("sneaky")`, set), outOfDialect);
    assert.equal(set.length, 0, "the indirect call never mutated the set");
});

test("ml.answer: constructor / __proto__ are denied (no prototype-walk off the facade)", async () => {
    const set = new AnswerSet();
    await assert.rejects(runAns(`ml.answer.constructor`, set), outOfDialect);
    await assert.rejects(runAns(`ml.answer.__proto__`, set), outOfDialect);
    await assert.rejects(runAns(`ml.answer.constructor("return this")()`, set), outOfDialect);
});

test("the answer methods did NOT leak globally — remove()/dump() on any other object stay out of dialect", async () => {
    // An array has no `remove`/`dump` at all, so these now fail as missing methods rather than as refusals —
    // and that is the stronger outcome: the name never reached a gate, because there was nothing to reach.
    // The claim is unchanged: the facade's methods are ITS methods and exist nowhere else.
    await assert.rejects(runAns(`[1,2,3].remove(0)`), refused, "remove is not a method of an array");
    await assert.rejects(runAns(`[1,2,3].dump()`), refused, "dump is not a method of an array");
    // A receiver that HAS the name still escalates rather than being explained away — the two paths must not
    // collapse into one. `sort` exists on an array and is refused on a page one by the ownership gate.
    const doc = world(); doc.appList = [3, 1, 2];
    await assert.rejects(run(`document.appList.sort(); 1`, doc), outOfDialect);
});

test("the owned-mutation guard is INTACT — add/clear on a page object stay Denied (only the answer facade is exempt)", async () => {
    // classList.add is reached off a page node, not the answer facade → still refused. Proves `!onAnswer` only
    // exempted the answer facade, not `add`/`clear` everywhere.
    // `classList` is the `tokenlist` kind, whose allowlist withholds `add`, so it is refused before the ownership
    // gate is even asked. The guard's claim is asserted directly: the page did not change.
    const doc = world();
    await assert.rejects(runAns(`document.body.classList.add("x")`, new AnswerSet(), doc), outOfDialect);
    assert.equal(doc.body.classList.contains("x"), false, "the page was not mutated — which is the claim");
    // And a Set the SCRIPT built still takes the ownership route, so the gate that governs real mutation is
    // untouched: allowed on your own container, and the name is meaningful there rather than missing.
    assert.deepEqual((await runAns(`const s = new Set(); s.add("x"); return [...s]`)).value, ["x"]);
});

// --- ADVERSARIAL: ml.dereference as a dialect member -------------------------------------------------------
// Required by the AGENTS rule: a new facade member must be probed for whether it can be abused to reach
// something it shouldn't. `dereference` is a pure read of this run's own captured outputs, so the question is
// whether it can be turned into a lever — extracted, re-bound, walked through, or used to smuggle a call.

test("ml.dereference: the plain read works (that is the point of it being free)", async () => {
    ML_CALLS.length = 0;
    assert.equal((await run(`return ml.dereference("@tool:a1b2c3f")`)).value, "VALUE(@tool:a1b2c3f)");
    assert.equal((await run(`return ml.dereference("@tool:a1b2c3f", { pipe: ".rows | head 5" })`)).value, "VALUE(@tool:a1b2c3f)");
    assert.deepEqual(ML_CALLS.at(-1), ["dereference", "@tool:a1b2c3f", ".rows | head 5"], "the options object reaches it intact");
    // Auto-await means a forgotten await still yields the value, and .then applies inline (the shapes models write).
    assert.equal((await run(`return ml.dereference("@tool:x").then(v => v.length)`)).value, "VALUE(@tool:x)".length);
    const all = (await run(`return Promise.all([ml.dereference("@tool:a"), ml.dereference("@tool:b")])`)).value;
    assert.deepEqual(all, ["VALUE(@tool:a)", "VALUE(@tool:b)"]);
});

test("ADVERSARIAL: dereference can't be extracted, re-bound, or re-targeted at an effectful method", async () => {
    ML_CALLS.length = 0;
    // Reading it as a value yields the inert METHOD_REF sentinel, like every other facade method.
    await assert.rejects(run(`const f = ml.dereference; return f("@tool:a")`), outOfDialect);
    await assert.rejects(run(`const o = { d: ml.dereference }; return o.d("@tool:a")`), outOfDialect);
    // call/apply/bind must not re-target it (the classic escape: borrow a permitted function, aim it elsewhere).
    await assert.rejects(run(`return ml.dereference.call(ml, "@tool:a")`), outOfDialect);
    await assert.rejects(run(`return ml.dereference.apply(ml, ["@tool:a"])`), outOfDialect);
    await assert.rejects(run(`return ml.dereference.bind(ml)("@tool:a")`), outOfDialect);
    assert.deepEqual(ML_CALLS, [], "not one of those reached the real method");
});

test("ADVERSARIAL: dereference is no route to the realm, or to the methods it sits beside", async () => {
    // Walking off the function to a constructor / Function is the standard sandbox break.
    await assert.rejects(run(`return ml.dereference.constructor("return 1")()`), outOfDialect);
    await assert.rejects(run(`return ml.dereference.constructor.constructor("return globalThis")()`), outOfDialect);
    await assert.rejects(run(`return ml.dereference.__proto__`), outOfDialect);
    await assert.rejects(run(`return ml.dereference.prototype`), outOfDialect);
    // The facade holds ONLY the read-only set, so the token-spending / mutating / privileged halves aren't
    // present to reach — with or without dereference in scope.
    for (const js of [`ml.chat("hi")`, `ml.agent("x")`, `ml.pythonExec("1")`, `ml.setModel("m")`, `ml.screenshot()`]) {
        await assert.rejects(run(`return ${js}`), outOfDialect, js);
    }
    // And its RESULT is a plain string — no property walk off it reaches anything.
    await assert.rejects(run(`return ml.dereference("@tool:a").constructor`), outOfDialect);
    await assert.rejects(run(`return ml.dereference("@tool:a").constructor("return 1")()`), outOfDialect);
});

test("ADVERSARIAL: the pipe argument is data, not a second execution channel", async () => {
    ML_CALLS.length = 0;
    // Whatever the model puts in `pipe` is a STRING handed to a closed, pure dialect — it can't smuggle a call
    // out of the interpreter, and the fixture records exactly what was passed.
    await run(`return ml.dereference("@tool:a", { pipe: "exec rm -rf /" })`);
    assert.deepEqual(ML_CALLS.at(-1), ["dereference", "@tool:a", "exec rm -rf /"], "passed through as inert text");
    // An arrow IS legal in the dialect (that is how .map callbacks work), so writing one here doesn't throw —
    // the guarantee is that it is never INVOKED: it crosses as an inert interpreter closure, and `pipe` is
    // normalised to "" for anything that isn't a string or an array of stages (normalizePipe, unit-tested).
    ML_CALLS.length = 0;
    await run(`return ml.dereference("@tool:a", { pipe: () => ml.chat("x") })`);
    assert.ok(!ML_CALLS.some(c => c[0] === "chat"), "the callback was never called — no smuggled execution");
    // A method that isn't ON the facade reads as undefined, so it travels as an inert value, not a callable —
    // the guarantee here is "nothing effectful is carried in", not that the expression throws.
    ML_CALLS.length = 0;
    await run(`return ml.dereference("@tool:a", { pipe: ml.chat })`);
    assert.equal(ML_CALLS.at(-1)[2], undefined, "ml.chat isn't on the facade, so nothing live was passed");
    // A facade method placed in an object literal DOES cross as the live bound function (the METHOD_REF
    // sentinel covers extraction-then-call, not this path). That is inert in practice, and this asserts WHY:
    // the facade holds only read-only members, so the effectful half cannot be leaked this way at all.
    await run(`return ml.dereference("@tool:a", { pipe: ml.getModel })`);
    assert.equal((await run(`const o = { c: ml.chat, s: ml.setModel, p: ml.pythonExec }; return [typeof o.c, typeof o.s, typeof o.p].join()`)).value,
        "undefined,undefined,undefined", "no effectful method exists on the facade to smuggle out this way");
    // And extracting a read-only one still can't be INVOKED — the identity check is what stops the lever.
    await assert.rejects(run(`const p = ml.getModel; return ml.dereference("@tool:a", { pipe: p() })`), outOfDialect,
        "an extracted method can't be invoked to build the argument");
    // Nor can a spread launder a live method out of the facade: the effectful half isn't THERE to copy, and
    // the copied read-only method is rejected on call (the facade is checked by IDENTITY, not by name).
    assert.equal((await run(`const o = { ...ml }; return typeof o.chat`)).value, "undefined",
        "the token-spending half was never on the facade to be spread");
    await assert.rejects(run(`const o = { ...ml }; return o.dereference("@tool:a")`), outOfDialect,
        "and a spread copy of dereference can't be invoked");
});

test("ADVERSARIAL: dereference can't be looped unboundedly to burn the page down", async () => {
    // A `while` with no exit is stopped when parsed; one with an exit is bounded by the step budget like every loop,
    // so a deref storm ends (and each call is a pure read anyway). the step budget bounds a loop form besides.
    await assert.rejects(run(`while (true) { ml.dereference("@tool:a"); }`), (e) => e instanceof ResourceStop && e.kind === "loop", "a while with no exit is stopped when parsed");
    await assert.rejects(evalReadonly(`let i = 0; while (i >= 0) { i++; ml.dereference("@tool:a"); }`, world(), ML, undefined, { stepBudget: 20_000 }), (e) => e instanceof ResourceStop && e.kind === "steps", "and one with an exit is bounded by the budget");
    await assert.rejects(run(`for (;;) ml.dereference("@tool:a");`), (e) => e instanceof ResourceStop && e.kind === "loop", "a for with no test and no exit is stopped when parsed, like a while");
    await assert.rejects(evalReadonly(`for (let i = 0; i >= 0; i++) { ml.dereference("@tool:a"); }`, world(), ML, undefined, { stepBudget: 20_000 }), (e) => e instanceof ResourceStop && e.kind === "steps", "and one with a test is bounded by the budget");
});

// --- ADVERSARIAL: ml.info as a dialect member --------------------------------------------------------------
// Required by the AGENTS rule. `info` is machine capacity — VRAM totals, system RAM — so a survey asking
// "will this fit" shouldn't cost a prompt. The question is whether reading hardware opens any other door.

test("ml.info: the plain read works, and its nested shape is walkable", async () => {
    ML_CALLS.length = 0;
    const gpus = (await run(`return ml.info().compute.supported_gpus.map(g => g.name)`)).value;
    assert.deepEqual(gpus, ["CUDA0"], "auto-await, then an ordinary property walk into the response");
    const total = (await run(`return ml.info().compute.supported_gpus[0].total_memory`)).value;
    assert.equal(total, 101972967424, "raw BYTES — the dialect never sees a pre-formatted figure");
    assert.deepEqual(ML_CALLS, [["info"], ["info"]]);
});

test("ADVERSARIAL: info can't be extracted, re-bound, or walked to the realm", async () => {
    ML_CALLS.length = 0;
    await assert.rejects(run(`const f = ml.info; return f()`), outOfDialect);
    await assert.rejects(run(`return ml.info.call(ml)`), outOfDialect);
    await assert.rejects(run(`return ml.info.apply(ml, [])`), outOfDialect);
    await assert.rejects(run(`return ml.info.bind(ml)()`), outOfDialect);
    await assert.rejects(run(`return ml.info.constructor("return globalThis")()`), outOfDialect);
    assert.deepEqual(ML_CALLS, [], "none of those reached the real method");
});

test("ADVERSARIAL: the info RESPONSE is inert data, not a route to anything", async () => {
    // The response is plain JSON from the worker — walking off it must reach nothing.
    await assert.rejects(run(`return ml.info().constructor`), outOfDialect);
    await assert.rejects(run(`return ml.info().constructor.constructor("return 1")()`), outOfDialect);
    await assert.rejects(run(`return ml.info().__proto__`), outOfDialect);
    await assert.rejects(run(`return ml.info().compute.__proto__`), outOfDialect);
    // And it is no lever onto the effectful half, which isn't on the facade at all.
    assert.equal((await run(`return typeof ml.unload`)).value, "undefined");
    assert.equal((await run(`return typeof ml.pythonExec`)).value, "undefined");
});

// --- ADVERSARIAL: ml.schema, and the OBJECT ml.dereference now returns -------------------------------------
// Two changes to probe, per the AGENTS rule. `schema` is a new facade member; and `dereference` now resolves
// to a String SUBCLASS carrying metadata and methods, which is new surface inside the dialect — an object
// where there used to be a primitive is exactly the shape an escape hides in.

const SCHEMA_ML = {
    ...ML,
    schema: async (...vs) => { ML_CALLS.push(["schema", vs.length]); const { joinShapes, jsonValue } = await import("../src/dom/dom.ts"); return joinShapes(vs.map((v, i) => jsonValue(v, `argument ${i + 1}`))); },
    dereference: async (ref) => {
        const { DerefText } = await import("../src/tools/deref-read.ts");
        return new DerefText('{"id":1,"name":"a"}', { id: "a1b2c3f", tool: "fetch_url", kind: "json", step: 2 },
            async () => { throw new Error("repipe reached"); });
    },
};
const runS = (js) => evalReadonly(js, world(), SCHEMA_ML);

test("ml.schema: the intended use works — the joined type of two pointer reads", async () => {
    ML_CALLS.length = 0;
    const { value } = await runS(`return ml.schema(ml.dereference("@tool:a"), ml.dereference("@tool:b"))`);
    assert.equal(value, "{ id: number, name: string }", "both reads shaped and joined, no approval needed");
});

test("ml.schema: a plain value works, and prose is refused rather than shaped", async () => {
    assert.equal((await runS(`return ml.schema({ a: 1 })`)).value, "{ a: number }");
    await assert.rejects(runS(`return ml.schema("just prose")`), /not JSON/);
});

test("ADVERSARIAL: ml.schema can't be extracted, re-bound, or aimed at the realm", async () => {
    ML_CALLS.length = 0;
    // Same guarantees as every other facade member: reading it yields the inert sentinel.
    await assert.rejects(runS(`const f = ml.schema; return f({a:1})`), outOfDialect);
    await assert.rejects(runS(`return ml.schema.call(ml, {a:1})`), outOfDialect);
    await assert.rejects(runS(`return ml.schema.bind(ml)({a:1})`), outOfDialect);
    assert.deepEqual(ML_CALLS, [], "none of those reached the real method");
});

test("ADVERSARIAL: ml.schema refuses a host object, and can only ever hand back a string", async () => {
    // A DOM node walked as data would print its property names as though they were a schema, so a host
    // object is refused outright.
    await assert.rejects(runS(`return ml.schema(document)`), /not JSON|out of dialect|Denied/i);
    await assert.rejects(runS(`return ml.schema(document.body)`), /not JSON|out of dialect|Denied/i);

    // An ARRAY of nodes is not refused — an array IS a JSON shape, and the guard is top-level. That is
    // safe for the reason that matters: the return is a STRING, so no reference escapes whatever it walked.
    // (It is also useless, which is the honest outcome: DOM nodes have no own enumerable data.)
    const out = (await runS(`return ml.schema(document.querySelectorAll("input"))`)).value;
    assert.equal(typeof out, "string", "only text comes back, never a live object");
    assert.doesNotMatch(out, /function|=>/, "and nothing callable is described");
});

test("the dereference RESULT is usable as the string it is, with its metadata readable", async () => {
    // String methods still work on it (it is a String subclass), which is what keeps every prior spelling alive.
    assert.equal((await runS(`return ml.dereference("@tool:a").length`)).value, 19);
    assert.equal((await runS(`return ml.dereference("@tool:a").startsWith("{")`)).value, true);
    assert.equal((await runS(`return ml.dereference("@tool:a").split(",")[0]`)).value, '{"id":1');
    // the metadata reads are plain data
    assert.equal((await runS(`return ml.dereference("@tool:a").type`)).value, "json");
    assert.equal((await runS(`return ml.dereference("@tool:a").id`)).value, "a1b2c3f");
    assert.deepEqual((await runS(`return ml.dereference("@tool:a").json`)).value, { id: 1, name: "a" });
});

test("ADVERSARIAL: the dereference result can't be walked to the realm", async () => {
    // The String subclass is the new worry: constructor → String → Function is the classic route out.
    await assert.rejects(runS(`return ml.dereference("@tool:a").constructor`), outOfDialect);
    await assert.rejects(runS(`return ml.dereference("@tool:a").constructor("return 1")`), outOfDialect);
    await assert.rejects(runS(`return ml.dereference("@tool:a").__proto__`), outOfDialect);
    await assert.rejects(runS(`return ml.dereference("@tool:a").text.constructor`), outOfDialect);
});

test("ADVERSARIAL: the result's own METHODS stay out of dialect (a name grant would be too wide)", async () => {
    // `.pipe()` and `.schema()` are real methods on the wrapper, but ALLOWED_METHODS is keyed by NAME across
    // every object — allowing either would grant it on anything the dialect can reach. So they refuse here
    // and fall through to approval; `ml.schema(…)` is the free path, granted on the facade by identity.
    await assert.rejects(runS(`return ml.dereference("@tool:a").pipe("head 1")`), outOfDialect);
    await assert.rejects(runS(`return ml.dereference("@tool:a").schema()`), outOfDialect);
    // `toString` IS allowed (a pure string/number method the dialect already permits), and on this object
    // it does the harmless thing — hands back the same text. Worth pinning: it is the one method of the
    // wrapper reachable here, and it must stay a plain read.
    assert.equal((await runS(`return ml.dereference("@tool:a").toString()`)).value, '{"id":1,"name":"a"}');
});

// ---- the @tool: macro is FREE in the dialect, because a pointer read already is ----

test("a pointer read stays in-dialect once the macro is expanded", async () => {
    // The failure this guards: `@tool:abc` is not JavaScript, so the tokenizer rejects it and the whole
    // survey falls through to the approval gate — while `ml.dereference("@tool:abc")` is free, since
    // `dereference` is in ML_READONLY_METHODS. Expanding first is what stops the macro teaching the model
    // the more expensive spelling of a read it may do for nothing.
    const { expandPointers } = await import("../src/pointers/pointer-macro.ts");
    const { code } = expandPointers("return @tool:a1b2c3f.length");
    assert.equal(code, 'return ml.dereference("@tool:a1b2c3f").length');
    // The dialect auto-awaits a facade call, so the pointer is a VALUE here too — the same semantics exec
    // reaches by pre-resolving, arrived at a different way.
    assert.equal((await run(code)).value, "VALUE(@tool:a1b2c3f)".length);
});

test("the macro cannot smuggle a non-readonly method past the dialect", async () => {
    // The expansion is a fixed template naming ONE method; nothing in a payload chooses which.
    const { expandPointers } = await import("../src/pointers/pointer-macro.ts");
    const { code } = expandPointers(String.raw`return @tool:"x\") ; ml.pythonExec(\"1\") ; ("`);
    // Either it is refused, or it resolves to the harmless read — never the smuggled call.
    let value = null;
    try { value = (await run(code)).value; } catch { value = "refused"; }
    assert.ok(value === "refused" || String(value).startsWith("VALUE("), `unexpected: ${value}`);
    assert.ok(!ML_CALLS.some(([m]) => m === "pythonExec"), "pythonExec was never reached");
});

// ---- EVERY SURVEY HALTS -----------------------------------------------------------------------------------------
//
// Two different properties, kept apart on purpose:
//
//   A. HALTING BY CONSTRUCTION — a property of the LANGUAGE. No script in the dialect can express an infinite
//      loop: a loop's trip count is fixed when it starts (a collection cannot change while it is being iterated),
//      and no function can be entered while it is already running (call depth is bounded by the source).
//   B. BOUNDED COST — a resource POLICY. A script that halts can still take a very long time (loops nested over
//      large collections, doubling an array forty times). A deterministic step budget and size caps send those to
//      the human gate instead of freezing the page's main thread.
//
// Each case runs in a WORKER with a timeout: the interpreter is synchronous between awaits, so a regression here
// is an infinite loop, and on the main thread it would hang the whole runner instead of failing one test.
import { Worker } from "node:worker_threads";
import { watchdogMs, assertNotHung } from "./fixtures/hang-watchdog.mjs";
const RO_URL = new URL("../src/readonly-exec.ts", import.meta.url).href;
// A worker does not inherit the runner's tsx hooks (Node's own type stripping takes the import instead, and it
// rejects the interpreter's parameter properties), so the worker registers tsx itself before importing.
const TSX_API = import.meta.resolve("tsx/esm/api");
// And tsx's CommonJS hooks: on Node 22 the worker loads the interpreter as CommonJS, where its one import
// (`./table-brand`, extensionless) resolves only through them — ESM hooks alone passed on 24+ and failed on 22.
const TSX_CJS_API = import.meta.resolve("tsx/cjs/api");
// The cost tests run at a SMALL budget: the mechanism is identical at any size, and at the real one every
// over-budget case spends a second proving it. One test below keeps the real budget.
const TEST_BUDGET = 200_000;
// ONE worker, reused: starting one costs ~150 ms, and there are dozens of cases. Only a case that HANGS costs a
// fresh one, because the only way to stop a synchronous loop is to terminate the thread running it.
let worker = null, nextId = 0;
const pending = new Map();
function ensureWorker() {
    if (worker) return worker;
    worker = new Worker(`
        const { parentPort, workerData } = require("node:worker_threads");
        const ready = import(workerData.tsxCjs).then((cjs) => { cjs.register(); return import(workerData.tsx); })
            .then((tsx) => { tsx.register(); return import(workerData.url); });
        parentPort.on("message", ({ id, src, stepBudget }) => ready
            .then(({ evalReadonly }) => evalReadonly(src, { defaultView: null }, undefined, undefined, { stepBudget: stepBudget ?? undefined }))
            .then((r) => parentPort.postMessage({ id, value: r.value }),
                  (e) => parentPort.postMessage({ id, threw: e.constructor.name, message: e.message })));`,
        { eval: true, workerData: { url: RO_URL, tsx: TSX_API, tsxCjs: TSX_CJS_API } });
    worker.on("message", ({ id, ...r }) => { pending.get(id)?.(r); pending.delete(id); });
    worker.on("error", (e) => { for (const done of pending.values()) done({ threw: "WorkerError", message: String(e) }); pending.clear(); worker = null; });
    return worker;
}
// Terminated explicitly: its message listener keeps the port referenced, so an unref'd worker still holds the
// file's process open after the last test.
after(() => worker?.terminate());
function inWorker(src, stepBudget = TEST_BUDGET) {
    return new Promise((resolve) => {
        const id = nextId++, w = ensureWorker();
        const timer = setTimeout(() => { pending.delete(id); w.terminate(); if (worker === w) worker = null; resolve({ hung: true }); }, watchdogMs(stepBudget));
        pending.set(id, (r) => { clearTimeout(timer); resolve(r); });
        w.postMessage({ id, src, stepBudget });
    });
}
/** The survey must END, and end OUT of dialect (→ the human gate), not with a value and not with a runtime error. */
async function fallsBack(src, why, stepBudget) {
    const r = await inWorker(src, stepBudget);
    assertNotHung(r, why, stepBudget ?? TEST_BUDGET);
    // Ends WITHOUT a value: a refusal falls back to approval, a budget trip (ResourceStop) is the model's to read.
    assert.ok(r.threw === "NotInDialect" || r.threw === "Denied" || r.threw === "ResourceStop", `${why}: expected a fall-back to approval or a budget stop, got ${JSON.stringify(r)}`);
    return r;
}
/** Asserts a halting vector in the worker: refused (fell back to approval) or ended with its value. */
async function checkHalting(v) {
    if (v.expect === "refused") return fallsBack(v.js, v.name, v.budget);
    const r = await inWorker(v.js, v.budget);
    assert.deepEqual(r, { value: v.expect.value }, v.js);
    return r;
}

test("ADVERSARIAL (halting): a loop cannot grow the collection it is iterating", async () => {
    // Every one of these ran forever before: the iteration re-reads the collection each step and the body keeps
    // adding to it. Possible since script-created containers became mutable (push/add/set on your own array).
    for (const v of lifted("halting", "a loop cannot grow the collection it is iterating")) {
        const r = await checkHalting(v);
        assert.match(r.message, /while it is being iterated/, `${v.name}: says why`);
    }
});

test("ADVERSARIAL (halting): recursion is bounded, however a function reaches itself", async () => {
    // Recursion is allowed the way `ml.range` allows a loop: bounded. Depth is capped (MAX_CALL_DEPTH), so a call
    // tree is finite; the step budget bounds how BIG that finite tree may get. Every one of these ran forever, or
    // stopped only when the JS stack overflowed — a RangeError a dialect `try` could have caught and retried.
    const WHY = {
        "unbounded linear recursion": /nested too deep for the read-only dialect \(at most 256 calls/,
        "branching recursion through its own name": /^(Error: )?Stopped: the script /,
        "fresh closures of one arrow (the Y-combinator shape)": /^(Error: )?Stopped: the script /,
        "branching recursion through a host callback": /^(Error: )?Stopped: the script /,
        "recursion through an object property": /method 'f' not allowed/,   // not even reachable: calling a function stored on an object is outside the dialect
        "a runaway recursion inside try/catch": /nested too deep for the read-only dialect \(at most 256 calls/,
    };
    for (const v of lifted("halting", "recursion is bounded")) {
        const r = await checkHalting(v);
        assert.match(r.message, WHY[v.name], `${v.name}: says why`);
    }
});

test("ADVERSARIAL (halting): the host's stack running out is the depth stop the model reads, and no `try` sees it", async () => {
    // MAX_CALL_DEPTH is not always below the host overflow: a call whose body nests its expressions costs more frames
    // (measured: about 70 such calls on Node's default stack, 28 at --stack-size=400). Caught, the overflow let a script
    // carry on past a bound set by the engine. Where it trips varies with the stack; the outcome class does not.
    const deep = "const f = (n) => n === 0 ? 0 : (1 + (2 * (3 + (4 - (5 + [{ a: [f(n - 1)] }][0].a[0]))))); f(200);";
    for (const js of [`let o = ""; try { ${deep} } catch (e) { o = "caught: " + e.message } o`,
        // a `finally` that would loop on until the budget is not run: the stop is `depth`, not `steps`
        `let o = ""; try { ${deep} } catch (e) { o = "caught" } finally { let k = 0; while (k >= 0) { k++ } } o`,
        `let o = ""; try { [1].map(() => { try { ${deep} } catch (e) { o = "inner" } }) } catch (e) { o = "outer" } o`]) {
        await assert.rejects(run(js), (e) => e instanceof ResourceStop && e.kind === "depth" && !(e instanceof NotInDialect) && !(e instanceof Denied)
            && /^Stopped: the script's own functions nested too deep for the read-only dialect/.test(e.message), js.slice(-60));
    }
});

test("an ordinary RangeError is still the script's own error, and its `catch` gets it", async () => {
    const r = await run('let o = ""; try { (1).toFixed(200) } catch (e) { o = e.name } o');
    assert.equal(r.value, "RangeError");
});

test("recursion inside the bounds works: a tree walk and a deep chain", async () => {
    // Walking a nested structure is what recursion is FOR in a read-only survey.
    for (const v of lifted("halting", "recursion inside the bounds works")) await checkHalting(v);
    // Just under the cap, by both routes (the last two), must not trip the JS stack first.
});

test("halting rules leave the ordinary shapes alone", async () => {
    // Filling a DIFFERENT container while iterating is the accumulator idiom; once the loop is over, however it ended, the
    // collection is writable again; reading it while iterating is fine, and so is nesting two loops over it; and the
    // same function called again once it has RETURNED is not recursion.
    // Array methods fix their length when they start, so a callback that pushes to its own array still halts —
    // but it is changing the collection being iterated, which the rule refuses rather than special-cases (the one
    // refused vector of the group). That one must be refused as Denied specifically, which a vector cannot say.
    for (const v of lifted("halting", "halting rules leave the ordinary shapes alone")) {
        const r = await checkHalting(v);
        if (v.name === "a callback mutating its own array") assert.equal(r.threw, "Denied", `${v.name}: ${JSON.stringify(r)}`);
    }
});

test("ADVERSARIAL (cost): a survey that halts but would take too long goes to the human", async () => {
    for (const v of lifted("halting", "a survey that halts but would take too long")) await checkHalting(v);
});

test("ADVERSARIAL (cost): a try/catch cannot swallow the budget, at the REAL budget", async () => {
    // The real STEP_BUDGET, once: proves the shipped number stops a runaway in bounded time, not just a test-sized one.
    const [v] = lifted("halting", "a try/catch cannot swallow the budget at the real budget");
    assert.equal(v.budget, STEP_BUDGET, "the vector carries the shipped budget");
    const r = await checkHalting(v);
    assert.equal(r.threw, "ResourceStop", "a trip is its own error, not a refusal that asks");
    assert.match(r.message, new RegExp(`^Stopped: the script used its whole step budget \\(${STEP_BUDGET.toLocaleString("en-US")} steps\\)`));
});

test("the budget leaves room for a realistic survey of a large page", async () => {
    const rows = Array.from({ length: 20000 }, (_, i) => `<tr class="${i % 3 ? "a" : "b"}"><td>${i}</td><td>name ${i}</td></tr>`).join("");
    const doc = new JSDOM(`<table>${rows}</table>`).window.document;
    const r = await evalReadonly("Array.from(document.querySelectorAll('tr')).filter(r => r.className === 'a')"
        + ".map(r => ({ id: r.cells[0].textContent, name: r.cells[1].textContent.trim().toUpperCase() })).length", doc);
    assert.equal(r.value, 13333);
});

test("a survey that falls out of dialect leaves the answer set as it found it", async () => {
    // The interpreter's contract is that a failed attempt does nothing observable, which is what makes TRYING it
    // safe. `ml.answer` is the one mutating facade, so an add before the fall-back would outlive it: the human is
    // then asked to approve a script whose earlier half has already changed the run's answer.
    const [v] = lifted("failure", "a survey that falls out of dialect leaves the answer set as it found it");
    const set = new AnswerSet();
    const answer = makeAnswerFacade(set), opts = { checkpoint: () => set.checkpoint() };
    await evalReadonly(v.pre.js, world(), ML, answer, opts);
    const before = set.dump();
    assert.deepEqual(before.map((d) => d.preview), ["kept"], "the pre program made the state to roll back to");
    await assert.rejects(evalReadonly(v.js, world(), ML, answer, opts), outOfDialect);
    assert.deepEqual(set.dump(), before, "the refusal left the answer set as it found it");
    // And a survey that SUCCEEDS keeps its changes.
    await evalReadonly("ml.answer.add('added')", world(), ML, makeAnswerFacade(set), { checkpoint: () => set.checkpoint() });
    assert.deepEqual(set.dump().map((d) => d.preview), ["kept", "added"]);
});

test("ADVERSARIAL (cost): a regex that could backtrack without end is refused before it runs", async () => {
    // One host call, no match timeout in V8, and exponential in the input: `/^(a+)+$/` on forty a's and a `!`
    // ran for hours. Checked on the pattern, so it never starts.
    for (const v of lifted("halting", "a regex that could backtrack without end")) {
        const r = await checkHalting(v);
        assert.match(r.message, /backtrack/, `${v.name}: says why`);
    }
});

test("ordinary regexes still run", async () => {
    for (const v of lifted("halting", "ordinary regexes still run")) await checkHalting(v);
});

// --- Dereferenced TABLES ------------------------------------------------------------------------------------
//
// A pointer to a table resolves to a TableLike — plain arrays, strings and numbers — and the dialect can
// already traverse those. So this adds NO construct and no allowed method; it is the CONTRACT re-check
// AGENTS.md asks for when a new kind of value starts flowing through an existing surface. The questions are
// the usual three: does the intended use work, can the new value reach anything it shouldn't, and can it be
// used to run forever or to mutate something that is not the script's own.
const TABLE = {
    columns: ["id", "name", "qty"],
    rows: [[1, "Ada", 3], [2, "Bob", 10], [3, "Cy", 7]],
    shape: [3, 3],
    dtypes: { id: "int64", name: "object", qty: "int64" },
};
// An ml whose dereference resolves to a TABLE pointer, as the real one does for a fetched CSV / a DataFrame.
const tableMl = () => ({
    ...ML,
    dereference: async (ref) => ({ text: "id,name,qty\n1,Ada,3", type: "table", id: "a1b2c3d", tool: "fetch_url", step: 1, table: TABLE }),
});
const runTable = (js) => evalReadonly(expandPointers(js).code, world(), tableMl());

test("a table pointer needs no `await` in the dialect — the evaluator awaits host reads itself", async () => {
    // In an approved FULL exec (real JS) `ml.dereference` returns a promise and the model must await it. In
    // THIS dialect the mediated evaluator awaits a host call's result before the value is ever used, so the
    // bare form is the idiom. Both are pinned here because both are written, and neither may start failing.
    assert.deepEqual((await runTable(`return @tool:a1b2c3d.table.shape`)).value, [3, 3]);
    assert.deepEqual((await runTable(`return (await @tool:a1b2c3d).table.shape`)).value, [3, 3]);
    assert.deepEqual((await runTable(`const t = @tool:a1b2c3d; return t.table.columns`)).value, ["id", "name", "qty"]);
});

test("a dereferenced table is READABLE as pandas: shape, columns, dtypes, rows", async () => {
    assert.deepEqual((await runTable(`return @tool:a1b2c3d.table.shape`)).value, [3, 3]);
    assert.deepEqual((await runTable(`return @tool:a1b2c3d.table.columns`)).value, ["id", "name", "qty"]);
    assert.equal((await runTable(`return @tool:a1b2c3d.table.dtypes.qty`)).value, "int64");
    assert.equal((await runTable(`return @tool:a1b2c3d.table.rows.length`)).value, 3);
});

test("a dereferenced table is COMPUTABLE — the survey a model actually writes over one", async () => {
    // Pick a column by name, filter on it, project another. This is the whole point: the model reads its own
    // earlier fetch as DATA instead of re-reading it as text.
    const js = `const t = @tool:a1b2c3d.table;
                const q = t.columns.indexOf("qty");
                return t.rows.filter(r => r[q] > 5).map(r => r[t.columns.indexOf("name")]);`;
    assert.deepEqual((await runTable(js)).value, ["Bob", "Cy"]);
    // And the aggregate, which is what a "how many / total" question becomes.
    assert.equal((await runTable(`const t = @tool:a1b2c3d.table; return t.rows.reduce((a, r) => a + r[2], 0)`)).value, 20);
});

test("ADVERSARIAL: a table is data — it is no route to the realm and no lever on the page", async () => {
    // The standard walks, from the table and from the rows/cells inside it.
    await assert.rejects(runTable(`return @tool:a1b2c3d.table.constructor`), outOfDialect);
    await assert.rejects(runTable(`return @tool:a1b2c3d.table.rows.constructor("return globalThis")()`), outOfDialect);
    await assert.rejects(runTable(`return @tool:a1b2c3d.table.__proto__`), outOfDialect);
    await assert.rejects(runTable(`return @tool:a1b2c3d.table.rows[0].constructor.constructor("return 1")()`), outOfDialect);
    await assert.rejects(runTable(`return @tool:a1b2c3d.table.dtypes.__proto__`), outOfDialect);
});

test("ADVERSARIAL: the run's OWN captured table can't be rewritten through the pointer", async () => {
    // The table belongs to the pointer store, not to the script — so the in-place builders the dialect allows
    // on script-local arrays must NOT apply to it. Otherwise a survey could quietly edit the evidence a later
    // step (or the export) reads back.
    for (const js of [
        `@tool:a1b2c3d.table.rows.push([4, "Zed", 99])`,
        `@tool:a1b2c3d.table.rows[0][1] = "EDITED"`,
        `@tool:a1b2c3d.table.columns[0] = "EDITED"`,
        `@tool:a1b2c3d.table.shape = [999, 999]`,
        `delete @tool:a1b2c3d.table.dtypes.qty`,
        `@tool:a1b2c3d.table.rows.sort()`,
    ]) {
        await assert.rejects(runTable(`return ${js}`), outOfDialect, js);
    }
    // The fixture is untouched by every one of those attempts.
    assert.deepEqual(TABLE.rows, [[1, "Ada", 3], [2, "Bob", 10], [3, "Cy", 7]]);
    assert.deepEqual(TABLE.shape, [3, 3]);
});

test("HALTING: work over a table is bounded by the table, and copies of it are script-local", async () => {
    // Every traversal is over a FIXED number of rows fixed before the loop starts, and nothing the dialect
    // offers can grow the pointer's array mid-iteration (the previous test proves it cannot be mutated at
    // all). A copy the script makes is its own, and mutating THAT is fine — the ownership rule, unchanged.
    const js = `const t = @tool:a1b2c3d.table;
                const mine = t.rows.slice();
                mine.push([4, "Zed", 1]);
                const seen = [];
                for (const r of t.rows) seen.push(r[0]);
                return [mine.length, seen.length, t.rows.length];`;
    assert.deepEqual((await runTable(js)).value, [4, 3, 3], "the copy grew; the pointer's table did not");
});

// --- The SCOPED method gate --------------------------------------------------------------------------------
//
// The allowlist used to be one flat set of NAMES, allowed on every receiver in scope. These are the cases that
// makes wrong: a name that is harmless on one kind of object and EFFECTFUL on another. `select` is the one
// that forced the change — on a table it picks columns, on an `<input>` it changes the page's selection — so
// the gate now asks what the receiver IS before deciding.

const kindWorld = () => {
    const doc = world();
    doc.body.innerHTML = `<input id="i" value="hello"><div id="d">text</div>`;
    return doc;
};

test("a name is judged against its RECEIVER — `select` on an input is not `select` on a table", async () => {
    const doc = kindWorld();
    // The motivating case. `input.select()` mutates the page's text selection; it must never become callable
    // because some other kind of object wants a method with that name.
    await assert.rejects(run(`document.querySelector("#i").select()`, doc), refused);
    // And the reverse leak: DOM query methods are not callable on values that merely happen to be in scope.
    await assert.rejects(run(`"a string".querySelector("div")`, doc), refused);
    await assert.rejects(run(`[1,2,3].getAttribute("id")`, doc), refused);
    await assert.rejects(run(`({}).closest("div")`, doc), refused);
});

test("each kind keeps the methods that are actually ITS methods", async () => {
    const doc = kindWorld();
    assert.equal((await run(`return document.querySelector("#d").getAttribute("id")`, doc)).value, "d");
    assert.deepEqual((await run(`return [3,1,2].slice().sort()`, doc)).value, [1, 2, 3]);
    assert.equal((await run(`return "a,b".split(",")[1]`, doc)).value, "b");
    assert.equal((await run(`return new Set([1,1,2]).has(2)`, doc)).value, true);
    assert.equal((await run(`return new Map([["a",1]]).get("a")`, doc)).value, 1);
    assert.equal((await run(`return Math.max(1,9,3)`, doc)).value, 9);
    assert.equal((await run(`return JSON.parse('{"a":2}').a`, doc)).value, 2);
    assert.equal((await run(`return Object.keys({a:1,b:2}).length`, doc)).value, 2);
    assert.equal((await run(`return /(\\d+)/.exec("x42")[1]`, doc)).value, "42");
});

test("MISSING is not the same refusal as REFUSED — only one of them is worth a human's attention", async () => {
    const doc = kindWorld();
    // A method the receiver HAS but the dialect withholds is a real capability: a person can meaningfully
    // approve it, so it escalates.
    await assert.rejects(run(`document.querySelector("#i").select()`, doc), outOfDialect);
    await assert.rejects(run(`document.querySelector("#d").click()`, doc), outOfDialect);
    // A method that does not exist cannot be fixed by ANY approval — the approved run throws the same error a
    // moment later, having spent the interrupt on a typo. It fails here instead, as the runtime error it is,
    // which the model can read and correct on its own.
    await assert.rejects(run(`[1,2,3].frobnicate()`, doc), (e) => e instanceof TypeError && !outOfDialect(e));
    await assert.rejects(run(`"str".groupby()`, doc), (e) => e instanceof TypeError && !outOfDialect(e));
    await assert.rejects(run(`document.querySelector("#nope").getAttribute("id")`, doc),
        (e) => e instanceof TypeError && /null/.test(e.message));
});

test("an unrecognised receiver gets NOTHING — the default is deny, never a fallback", async () => {
    const doc = kindWorld();
    // A Date exposes its reads and formatting, and a name not on that list (a setter) is refused rather than falling
    // through to some shared list.
    await assert.rejects(run(`new Date().setFullYear(2000)`, doc), refused);
    // A plain object has no methods of its own at all.
    await assert.rejects(run(`({a:1}).hasOwnProperty("a")`, doc), refused);
});

test("the ml and answer facades still answer by IDENTITY, and absence there still escalates", async () => {
    // These are the two lists that were already scoped before this refactor. On a curated facade a MISSING
    // name is a deliberate withholding — the real `window.ml` has `setModel` — so it must keep escalating
    // rather than being reported as a typo.
    await assert.rejects(run(`return ml.setModel("m")`), outOfDialect);
    await assert.rejects(run(`return ml.chat("hi")`), outOfDialect);
    await assert.rejects(runAns(`ml.answer.frobnicate()`), outOfDialect);
});

test("a runtime throw reports the LINE it happened on — an interpreter has no stack to read one from", async () => {
    // The model is retrying this code, and "line 4" is the difference between a targeted fix and a rewrite.
    // It used to come free: a throwing survey escalated, and the approved path read the line off a real
    // JavaScript stack. Now the throw is answered here, so the line has to be carried here — and a stack
    // would be the INTERPRETER's, not the script's.
    const js = [
        `const rows = [1, 2, 3];`,
        `const doubled = rows.map(n => n * 2);`,
        `const oops = doubled.frobnicate();`,
        `return oops;`,
    ].join("\n");
    await assert.rejects(run(js), (e) => e.mlLine === 3, "the line of the statement that threw");
    // A REFUSAL carries none: it is about the script's shape, it escalates to a human, and a line number
    // there would be answering a question nobody asked.
    await assert.rejects(run(`for (const k in {}) {}`), (e) => outOfDialect(e) && e.mlLine === undefined);
    await assert.rejects(run(`while (true) {}`), (e) => e instanceof ResourceStop && e.mlLine === undefined, "nor does a loop stopped when parsed");
});

test("on a LONG line, a runtime throw also carries the piece of the line it came out of", async () => {
    // Observed (prompt-budget-cuts, MiniMax M3, 2026-11-12): the whole script on one line, so "(line 1)" said nothing.
    // A column would not help a model, which reads tokens; the code around the spot does. Two calls on the line, and
    // only the second fails, so the marker must sit on that one. (An unbound name is a refusal here, not a throw, and
    // a member read of nothing is `undefined`; what throws at run time is a call.)
    const pad = "const pad = 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'; ";
    await assert.rejects(run(pad + "const o = { g: 1 }; const a = JSON.stringify(1); const b = o.g(2); return [a, b, pad.length, pad.slice(1)];"), (e) => {
        assert.equal(e.mlLine, 1);
        assert.match(e.mlExcerpt, /const b = o\.g▶\(2\)/, "the marker at the call that failed, not the one before it");
        assert.match(e.mlExcerpt, /^….*…$/, "cut on both sides, and says so");
        return true;
    });
    // A host method that throws points at its call too.
    await assert.rejects(run(pad + "return JSON.parse('{bad');"), (e) => /JSON\.parse▶\('\{bad'\)/.test(e.mlExcerpt));
    // A short line needs nothing past its number.
    await assert.rejects(run("const o = { g: 1 };\nreturn o.g(2);"), (e) => e.mlLine === 2 && e.mlExcerpt === undefined);
});

test("a throw the script CAUGHT is not where a later failure happened", async () => {
    const pad = "const pad = 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'; ";
    const js = pad + "let a = 0; try { a = JSON.parse('{bad'); } catch (err) { a = 1; } const o = { g: 1 }; return o.g(a);";
    await assert.rejects(run(js), (e) => {
        assert.match(e.mlExcerpt, /o\.g▶\(a\)/, "the uncaught failure, not the caught JSON.parse");
        return true;
    });
});

test("a throw from a finally is placed where the finally threw, not where the throw it was holding came from", async () => {
    const pad = "const pad = 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'; ";
    const o = "const o = { g: 1, h: 2 }; ";
    // Holding an uncaught throw, with no catch, and with a catch that threw again: each finalizer throw is its own.
    for (const tail of ["try { JSON.parse('{bad'); } finally { o.h(1); }", "try { o.g(1); } catch (err) { JSON.parse('{bad'); } finally { o.h(1); }"]) {
        await assert.rejects(run(pad + o + tail), (e) => {
            assert.match(e.mlExcerpt, /o\.h▶\(1\)/, `${tail}: ${e.mlExcerpt}`);
            return true;
        });
    }
    // A finalizer that finishes leaves the held throw where it was.
    await assert.rejects(run(pad + o + "try { o.g(1); } finally { const k = 1; }"), (e) => /o\.g▶\(1\)/.test(e.mlExcerpt));
});

// --- the TABLE FACADE kind ----------------------------------------------------------------------------------
//
// A real run hands the dialect a table as a FACADE (`asTable`, table-data.ts): the data plus col / select /
// records / head, branded so the dialect recognises it by identity. That is a new receiver kind with four new
// methods, so it gets the full AGENTS.md treatment: the intended use, the escapes, the halting/cost argument,
// and what a failed script leaves behind.
import { asTable, NotATable } from "../src/table/table-data.ts";

const FACADE_DATA = () => ({
    columns: ["id", "name", "qty"],
    rows: [[1, "Ada", 3], [2, "Bob", 10], [3, "Cy", 7]],
    shape: [3, 3],
    dtypes: { id: "int64", name: "str", qty: "int64" },
});
/** A run's pointer, resolving to a facade over `data` (the real DerefText wraps its table the same way). */
const facadeRun = (js, data = FACADE_DATA(), doc = world()) => evalReadonly(expandPointers(js).code, doc, {
    ...ML,
    dereference: async () => ({ text: "id,name,qty", type: "table", id: "a1b2c3d", tool: "fetch_url", step: 1, table: asTable(data) }),
});

test("table facade: the four operations work in the dialect, and their results are the script's to use", async () => {
    assert.deepEqual((await facadeRun(`return @tool:a1b2c3d.table.col("qty")`)).value, [3, 10, 7]);
    assert.deepEqual((await facadeRun(`return @tool:a1b2c3d.table.select(["name"]).rows`)).value, [["Ada"], ["Bob"], ["Cy"]]);
    assert.deepEqual((await facadeRun(`return @tool:a1b2c3d.table.records()[1]`)).value, { id: 2, name: "Bob", qty: 10 });
    assert.deepEqual((await facadeRun(`return @tool:a1b2c3d.table.head(2).shape`)).value, [2, 3]);
    // A fresh array from `col` is script-local, so sorting it is fine — it is not the table's.
    assert.deepEqual((await facadeRun(`const q = @tool:a1b2c3d.table.col("qty"); q.sort((a, b) => a - b); return q`)).value, [3, 7, 10]);
    assert.equal((await facadeRun(`return @tool:a1b2c3d.table.records().filter(r => r.qty > 5).length`)).value, 2);
});

test("table facade: a pandas reach is a RUNTIME error the model reads — not an escalation to a human", async () => {
    // Approving the survey cannot make `t.revenue` exist, so a prompt would be spent on a typo.
    await assert.rejects(facadeRun(`return @tool:a1b2c3d.table.qty`), (e) => e instanceof NotATable && !outOfDialect(e) && /t\.col\("qty"\)/.test(e.message));
    await assert.rejects(facadeRun(`return @tool:a1b2c3d.table.groupby("name")`), (e) => !outOfDialect(e));
    // And it is catchable in-dialect, like any runtime error.
    assert.equal((await facadeRun(`try { @tool:a1b2c3d.table.qty } catch (e) { return "caught" }`)).value, "caught");
});

test("ADVERSARIAL (table facade): the kind cannot be FORGED — a lookalike gets no table methods", async () => {
    // A page cannot mint the brand. An object with the right shape and the right method names is still an
    // object, and on an `<input>` `select` stays the page-mutating method it is.
    const doc = kindWorld();
    await assert.rejects(run(`const fake = { columns: [], rows: [], shape: [0, 0], dtypes: {}, select() { return 1 } }; return fake.select(["a"])`, doc), refused);
    await assert.rejects(run(`return document.querySelector("#i").select(["id"])`, doc), outOfDialect);
    // Spreading a facade copies its DATA and its methods into a plain object — which is not branded.
    await assert.rejects(facadeRun(`const copy = { ...@tool:a1b2c3d.table }; return copy.records()`), refused);
});

test("ADVERSARIAL (table facade): its methods and results lead nowhere — no realm, no method extraction", async () => {
    for (const js of [
        `return @tool:a1b2c3d.table.constructor`,
        `return @tool:a1b2c3d.table.__proto__`,
        `return @tool:a1b2c3d.table.col.constructor("return globalThis")()`,
        `return @tool:a1b2c3d.table.col.call(document, "x")`,
        `return @tool:a1b2c3d.table.select.apply(document.querySelector("#i"), [[]])`,
        `return @tool:a1b2c3d.table.head(1).constructor`,
        `return @tool:a1b2c3d.table.records()[0].constructor.constructor("return 1")()`,
        `return Object.getPrototypeOf(@tool:a1b2c3d.table)`,
    ]) await assert.rejects(facadeRun(js, FACADE_DATA(), kindWorld()), refused, js);
    // A method pulled off the facade is the inert sentinel: calling it through a local is not a call on a table,
    // and neither is handing it to something that would call it.
    await assert.rejects(facadeRun(`const f = @tool:a1b2c3d.table.col; return f("qty")`), outOfDialect);
    await assert.rejects(facadeRun(`const { records } = @tool:a1b2c3d.table; return records()`), outOfDialect);
    await assert.rejects(facadeRun(`return [["qty"]].map(@tool:a1b2c3d.table.select)`), refused);
});

test("ADVERSARIAL (table facade): nothing a survey does changes the table a later step reads", async () => {
    const data = FACADE_DATA();
    for (const js of [
        `@tool:a1b2c3d.table.rows.push([4, "Zed", 99])`,
        `@tool:a1b2c3d.table.columns.push("x")`,
        `@tool:a1b2c3d.table.head(2).columns.push("x")`,
        `@tool:a1b2c3d.table.head(2).rows[0][1] = "EDITED"`,
        `@tool:a1b2c3d.table.select(["name"]).columns[0] = "EDITED"`,
        `@tool:a1b2c3d.table.rows = []`,
        `@tool:a1b2c3d.table.head(1).rows = []`,
        `delete @tool:a1b2c3d.table.head(1).rows`,
        `Object.assign(@tool:a1b2c3d.table.head(1), { rows: [] })`,
        `@tool:a1b2c3d.table.dtypes.qty = "str"`,
    ]) await facadeRun(`${js}; return 1`, data).catch(() => { /* refused or thrown — either way it must not have landed */ });
    assert.deepEqual(data, FACADE_DATA(), "the source table is exactly as it was");
});

test("HALTING (table facade): one call's work is checked BEFORE it runs, and refused when too large", async () => {
    // records() and select() build rows × width in a single host call, which no step budget can see into. A
    // wide table past the collection cap is refused up front (→ approval), not built.
    const rows = Array.from({ length: 1_100 }, (_, i) => Array.from({ length: 1_000 }, (_, j) => i + j));
    const columns = Array.from({ length: 1_000 }, (_, j) => `c${j}`);
    const wide = { columns, rows, shape: [1_100, 1_000], dtypes: Object.fromEntries(columns.map((c) => [c, "int64"])) };
    for (const js of [
        `return @tool:a1b2c3d.table.records().length`,
        `return @tool:a1b2c3d.table.select(@tool:a1b2c3d.table.columns).shape`,
        `return @tool:a1b2c3d.table.head(2000).shape`,
    ]) {
        const t0 = Date.now();
        await assert.rejects(facadeRun(js, wide), (e) => e instanceof ResourceStop && e.kind === "collection" && /array, set or map of over 1,000,000 elements/.test(e.message), js);
        assert.ok(Date.now() - t0 < 1_000, `${js} was refused before doing the work`);
    }
    // Under the cap the same calls run: the check is about size, not about the method.
    assert.equal((await facadeRun(`return @tool:a1b2c3d.table.head(900).shape[0]`, wide)).value, 900);
    assert.deepEqual((await facadeRun(`return @tool:a1b2c3d.table.select(["c0", "c1"]).shape`, wide)).value, [1_100, 2]);
    // No facade method takes a callback, so none can grow what it walks or recurse — the argument that halting
    // needs is only this size check.
});

test("FAILURE (table facade): a survey that uses the table and then leaves the dialect leaves the table intact", async () => {
    const data = FACADE_DATA();
    await assert.rejects(facadeRun(`const h = @tool:a1b2c3d.table.head(2); const q = @tool:a1b2c3d.table.col("qty"); q.push(1); document.querySelector("#d").click()`, data, kindWorld()), outOfDialect);
    assert.deepEqual(data, FACADE_DATA());
});

test("table facade head(): a prefix shorter than the head asked for still says it is a prefix, and dtypes are the source's", () => {
    const t = asTable({ columns: ["n"], rows: [[1], [2]], shape: [50_000, 1], dtypes: { n: "float64" }, truncated: true });
    const h = t.head(10);
    assert.deepEqual(h.shape, [10, 1]);
    assert.equal(h.truncated, true, "10 rows asked, 2 held: the head is missing rows");
    assert.equal(t.head(2).truncated, undefined, "2 asked, 2 held: a complete head");
    assert.equal(h.dtypes.n, "float64", "not re-measured from the two rows held (which look int64)");
    assert.notStrictEqual(h.columns, t.columns, "a copy, so pushing to it cannot rewrite the source");
    assert.deepEqual(t.head(-3).shape, [0, 1]);
    assert.throws(() => t.select("n"), (e) => e instanceof NotATable && /t\.col\("n"\)/.test(e.message));
});


// --- EXPONENTIATION (`**`) ------------------------------------------------------------------------------------------
// Models write `bytes / 1024 ** 3` constantly, and every one of those surveys fell to the approval gate on the tokenizer.
// A new operator is a dialect extension, so it gets the full treatment: semantics, escapes, halting, failure.

test("`**`: JavaScript's semantics — tighter than `*`, right-associative, parenthesised unary allowed", async () => {
    assert.deepEqual((await run(`return [1024 ** 3, 2 ** 3 ** 2, 2 * 3 ** 2, (-2) ** 2, 2 ** -1, -(2 ** 2), (2 ** 3) ** 2]`)).value,
        [1073741824, 512, 18, 4, 0.5, -4, 64]);
    // The survey that motivated it: bytes to GiB.
    assert.equal((await run(`const gb = b => (Number(b) / 1024 ** 3).toFixed(1); return gb(101972967424)`)).value, "95.0");
});

test("`**`: an unparenthesised unary left operand is refused, as JavaScript refuses it — never silently computed", async () => {
    // Real JS throws a SyntaxError for each: whether `-2 ** 2` means (-2)**2 or -(2**2) is what a reader gets wrong,
    // so the dialect must not pick an answer the approved run would never give.
    for (const js of [`return -2 ** 2`, `return typeof 2 ** 2`, `return !1 ** 2`]) await assert.rejects(run(js), outOfDialect, js);
});

test("ADVERSARIAL `**`: it produces a number from anything and reaches nothing", async () => {
    const doc = kindWorld();
    // A page object as an operand coerces to NaN; the operator hands back a number, never the object or the realm.
    // A page object is not one the script built, so converting it asks (provenance, not inspection).
    await assert.rejects(run(`return document.body ** 2`, doc), outOfDialect);
    assert.ok(Number.isNaN((await run(`return "x" ** 2`, doc)).value));
    for (const js of [
        `return (document.body ** 1).constructor`,
        `return (2 ** 2).constructor.constructor("return globalThis")()`,
        `return document ** window`,
        `return (2 ** 3)["__proto__"]`,
    ]) await assert.rejects(run(js, doc), refused, js);
    // A BigInt operand is refused before the host computes it: its cost grows with the exponent, in one operation.
    const big = { ...ML, info: async () => ({ n: 10n }) };
    await assert.rejects(evalReadonly(`const i = await ml.info(); return i.n ** 2`, world(), big), outOfDialect);
});

test("HALTING `**`: a power is one bounded operation — repeated squaring ends at Infinity, at once", async () => {
    const r = await inWorker(`return [..."abcdefghijklmnopqrst"].reduce((a) => a ** 2, 2) + (10 ** 10 ** 10)`);
    assertNotHung(r, "the survey", TEST_BUDGET);
    assert.equal(r.value, Infinity);
});

// HALTING (local reassignment). The argument the whole dialect rests on is that a loop's trip count is fixed when
// it starts, and the obvious worry about mutable bindings is that they are how you build a `while`. They are not,
// here: the dialect has no `while`, no `do`, and no C-style `for` — `for…of` over an iterable captured at loop
// entry is the only loop form there is (readonly-exec.ts, parseStatement). So the cases below are about the two
// ways a reassignment could still get round that, and about cost rather than termination.
test("HALTING (reassignment): rebinding the loop's collection cannot extend the loop", async () => {
    // The loop holds the iterable it STARTED with, so rebinding the name it came from is invisible to it. Each of
    // these would be an infinite loop if the iteration re-read the binding.
    for (const v of lifted("halting", "rebinding the loop's collection cannot extend the loop")) await checkHalting(v);
    // The last case: MUTATING the collection still cannot, whether it was declared const or let — the hold is on the value.
});

test("HALTING (reassignment): growth through a compound assignment is bounded like any other", async () => {
    // `+=` goes through the same `sized` guard as `+`, or it would be a string-doubling hole with an `=` right
    // beside it that is not. Forty doublings is a terabyte; it must end at the gate, not in the heap.
    // A counter that merely counts is fine, and the step budget is what bounds the loop itself.
    for (const v of lifted("halting", "growth through a compound assignment")) await checkHalting(v);
});

test("HALTING (reassignment): a counter cannot buy extra call depth", async () => {
    // Depth is bounded by the SOURCE (a function cannot be entered while it is already running), and a mutable
    // binding does not change what the source says. Recursion is refused the same way with or without one.
    for (const v of lifted("halting", "a counter cannot buy extra call depth")) await checkHalting(v);
});

test("FAILURE `**`: a survey that computes with it and then leaves the dialect leaves nothing behind", async () => {
    const doc = kindWorld();
    await assert.rejects(run(`const gib = 2 ** 30; const x = [gib]; document.querySelector("#d").click(); return x`, doc), outOfDialect);
});

// --- LOCAL REASSIGNMENT: a binding the script declared is its own, and nothing else is -------------------------------
// The counter idiom (`let n = 0; rows.forEach(r => n += r.x)`) is one a model reaches for constantly, and until now
// one assignment to a `let` sent a whole read-only survey to the human gate. A binding the evaluator created has no
// existence outside it, so writing to one cannot be observed by the page — the same argument that already lets a
// script build an array and push to it. What the extension rests on is that the ENVIRONMENT's names are
// distinguishable from the script's: they live in a frame with a null prototype, and the script gets a frame of its
// own over it. Every refusal below is a different way that distinction could be got around.

test("the counter idiom runs with no approval, in all the shapes a model writes it", async () => {
    assert.equal((await run(`let n = 0; [1, 2, 3].forEach(x => n += x); return n`)).value, 6);
    assert.equal((await run(`let n = 0; for (const x of [1, 2, 3]) n += x; return n`)).value, 6);
    assert.equal((await run(`let n = 0; for (const x of [1, 2, 3]) n++; return n`)).value, 3);
    assert.equal((await run(`let n = 5; n--; return n`)).value, 4);
    assert.equal((await run(`let s = ""; for (const c of "abc") s += c.toUpperCase(); return s`)).value, "ABC");
    assert.equal((await run(`let n = 2; n *= 3; n -= 1; n /= 5; n %= 1; return n`)).value, 0);
});

test("postfix yields the value BEFORE the change, which a desugaring to `n += 1` would get wrong", async () => {
    assert.equal((await run(`let n = 1; const was = n++; return [was, n]`)).value.join(","), "1,2");
    assert.equal((await run(`let n = 1; const now = ++n; return [now, n]`)).value.join(","), "2,2");
    assert.equal((await run(`const o = { c: 1 }; const was = o.c++; return [was, o.c]`)).value.join(","), "1,2");
});

test("the survey that prompted this: a let reassigned inside try/catch", async () => {
    // Every other piece of it was already in the dialect — `try`/`catch`, `ml.ps`, `ml.config`, `ml.schema`, `.map`.
    // One assignment is what sent the whole thing to the gate.
    const { value } = await run(`
        const cfg = await ml.config();
        let ps = [];
        try { ps = await ml.ps(); } catch (e) {}
        return { model: cfg.model, resident: ps.map(m => m.name) }`);
    assert.equal(value.model, "gemma4:31b");
    assert.deepEqual(value.resident, ["gemma4:31b"]);
});

test("an assignment reaches the binding it should, through blocks and arrow frames", async () => {
    // The OUTER binding, not a new one in the block — a frame-walk that stopped at the current frame would
    // silently create a shadow and the survey would read 0 back.
    assert.equal((await run(`let n = 0; if (true) { n = 7; } return n`)).value, 7);
    assert.equal((await run(`let n = 0; const bump = () => { n = 7; }; bump(); return n`)).value, 7);
    // …and a genuine shadow still shadows.
    assert.equal((await run(`let n = 0; if (true) { let n = 7; n = 8; } return n`)).value, 0);
    // An arrow's own parameter is a binding of its own: writing to it must not reach the caller's.
    assert.equal((await run(`let n = 1; const f = (x) => { x = 99; return x; }; const got = f(n); return [got, n]`)).value.join(","), "99,1");
});

// --- ADVERSARIAL: bare-name assignment must not reach the environment -------------------------------------------------

test("ADVERSARIAL: the host's own names cannot be assigned to, by any of the new forms", async () => {
    for (const v of lifted("ownership", "the host's own names cannot be assigned to")) await checkVector(v);
});

test("ADVERSARIAL: assignment never CREATES a binding, so there are no implicit globals", async () => {
    // In real JS (non-strict) `leaked = 1` makes a global. Here nothing is declared, so nothing is written, and
    // the survey falls to the gate rather than inventing a name.
    for (const v of lifted("ownership", "assignment never creates a binding")) await checkVector(v);
});

test("ADVERSARIAL: a const is a const, so the dialect never computes a value real JavaScript would not", async () => {
    for (const v of lifted("ownership", "a const is a const")) await checkVector(v);
    // A `let` loop variable is not a const, and writing to it is a per-iteration binding like any other. An inner
    // `const x` must not freeze an OUTER `let x` that merely shares its name: the set of const names is an own
    // property of its frame, not something read through the prototype chain.
});

test("ADVERSARIAL: shadowing a host name writes to the script's frame, never the environment's", async () => {
    // Allowed — it is just a local binding — and the host's own stays untouched, which is the thing that matters.
    for (const v of lifted("ownership", "shadowing a host name")) await checkVector(v);
});

test("ADVERSARIAL: rebinding cannot launder a host value into a writable target", async () => {
    // `owned` is a property of the VALUE, not of the name holding it, so moving a DOM node into a local changes
    // nothing: the member write still refuses it, and so does ++ on one of its properties.
    for (const v of lifted("ownership", "rebinding cannot launder a host value")) await checkVector(v);
});

test("ADVERSARIAL: the realm is still out of reach through every new form", async () => {
    // (The last two cases pass a method lifted off a host object through a reassignment: it is the inert sentinel, and
    // a copy does not reanimate it, so calling it is still refused.)
    for (const v of lifted("ownership", "the realm is out of reach through every new assignment form")) await checkVector(v);
});

test("ADVERSARIAL: a compound assignment runs through the SAME size guard as the operator it applies", async () => {
    // `+=` that skipped `sized` would be a string-growth hole with an `=` right beside it that is not.
    for (const v of lifted("ownership", "a compound assignment runs through the same size guard")) await checkVector(v);
});

// --- FAILURE: a survey that reassigns and then leaves the dialect leaves nothing behind -------------------------------

test("FAILURE: a counter survey that falls out of dialect afterwards has changed nothing", async () => {
    const [v] = lifted("failure", "a counter survey that falls out of dialect afterwards has changed nothing");
    const set = new AnswerSet();
    await assert.rejects(evalReadonly(v.js, world(), ML, makeAnswerFacade(set), { checkpoint: () => set.checkpoint() }), outOfDialect);
    assert.equal(set.dump().length, 0, "the add before the refusal was rolled back");
});

// --- a refused `in` / `instanceof` is NAMED, wherever it sits ----------------------------------------------------------
test("an `in` is refused with a message that names it, in every position", async () => {
    const sources = [
        `[1].map((c) => "x" in c)`,
        `[1].map((c) => ("x" in c))`,
        `[{}].map((c) => c.a && ("x" in c))`,
        `[{}].map((c) => c.a ? ("x" in c) : false)`,
        `[{ p: [{ r: {} }] }].map((c) => c.p.some((p) => p.op === "w" && "names" in p.r))`,
        `[{ p: [{ r: {} }] }].map((c) => c.p.some((p) => (p.op === "w" && ("names" in p.r))))`,
        `[1].map((c, d = ("x" in c)) => 1)`,
        `[1].map((c) => { return ("x" in c); })`,
        `("x" in {})`,
        `const o = {}; ("x" in o)`,
    ];
    for (const js of sources) {
        await assert.rejects(run(js), (e) => outOfDialect(e) && /'in'/.test(e.message) && !/unexpected token|expected '\)'/.test(e.message) && !/  /.test(e.message), js);
    }
    await assert.rejects(run(`[[]].map((c) => (c instanceof Array))`), (e) => outOfDialect(e) && /'instanceof'/.test(e.message));
});

test("`in` refused changes only the message: lookalikes still run, for…in keeps its own message", async () => {
    assert.deepEqual((await run(`["in", "x"].includes("in")`)).value, true);
    assert.deepEqual((await run(`const index = 1; const inRoot = true; [(index), (inRoot)]`)).value, [1, true]);
    assert.deepEqual((await run(`["a"].map((s) => (s + " in " + s))`)).value, ["a in a"]);
    await assert.rejects(run(`for (const k in {a: 1}) {}`), (e) => outOfDialect(e) && /for…in/.test(e.message));
});

test("nesting deep enough to exhaust the stack is out of the dialect (it asks), never a RangeError the script answers", async () => {
    for (const js of ["(a)=>".repeat(5000) + "1", "(".repeat(20000) + "1" + ")".repeat(20000), "[".repeat(20000) + "]".repeat(20000)])
        await assert.rejects(run(js), (e) => outOfDialect(e) && /nests too deeply/.test(e.message), js.slice(0, 12));
});

// --- STORED tables (POINTER_VALUES slice 7) -------------------------------------------------------------------------
// A facade over a PREVIEW whose whole table is in the value store: `col` / `records` read every row through a reader
// bound to the run, and return promises; `select` and a `head` past the preview are views that read nothing until their
// own `col` / `records` (docs/spec/ML_TABLE.md, "Views of a stored table in JS"). No construct was added, but a new kind
// of value flows through the table surface, so the contract is re-checked: the reads are awaited, their work is sized by
// the table's SHAPE (not the preview in `rows`), their total is bounded, the reader cannot be reached, and a failed
// script leaves nothing behind.
const STORED_PREVIEW = (total) => ({ columns: ["n", "s"], rows: [[0, "a"], [1, "b"]], shape: [total, 2], dtypes: { n: "int64", s: "str" }, truncated: true });
function storedRun(js, { total = 1000, doc = world() } = {}) {
    const calls = [];
    const reader = async (names, plan = {}) => {
        calls.push(plan.limit === undefined ? names : [names, plan]);
        const rows = Math.min(plan.limit ?? total, total);
        return { rowCount: rows, columns: Object.fromEntries(names.map((n) => [n, Array.from({ length: rows }, (_, i) => (n === "n" ? i : `v${i}`))])) };
    };
    const run = evalReadonly(expandPointers(js).code, doc, {
        ...ML,
        dereference: async () => ({ text: "n,s", type: "table", id: "a1b2c3d", tool: "fetch_url", step: 1, table: asTable(STORED_PREVIEW(total), { readColumns: reader }) }),
    });
    return { run, calls };
}

test("stored table: a column read covers EVERY row and is awaited for the survey, with or without `await`", async () => {
    const plain = storedRun(`const t = @tool:a1b2c3d.table; return [t.shape[0], t.rows.length, t.col("n").length, t.col("n")[999]]`);
    assert.deepEqual((await plain.run).value, [1000, 2, 1000, 999], "rows is still the preview; col is the whole column");
    const awaited = storedRun(`const t = @tool:a1b2c3d.table; const x = await t.col("n"); return x.reduce((a, b) => a + b, 0)`);
    assert.equal((await awaited.run).value, 499500);
    const sel = storedRun(`return @tool:a1b2c3d.table.select(["s"]).shape`);
    assert.deepEqual((await sel.run).value, [1000, 1]);
    assert.equal(sel.calls.length, 0, "a select is a view: it reads nothing");
    assert.deepEqual((await storedRun(`return @tool:a1b2c3d.table.records()[999]`).run).value, { n: 999, s: "v999" });
    const head = storedRun(`const t = @tool:a1b2c3d.table; return [t.head(2).shape, t.head(500).shape, t.head(500).rows.length]`);
    assert.deepEqual((await head.run).value, [[2, 2], [500, 2], 2], "a long head is a view over the rows in hand");
    assert.equal(head.calls.length, 0, "neither head reads");
    const view = storedRun(`const v = @tool:a1b2c3d.table.head(500).select(["n"]); return [v.col("n").length, v.records().length, v.shape]`);
    assert.deepEqual((await view.run).value, [500, 500, [500, 1]], "a view's reads stop at its limit, over its columns");
    assert.deepEqual(view.calls, [[["n"], { limit: 500 }], [["n"], { limit: 500 }]], "pushed down: the view's columns and limit");
});

test("ADVERSARIAL (stored table): the reader cannot be reached, extracted or pointed elsewhere", async () => {
    for (const js of [
        `return @tool:a1b2c3d.table.readColumns`,
        `return @tool:a1b2c3d.table.col.call(document, "n")`,
        `return @tool:a1b2c3d.table.col("n").constructor`,
        `return @tool:a1b2c3d.table.col("n").then.constructor("return globalThis")()`,
        `const f = @tool:a1b2c3d.table.col; return f("n")`,
        `return [["n"]].map(@tool:a1b2c3d.table.select)`,
    ]) {
        const { run, calls } = storedRun(js, { doc: kindWorld() });
        await assert.rejects(run, (e) => outOfDialect(e) || e instanceof NotATable || e instanceof TypeError, js);
        assert.ok(calls.length <= 1, `${js}: no read beyond what the script plainly asked for`);
    }
    // Inside a callback there is nowhere to await: the read falls out of dialect instead of leaking a promise into data.
    await assert.rejects(storedRun(`return ["n"].map((c) => @tool:a1b2c3d.table.col(c).length)`).run, outOfDialect);
    // An unknown column fails before any request, with the columns it does have.
    const miss = storedRun(`return @tool:a1b2c3d.table.col("nope")`);
    await assert.rejects(miss.run, (e) => e instanceof NotATable && /No column "nope"\. This table has: n, s/.test(e.message));
    assert.equal(miss.calls.length, 0);
});

test("HALTING (stored table): a read is sized by the table's shape before it is made, and all reads in a script are bounded", async () => {
    // Two rows in hand, two million in the store: a col is a million-plus cells of work in one host call.
    const big = storedRun(`return @tool:a1b2c3d.table.col("n").length`, { total: 2_000_000 });
    await assert.rejects(big.run, (e) => e instanceof ResourceStop && e.kind === "collection");
    assert.equal(big.calls.length, 0, "refused before the request, not after");
    // Each read below is under the cap, but a loop of them is not: the total stops the script (→ approval).
    const loop = storedRun(`const t = @tool:a1b2c3d.table; const counts = []; for (const i of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) counts.push(t.col("n").length); return counts`, { total: 900_000 });
    const t0 = Date.now();
    await assert.rejects(loop.run, (e) => e instanceof ResourceStop && e.kind === "cells" && /cells of stored tables/.test(e.message));
    assert.ok(loop.calls.length <= 6, `stopped after ${loop.calls.length} reads of 900,000 cells, at the 5,000,000 total`);
    assert.ok(Date.now() - t0 < 10_000);
});

test("FAILURE (stored table): a survey that reads a stored column and then leaves the dialect leaves the table as it was", async () => {
    const data = STORED_PREVIEW(1000);
    const calls = [];
    const reader = async (names) => { calls.push(names); return { rowCount: 1000, columns: { n: Array.from({ length: 1000 }, (_, i) => i) } }; };
    const run = evalReadonly(expandPointers(`const x = @tool:a1b2c3d.table.col("n"); x.push(-1); document.querySelector("#d").click()`).code, kindWorld(), {
        ...ML,
        dereference: async () => ({ text: "n,s", type: "table", id: "a1b2c3d", tool: "fetch_url", step: 1, table: asTable(data, { readColumns: reader }) }),
    });
    await assert.rejects(run, outOfDialect);
    assert.deepEqual(data, STORED_PREVIEW(1000), "the preview is untouched; the column the script got was its own copy");
});

// --- ADVERSARIAL: a kind is decided by a BRAND, never by a tag the page sets -------------------------------------------
// `kindOf` and the evaluator's regexp, String-object and iterator checks used to read `Object.prototype.toString`, which a
// page answers through `Symbol.toStringTag` (and which RUNS its getter). Each now borrows an intrinsic that throws on
// anything without the internal slot. Every row asserts two things: the page's own function never runs, and neither does
// its tag getter.

/** A page object claiming `tag`, with `extra` own members that record themselves in `ran`. */
function claimed(tag, extra = {}) {
    const ran = [];
    const o = { get [Symbol.toStringTag]() { ran.push("tag"); return tag; } };
    for (const [k, f] of Object.entries(extra)) o[k] = (...a) => { ran.push(k); return f(...a); };
    return { o, ran };
}
const handed = (o) => ({ models: async () => o });

test("a page object tagged String, RegExp or an iterator is refused every method of that kind, and runs nothing", async () => {
    for (const [tag, js] of [
        ["String", `const o = await ml.models(); return o.toUpperCase()`],
        ["String", `const o = await ml.models(); return o.split("x")`],
        ["RegExp", `const o = await ml.models(); return o.test("x")`],
        ["RegExp", `const o = await ml.models(); return o.exec("x")`],
        ["Array Iterator", `const o = await ml.models(); return o.next()`],
    ]) {
        const { o, ran } = claimed(tag, { toUpperCase: () => "P", split: () => ["P"], test: () => true, exec: () => ["P"], next: () => ({ done: true }) });
        await assert.rejects(run(js, world(), handed(o)), outOfDialect, `${tag}: ${js}`);
        assert.deepEqual(ran, [], `${tag}: ${js} ran ${JSON.stringify(ran)}`);
    }
});

test("a tagged page object is no RegExp to the evaluator: its source and flags never run as a search pattern", async () => {
    const { o, ran } = claimed("RegExp");
    Object.defineProperty(o, "source", { get() { ran.push("source"); return "a"; } });
    Object.defineProperty(o, "flags", { get() { ran.push("flags"); return "g"; } });
    // match: refused outright, nothing runs.
    await assert.rejects(run(`const o = await ml.models(); return "abc".match(o)`, world(), handed(o)), outOfDialect);
    assert.deepEqual(ran, [], "match ran the page's object");
    // replaceAll: its pattern is a converting position (judged like any conversion), and never read as a regexp.
    ran.length = 0;
    await run(`const o = await ml.models(); return "abc".replaceAll(o, "x")`, world(), handed(o)).catch(() => {});
    assert.ok(!ran.includes("source") && !ran.includes("flags"), `replaceAll read the page's regexp fields: ${JSON.stringify(ran)}`);
});

test("a pattern object is not coerced by native replaceAll: its tag getter never runs", async () => {
    const { o, ran } = claimed("RegExp");
    await run(`const o = await ml.models(); return "abc".replaceAll(o, "x")`, world(), handed(o)).catch(() => {});
    assert.deepEqual(ran, []);
});

test("a tagged page object returned by a host call is not drained as an iterator: its own Symbol.iterator never runs", async () => {
    const { o, ran } = claimed("Array Iterator");
    o[Symbol.iterator] = () => { ran.push("iterator"); return [1][Symbol.iterator](); };
    o.next = () => { ran.push("next"); return { done: true }; };
    await run(`const o = await ml.models(); return [o].at(0)`, world(), handed(o));
    assert.deepEqual(ran, [], `the page's iterator was run: ${JSON.stringify(ran)}`);
});

test("a replacer that returns a String-tagged page object is refused, and its toString never runs", async () => {
    const { o, ran } = claimed("String", { toString: () => "P" });
    await assert.rejects(run(`const o = await ml.models(); return "abc".replace("a", () => o)`, world(), handed(o)), outOfDialect);
    assert.deepEqual(ran, []);
});

test("the real thing still passes the brand: a String subclass (its own valueOf unrun), a re-tagged String, a foreign-realm RegExp, a Map iterator", async () => {
    const ran = [];
    class Deref extends String { valueOf() { ran.push("valueOf"); return "PAGE"; } }
    const s = new Deref("a,b");
    assert.deepEqual((await run(`const s = await ml.models(); return s.split(",")`, world(), handed(s))).value, ["a", "b"]);
    assert.deepEqual(ran, [], "a String-shaped object's own valueOf ran");
    const retagged = Object.assign(new String("xy"), { [Symbol.toStringTag]: "Whatever" });
    assert.equal((await run(`const s = await ml.models(); return s.toUpperCase()`, world(), handed(retagged))).value, "XY");
    const foreign = new (new JSDOM("").window.RegExp)("b");
    assert.equal((await run(`const r = await ml.models(); return r.test("abc")`, world(), handed(foreign))).value, true);
    assert.deepEqual((await run(`const m = new Map([["k", 1]]); return m.keys()`)).value, ["k"]);
    assert.deepEqual((await run(`return [5, 6].entries()`)).value, [[0, 5], [1, 6]]);
});

test("RegExp.prototype is no regexp, and a Proxy is no String or RegExp, and the borrowed brands touch none of its traps", async () => {
    const trapped = [];
    const proxy = new Proxy({}, { get(t, k) { trapped.push(String(k)); return undefined; }, getPrototypeOf() { trapped.push("gpo"); return RegExp.prototype; } });
    await assert.rejects(run(`const o = await ml.models(); return o.test("x")`, world(), handed(proxy)), refused);
    await assert.rejects(run(`const o = await ml.models(); return o.test("x")`, world(), handed(RegExp.prototype)), refused);
    assert.ok(!trapped.some((t) => t === "global" || t === "valueOf"), `a borrowed brand touched a trap: ${trapped}`);
});

// --- ADVERSARIAL: `join` (and what is `join` underneath) turns only data into text -------------------------------------------
// The host's `join` coerces each element by running its OWN `toString`/`valueOf`, page code the interpreter cannot see. So an
// array reaching `join`, `toString`, `+` or a template is checked first: primitives and arrays of them pass, anything else
// is `NotInDialect`. Elements are read as own data descriptors (a getter or an inherited index is refused, not run).

test("join refuses an object element, whoever built it, and no function runs", async () => {
    const ran = [];
    const page = { toString() { ran.push("page.toString"); return "P"; }, valueOf() { ran.push("page.valueOf"); return "P"; } };
    for (const js of [
        `const o = await ml.models(); return [o].join("")`,
        `const o = await ml.models(); return [].concat(o).join("-")`,
        `const o = await ml.models(); return [1, [2, [o]]].join(",")`,
        `const o = await ml.models(); return [o].toString()`,
        `const o = await ml.models(); return [o] + ""`,
        "const o = await ml.models(); return `${[o]}`",
        `return [{ toString: () => "x" }].join("")`,
        `return [{ a: 1 }].join("")`,
        `return [new Date(0)].join("")`,
        `const o = await ml.models(); return [o, "a"].sort()`,
        `const o = await ml.models(); return [[o], 1].sort()`,
        `return [[1], () => 2].join("")`,
    ]) {
        await assert.rejects(run(js, world(), handed(page)), outOfDialect, js);
        assert.deepEqual(ran, [], `${js} ran ${JSON.stringify(ran)}`);
    }
});

test("join refuses an element that is a getter or inherited, and runs neither", async () => {
    const ran = [];
    const withGetter = []; Object.defineProperty(withGetter, 0, { get() { ran.push("getter"); return "x"; }, enumerable: true }); withGetter.length = 1;
    const inherits = new Array(1); Object.setPrototypeOf(inherits, Object.assign([], { 0: { toString() { ran.push("inherited"); return "I"; } } }));
    for (const arr of [withGetter, inherits]) {
        await assert.rejects(run(`const a = await ml.models(); return a.join("")`, world(), handed(arr)), outOfDialect);
    }
    assert.deepEqual(ran, [], `page code ran: ${JSON.stringify(ran)}`);
});

test("the controls: joining the page's own strings, numbers, nulls, holes and nested arrays of them still works", async () => {
    assert.equal((await run(`return ["a", 1, null, undefined, true].join("-")`)).value, "a-1---true");
    assert.equal((await run(`return [1, [2, [3, "x"]]].join(",")`)).value, "1,2,3,x");
    assert.equal((await run(`return [1, 2].toString()`)).value, "1,2");
    assert.equal((await run(`return [1, 2] + ""`)).value, "1,2");
    assert.equal((await run("return `${[1, [2]]}`")).value, "1,2");
    assert.equal((await run(`const a = await ml.models(); return a.join("+")`, world(), handed(["x", "y"]))).value, "x+y");
    assert.equal((await run(`const a = await ml.models(); return a.join("-")`, world(), handed([1, , 3]))).value, "1--3", "a real hole is empty text");
    assert.equal((await run(`const a = [1]; a.push(a); return a.join("-")`)).value, "1-", "a cycle prints empty, as join does");
    assert.deepEqual((await run(`return [10, 9, 1, "b", "a"].sort()`)).value, [1, 10, 9, "a", "b"], "a default sort of data is unchanged");
    assert.deepEqual((await run(`return [{ n: 2 }, { n: 1 }].sort((x, y) => x.n - y.n)`)).value, [{ n: 1 }, { n: 2 }], "a sort WITH a comparator never coerces, so objects still sort");
});

test("join's refusal is the SAME gate when the array falls out of dialect afterwards: nothing is left behind", async () => {
    const doc = world();
    const before = doc.body.innerHTML;
    await assert.rejects(run(`const o = await ml.models(); document.body.setAttribute("x", "1"); return [o].join("")`, doc, handed({ toString() { return "P"; } })), outOfDialect);
    assert.equal(doc.body.innerHTML, before);
});

test("join over a large nested array is still bounded before the element check, and finishes", async () => {
    // Halting: the walk is `expands`-bounded first (a shared-part array refuses), then each node is visited once.
    await assert.rejects(run(`let d = [1]; for (const i of Array.from({ length: 40 }, (_, k) => k)) d = [d, d]; return d.join(",")`), ended);
    const t0 = Date.now();
    assert.equal((await run(`return Array.from({ length: 2000 }, (_, k) => k).join(",").length`)).value, 8889);
    assert.ok(Date.now() - t0 < 5000);
});

// --- join's guard, the arguments and branches the first rows did not pin ---------------------------------------------------

test("join's SEPARATOR is data too: an object separator is refused and its own toString never runs", async () => {
    const ran = [];
    const page = { toString() { ran.push("toString"); return "P"; }, valueOf() { ran.push("valueOf"); return "P"; } };
    for (const js of [
        `const o = await ml.models(); return [1, 2].join(o)`,
        `const o = await ml.models(); return [1, 2].join([o])`,
        `return [1, 2].join({ toString: () => "x" })`,
        `return [1, 2].join(() => "x")`,
    ]) {
        await assert.rejects(run(js, world(), handed(page)), outOfDialect, js);
        assert.deepEqual(ran, [], `${js} ran ${JSON.stringify(ran)}`);
    }
    assert.equal((await run(`return [1, 2].join(null)`)).value, "1null2", "a primitive separator (null included) is unchanged");
    assert.equal((await run(`return [1, 2].join(3)`)).value, "132");
});

test("sort(undefined) is a comparator-less sort, and its refusal names sort, not join", async () => {
    const ran = [];
    const page = { toString() { ran.push("toString"); return "P"; } };
    for (const js of [`const o = await ml.models(); return [o, 2].sort(undefined)`, `const o = await ml.models(); return [o, 2].sort()`]) {
        await assert.rejects(run(js, world(), handed(page)), (e) => outOfDialect(e) && /sort/.test(e.message) && !/join would/.test(e.message), js);
    }
    await assert.rejects(run(`const o = await ml.models(); return [o].join("")`, world(), handed(page)), (e) => /which join would/.test(e.message));
    assert.deepEqual(ran, [], `page code ran: ${JSON.stringify(ran)}`);
});

test("the guard's remaining branches: an expanding coercion is still refused, an enormous length is refused unread, a lying length is refused", async () => {
    // `expands` after `joinsData` in a coercion: a part-sharing array of primitives passes the element check once and is then
    // refused by the expansion bound, instead of the host building a 2^40-element string.
    await assert.rejects(run(`let d = [1]; for (const k of Array.from({ length: 40 }, (_, i) => i)) d = [d, d]; return d + ""`), ended);
    await assert.rejects(run("let d = [1]; for (const k of Array.from({ length: 40 }, (_, i) => i)) d = [d, d]; return `${d}`"), ended);
    // joinsData's own cap: refused from the length alone, before one element is read.
    const huge = Array.from({ length: 6 }, () => { const a = []; a.length = 1_000_000; return a; });
    const t0 = Date.now();
    await assert.rejects(run(`const a = await ml.models(); return a + ""`, world(), handed(huge)), (e) => e instanceof ResourceStop && e.kind === "expanded");
    assert.ok(Date.now() - t0 < 2000, "the length was refused without walking it");
    // A length the page reports as something other than a number (a Proxy's descriptor trap) is not trusted.
    const lying = new Proxy([], { getOwnPropertyDescriptor(t, k) { return k === "length" ? { value: "2", writable: true, enumerable: false, configurable: false } : Reflect.getOwnPropertyDescriptor(t, k); } });
    await assert.rejects(run(`const a = await ml.models(); return a.join(",")`, world(), handed(lying)), (e) => outOfDialect(e) && /length is not plain data/.test(e.message));
});

// --- ADVERSARIAL: a host method is handed a FUNCTION only if the script wrote it (or it is one of the engine's own roots) ----
// The host calls its callbacks itself, outside the interpreter, so a function a page handed back as data would run page code
// mid-survey. One predicate at the host-call site (`onlyOurFunctions`); the per-method rows are the red team's.

test("a page function is refused as a callback wherever it sits, whatever it is dressed as, and never runs", async () => {
    const ran = [];
    const mk = {
        plain: () => function (...a) { ran.push("plain"); return 1; },
        // A function that CLAIMS to be an intrinsic by name, and one that wraps one.
        named: () => Object.defineProperty(function (...a) { ran.push("named"); return 1; }, "name", { value: "Number" }),
        bound: () => (function (...a) { ran.push("bound"); return 1; }).bind(null),
        async: () => async function () { ran.push("async"); return 1; },
        proxied: () => new Proxy(function () { ran.push("proxied"); return 1; }, {}),
        arrowOfPage: () => (...a) => { ran.push("arrow"); return 1; },
    };
    for (const [name, make] of Object.entries(mk)) {
        for (const js of [
            `const f = await ml.models(); return [1, 2].map(f)`,
            `const f = await ml.models(); return [2, 1].sort(f)`,
            `const f = await ml.models(); return Array.from([1], f)`,
            `const f = await ml.models(); return [1, 2].reduce((a, b) => a, f)`.replace("(a, b) => a, f", "f"),
            `const f = await ml.models(); return JSON.parse("[1]", f)`,
        ]) {
            await assert.rejects(run(js, world(), handed(make())), (e) => outOfDialect(e) && /function that is not an arrow written in the script/.test(e.message), `${name}: ${js}`);
        }
    }
    assert.deepEqual(ran, [], `page code ran: ${JSON.stringify(ran)}`);
});

test("rebinding a root to a page function does not smuggle it: the bare name is judged by IDENTITY, not by what it is called", async () => {
    const ran = [];
    const f = function () { ran.push("f"); return 1; };
    await assert.rejects(run(`const Number = await ml.models(); return [1, 2].map(Number)`, world(), handed(f)), outOfDialect);
    await assert.rejects(run(`const parseInt = await ml.models(); return ["1"].map(parseInt)`, world(), handed(f)), outOfDialect);
    // A root of ANOTHER realm is not this one's.
    const foreignNumber = new (await import("node:vm")).Script("Number").runInNewContext();
    await assert.rejects(run(`const n = await ml.models(); return [1].map(n)`, world(), handed(foreignNumber)), outOfDialect);
    assert.deepEqual(ran, []);
});

test("the controls: the engine's own roots and the script's own arrows are still callbacks", async () => {
    assert.deepEqual((await run(`return ["1", "2", "x"].map(Number)`)).value, [1, 2, NaN]);
    assert.deepEqual((await run(`return [0, 1, "", "a"].filter(Boolean)`)).value, [1, "a"]);
    assert.deepEqual((await run(`return [1, 2].map(String)`)).value, ["1", "2"]);
    assert.deepEqual((await run(`return ["7", "8"].map(parseFloat)`)).value, [7, 8]);
    assert.deepEqual((await run(`return [3, 1, 2].sort((a, b) => a - b)`)).value, [1, 2, 3]);
    assert.deepEqual((await run(`return Array.from({ length: 3 }, (_, i) => i * 2)`)).value, [0, 2, 4]);
    assert.deepEqual((await run(`return JSON.parse('{"a":1}', (k, v) => v)`)).value, { a: 1 });
    assert.deepEqual((await run(`const m = new Map([["a", 1]]); const out = []; m.forEach((v, k) => out.push(k + v)); return out`)).value, ["a1"]);
});

test("our own bare getComputedStyle is a callback, as getComputedStyle(el) is a call; a member reference stays the inert sentinel", async () => {
    const w = styleWorld();
    const out = (await run(`return [document.querySelector('#x')].map(getComputedStyle).map((s) => s.color)`, w, null)).value;
    assert.equal(out.length, 1);
    // A member reference is passed along inert: the host calling it reaches the sentinel's refusal, never the method.
    await assert.rejects(run(`return [1, -2].map(Math.abs)`), /method reference cannot be called indirectly/);
    assert.deepEqual((await run(`return [1, -2].map((n) => Math.abs(n))`)).value, [1, 2]);
});

test("a COERCING intrinsic as a callback is judged like any coercion: data elements pass, an object element is refused before it runs", async () => {
    const ran = [];
    const o = { valueOf() { ran.push("valueOf"); return 1; }, toString() { ran.push("toString"); return "1"; } };
    for (const cb of ["Number", "String", "parseInt", "parseFloat", "isNaN", "isFinite"]) {
        await assert.rejects(run(`const o = await ml.models(); return [o].map(${cb})`, world(), handed(o)), outOfDialect, cb);
        await assert.rejects(run(`const o = await ml.models(); return [o].filter(${cb})`, world(), handed(o)), outOfDialect, cb);
        await assert.rejects(run(`const o = await ml.models(); return Array.from([o], ${cb})`, world(), handed(o)), outOfDialect, cb);
    }
    // Over something that is not an array the elements cannot be judged: refused.
    await assert.rejects(run(`return Array.from(new Set([1]), Number)`), outOfDialect);
    assert.deepEqual(ran, []);
    // Boolean and Array do not coerce, so an object element is fine.
    assert.deepEqual((await run(`const o = await ml.models(); return [o].filter(Boolean).length`, world(), handed(o))).value, 1);
});

test("a root name rebound to a page function is a VALUE, not the root: neither called by name nor passed as a callback", async () => {
    const ran = [];
    const f = function () { ran.push("f"); return 3; };
    const names = ["String", "Number", "Boolean", "Array", "parseInt", "parseFloat", "isNaN", "isFinite", "getComputedStyle"];
    for (const name of names) {
        for (const decl of ["const", "let", "var"]) {
            await assert.rejects(run(`${decl} ${name} = await ml.models(); return ${name}(1)`, world(), handed(f)), outOfDialect, `${decl} ${name} call`);
            await assert.rejects(run(`${decl} ${name} = await ml.models(); return [1].map(${name})`, world(), handed(f)), outOfDialect, `${decl} ${name} callback`);
        }
        await assert.rejects(run(`const o = await ml.models(); return ((${name}) => ${name}(1))(o)`, world(), handed(f)), outOfDialect, `${name} parameter`);
        await assert.rejects(run(`const o = await ml.models(); { const ${name} = o; return ${name}(1) }`, world(), handed(f)), outOfDialect, `${name} block`);
    }
    // One root under another's name is no root either.
    await assert.rejects(run(`const Number = String; return Number(1)`), outOfDialect);
    assert.deepEqual(ran, []);
});

test("a root name rebound to the script's OWN arrow is that arrow", async () => {
    assert.equal((await run(`const Number = (x) => x * 2; return Number(21)`)).value, 42);
    assert.deepEqual((await run(`const parseInt = (x) => 7; return ["1"].map(parseInt)`)).value, [7]);
    assert.equal((await run(`return Number("5") + parseInt("6")`)).value, 11);
});

test("a refused callback leaves nothing behind when the survey falls out of dialect", async () => {
    const doc = world();
    const before = doc.body.innerHTML;
    await assert.rejects(run(`const f = await ml.models(); document.body.setAttribute("x", "1"); return [1].map(f)`, doc, handed(() => 1)), outOfDialect);
    assert.equal(doc.body.innerHTML, before);
});
