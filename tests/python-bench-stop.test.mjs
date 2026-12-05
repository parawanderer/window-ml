// python-bench-stop.test.mjs — a bench Stop in the real core: the interrupt buffer ends a script, and a stop that did not land never reaches the next one.
//
// The real python-worker.ts under a fake `self` (name "readonly") and the real Pyodide in Node (`dist/pyodide/`
// and the boot's wheels beside it — self-SKIPS unless every file the lock names is there), as python-worker-bridges.test.mjs runs it. The buffer is posted first, as the offscreen
// document posts it (offscreen.ts `ensureWorker`), and the stop is written from a SECOND THREAD, since a running script
// holds this one: that is where the offscreen document stands to the worker. Which run a stop may reach, and the kill
// when it is not answered, are the offscreen document's (python-bench-stop-offscreen.test.mjs). Its own file because
// `lockdown()` is once per realm.
//
// WHEN the stop may be written is the whole game (see `stopOnBeacon`). `run()`'s start wipe (`clearInterrupt`, after
// boot, before the script) erases a stop that arrived too early — that took a one-shot writer's only write on
// 2026-11-09 and `while True` held the machine-wide slot for 37 minutes (test-slot 20261109T094442-4a6b50), a WASM
// loop blocking this thread so nothing here could time out. Its END wipe (the `finally`) makes a LATE write poison:
// it lands in the run's own `cancel` cleanup and fails the file on an unhandled KeyboardInterrupt — janitor-3 measured
// a re-arming writer still doing that 1 run in 14 (2026-11-09). One write BETWEEN the two wipes is the only safe
// shape: the script prints a beacon as its blocking section begins, the hook below sees the streamed chunk at print
// time, and the writer thread writes once and stops.
//
// The writer enforces its deadline with `Atomics.wait` (a blocking sleep on its own thread), not `setTimeout` —
// an event loop timer starves when the main thread spins in WASM under load, and the 15 s backstop became 37 min
// (2026-11-12, test-slot 20261112T175621-8584c5). `Atomics.wait` blocks the thread directly; the deadline is
// `Date.now()`, checked every 5 ms.
//
// The writers cover a RUNNING CELL. The boot and the positive-control `cell()` before the first writer was armed
// had nothing: 2026-11-14 the file ran 41 min in CI (run 43598035248) and only the runner's 45-min watchdog ended
// it, every file queued behind it reported "interrupted". `armFileGuard` below is armed at MODULE LOAD, before
// `before()`, so the boot is covered too — same Worker + `Atomics.wait` + SIGKILL shape as the writer.
//
// Its budget was the whole file's 15 min, so the one stage with no writer — the positive-control cell — could
// still hold the slot for that long: 2026-11-19 the file was killed at its 900 s budget in CI (run 44519875129,
// #2005's `test (node 26)`), the three writer rows passed, the boot's packages loaded, and the first Pyodide row
// never reported. The kill printed nothing (`console.error` does not reach a piped stderr before the SIGKILL),
// so the log named no stage. The boot and every `cell()` now carry their own 180 s guard — the row's own
// `timeout` is a timer on the frozen thread and cannot fire — and helpers-fileguard writes its line synchronously.
//
// FOURTH sighting, and the instrument (2026-12-01): #2216's `test (node 26)` hung the same row at the same place —
// "handler=1 beacon=1 stop=1 left2ms=22 answer=0" — and that line's reading was wrong. CPython's emscripten helper
// READS the interrupt slot, stores 0 back, and only then calls `PyErr_SetInterruptEx`, which raises nothing when the
// Python SIGINT handler ignores SIGINT or returns without raising (Modules/signalmodule.c:1898): the probe made the
// loss deterministic with `signal.signal(SIGINT, SIG_IGN)` and with a handler that returns, both RAN-TO-END with the
// slot read. So `left2ms` names a read, never a delivery. The loop row's script now reports, through the chunk
// hook, the SIGINT handler it saw before the beacon, that the beacon print returned, that the loop was reached,
// and any unraisable the interpreter dropped; `wipes` counts run()'s own zeros. The writer's success is the CELL's
// answer, so a stop consumed and not raised fails at its own 15 s line, slots included, instead of reading as a
// landing. The CI state itself (default handler seen locally, hang in CI) is still unexplained; the slots name it
// when it recurs.
import { test, before, after } from "node:test";
import assert from "node:assert";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { PY_PACKAGE_LOADS } from "../src/python/python-env.ts";
import { armFileGuard } from "./helpers-fileguard.mjs";

/** The guards' account of where a frozen cell had got to, printed in the kill line — three sightings of "cell 2 did
 *  not finish within 180s" (2026-11-28/29) could not say whether the writer had written at all, never reached its
 *  beacon, or left the slot and BELIEVED the stop landed. Written by this thread (`handler`, `beacon`, the marker
 *  prints, `answer`, `wipes`) and by the writer (`stop`, `left2ms`), so the guard reads it with the main thread frozen.
 *
 *  `left2ms` does NOT mean the stop landed (2026-12-01, the CI hang's reading): CPython's emscripten helper reads the
 *  interrupt buffer, stores 0 back, and only THEN calls `PyErr_SetInterruptEx`, which trips a Python signal only when
 *  `get_handler(SIGINT)` is neither ignore nor default (signalmodule.c:1898). So the slot leaves 2 whenever the
 *  interpreter LOOKS at it. The loop row's script therefore records, through the chunk hook, what the kill line needs
 *  to tell the cases apart: the SIGINT handler it saw before the beacon (`getsig`), that the beacon print returned
 *  (`prep`), that control reached the loop (`loop`), and whether its own unraisablehook saw a dropped signal
 *  (`unraisable`). `wipes` counts the runtime's own store of 0 (`python-worker.ts` `clearInterrupt` at run()'s start,
 *  `endInterrupt` in its finally — the only writers of 0 in the product): a hang with `wipes=1` is a hang with no
 *  wipe of its own. */
const PROGRESS = new Int32Array(new SharedArrayBuffer(4 * 10));
const P = { handler: 0, beacon: 1, getsig: 2, prep: 3, loop: 4, unraisable: 5, stop: 6, left2ms: 7, answer: 8, wipes: 9 };
const progress = { slots: PROGRESS, names: ["handler", "beacon", "getsig", "prep", "loop", "unraisable", "stop", "left2ms", "answer", "wipes"] };

// Armed at module load, before `before()` — the boot is the gap the per-test writers cannot see (header, 2026-11-14).
// The last resort; the per-phase guards below fire first and name their phase.
const disarmFileGuard = armFileGuard({ label: "python-bench-stop", state: progress });

/** A boot or one cell that has not answered in this long is a hang, not a slow run: the rows' own 180 s timeouts
 *  cannot fire once a cell has frozen this thread, which is exactly the case the guard exists for. */
const CELL_GUARD_MS = 180_000;

const DIST = path.resolve(import.meta.dirname, "../dist");
const hasPyodide = fs.existsSync(path.join(DIST, "pyodide", "pyodide.mjs"));
// The boot's wheels beside the core are a PRECONDITION: build.mjs copies `pyodide-wheels/` into dist/pyodide/ ("No
// runtime network after" — fetch-pyodide-wheels.mjs), and the first cell's loadPackage finds them there. A PARTIAL
// cache is just as bad as none — janitor-3 measured `jedi-*.whl` alone passing an any-`*.whl` gate and then 24
// requests to the CDN (2026-11-12) — so the gate is pythonBundlePresent's own: the lock names each boot wheel's
// file (`file_name`), and every one of those files must be beside the core. Without them loadPackage falls back to
// the CDN inside boot and a 2026-11-12 run wedged there for 40 minutes with no local bound able to fire. Skip
// instead, naming what is missing — the stop machinery is not what such a run would measure.
const missingWheels = (() => {
    if (!hasPyodide) return ["dist/pyodide"];
    try {
        const lock = JSON.parse(fs.readFileSync(path.join(DIST, "pyodide", "pyodide-lock.json"), "utf8"));
        const pk = lock.packages ?? {};
        const missing = [];
        for (const n of PY_PACKAGE_LOADS) {
            const f = (pk[n] ?? pk[Object.keys(pk).find((k) => k.toLowerCase() === n.toLowerCase()) ?? ""])?.file_name;
            if (!f) missing.push(`${n} (no file_name in the lock)`);
            else if (!fs.existsSync(path.join(DIST, "pyodide", f))) missing.push(f);
        }
        return missing;
    } catch {
        return ["pyodide-lock.json"];
    }
})();
const skip = missingWheels.length === 0 ? false
    : !hasPyodide ? "no dist/pyodide — run `npm run fetch-pyodide` to enable"
        : missingWheels.includes("pyodide-lock.json") ? "no dist/pyodide/pyodide-lock.json — run `npm run fetch-pyodide` to enable"
            : `dist/pyodide is missing the boot's wheels (${missingWheels.join(", ")}) — run \`npm run fetch-pyodide\` to copy pyodide-wheels/ in`;

/** The mark a script prints as its blocking section begins: the moment a stop may safely be written. */
const BEACON = "WML-STOP-BEACON";

let shim = null;
const posted = [];
let handler = null;
let nextId = 1;
// Two Int32 slots, as the offscreen document builds it: [0] the SIGINT, [1] the note `endInterrupt` leaves when a run
// ends with that SIGINT still pending. The writer thread writes slot 0 from another realm.
const flag = new Int32Array(new SharedArrayBuffer(8));
// Set by the `postMessage` hook when a streamed chunk carries `BEACON` — synchronously, at print time, on this
// thread. The writer thread polls it; `cell`'s own poll cannot, a WASM loop freezes it for the whole script.
const beaconFlag = new Int32Array(new SharedArrayBuffer(4));

// Every zero the runtime itself writes into the stop slot, counted where it happens: `clearInterrupt` and
// `endInterrupt` are the only writers of 0 in the product (`python-worker.ts`: `Atomics.store(interruptFlag, 0, 0)`),
// so this counts run()'s start and finally wipes and nothing else. Patched in this realm only — the writer thread has
// its own `Atomics`.
const realAtomicsStore = Atomics.store;
Atomics.store = (arr, idx, val) => {
    if (arr === flag && idx === 0 && val === 0) PROGRESS[P.wipes] += 1;
    return realAtomicsStore(arr, idx, val);
};
// A stop written at `endInterrupt`'s own read of the channel — after the cell's last bytecode — for the ending-note
// rows: the worker loads the channel there and nowhere else (`python-worker.ts`). Armed by a row, spent on the first
// slot-0 load this realm makes while it is armed, so the row's own assertions cannot spend it.
let stopAtEndRead = 0;
const realAtomicsLoad = Atomics.load;
Atomics.load = (arr, idx) => {
    if (stopAtEndRead && arr === flag && idx === 0) { stopAtEndRead = 0; realAtomicsStore(arr, idx, 2); }
    return realAtomicsLoad(arr, idx);
};

/**
 * The writer thread's source — `stopOnBeacon` runs it, and the backstop row runs the SAME string under a
 * `spawnSync` child, so the kill it asserts is the kill the rows rely on.
 */
const WRITER_SRC = `
    const { workerData } = require('node:worker_threads');
    const a = new Int32Array(workerData.sab);
    const beacon = new Int32Array(workerData.beacon);
    // The caller's progress slots — REQUIRED: whether this thread wrote at all (stop), how long after it started the
    // slot was READ (left2ms, 0 while never read), and whether the CELL answered (answer). A guard that freezes the
    // main thread reads these, and a writer with no answer slot cannot tell an ending from a hang.
    const st = new Int32Array(workerData.progress);
    const at = workerData.at;
    const names = workerData.names ?? [];
    const t0 = Date.now();
    const deadline = t0 + workerData.failAfterMs;
    let written = false;
    let success = false;
    let left2ms = 0;
    while (Date.now() < deadline) {
        if (!written) {
            if (Atomics.load(beacon, 0)) {           // the script's beacon printed: its blocking section is running
                Atomics.store(a, 0, 2);              // the ONE write — after the start wipe, before the end wipe
                Atomics.store(st, at.stop, 1);
                written = true;
            } else {
                Atomics.wait(beacon, 0, 0, 5);       // sleep until the beacon store wakes us, or 5 ms
            }
            continue;
        }
        if (Atomics.load(a, 0) !== 2) {
            // The slot was READ. NOT proof the stop landed (2026-12-01): CPython's emscripten helper zeroes the slot
            // when it looks at it and only then asks PyErr_SetInterruptEx, which raises nothing when the script has
            // taken SIGINT (SIG_IGN, or a handler that returns) — the CI hang's left2ms=22 was a read with no
            // delivery. Success is the CELL answering.
            if (!left2ms) { left2ms = Date.now() - t0; Atomics.store(st, at.left2ms, left2ms); }
            Atomics.wait(st, at.answer, 0, 5);       // sleep until the cell answers, or 5 ms — the deadline still turns
            if (Atomics.load(st, at.answer)) { success = true; break; }
            continue;
        }
        Atomics.wait(a, 0, 2, 5);                    // sleep while the slot still holds 2: the reader wakes us
    }
    if (!success) {
        // The line names WHICH case: never reached the beacon, the slot was read and the script did not end (a stop
        // consumed and lost, or a loop that cannot end), or the slot was never read (inside C, or the script ended
        // without its reader running). The slots after it are the frozen thread's account (the file guard's account).
        const slots = names.map((n, i) => ' ' + n + '=' + Atomics.load(st, i)).join('');
        const why = !written
            ? 'the script never reached its beacon within ' + workerData.failAfterMs + 'ms'
            : left2ms
                ? 'the slot was READ at ' + left2ms + 'ms and the script never ended within ' + workerData.failAfterMs + 'ms'
                : 'the slot still held 2 at ' + workerData.failAfterMs + 'ms: the interpreter never looked at it';
        require('node:fs').writeSync(2, 'python-bench-stop: ' + why + slots + '\\n');  // synchronous: the SIGKILL
                                                     // below ends the process in this turn, and a piped stderr written
                                                     // on the event loop loses the line
        process.kill(process.pid, 'SIGKILL');        // process.exit() on a worker thread ends only the THREAD —
                                                     // measured 2026-11-09: a blocked main thread outlives it and
                                                     // the process exits 0. SIGKILL takes the process down loud.
    }
`;

before(async () => {
    if (skip) return;
    const disarmBoot = armFileGuard({ budgetMs: CELL_GUARD_MS, label: "python-bench-stop: the boot", state: progress });
    try {
        // Pyodide in Node wants a filesystem path where the worker hands it a URL (python-worker-bridges.test.mjs).
        shim = fs.mkdtempSync(path.join(os.tmpdir(), "wml-stop-"));
        fs.mkdirSync(path.join(shim, "pyodide"));
        fs.writeFileSync(path.join(shim, "pyodide", "pyodide.mjs"),
            `import { loadPyodide as real } from ${JSON.stringify(pathToFileURL(path.join(DIST, "pyodide", "pyodide.mjs")).href)};\n` +
            `export const loadPyodide = (o) => real({ ...o, indexURL: ${JSON.stringify(path.join(DIST, "pyodide") + "/")}, packageBaseUrl: ${JSON.stringify(path.join(DIST, "pyodide") + "/")} });\n`);
        globalThis.self = Object.assign(Object.create(globalThis), {
            name: "readonly",
            location: { href: pathToFileURL(shim + "/").href },
            postMessage: (m) => {
                posted.push(m);
                if (!m.partial || typeof m.chunk !== "string") return;
                // The markers the loop row's script prints, each recorded while the main thread is still inside the
                // print that wrote it — the only place a frozen thread's account can be taken (see `P`).
                const c = m.chunk;
                if (c.includes(BEACON)) { Atomics.store(beaconFlag, 0, 1); Atomics.store(PROGRESS, P.beacon, 1); }
                if (c.includes("WML-GETSIG")) Atomics.store(PROGRESS, P.getsig, c.includes("default_int_handler") ? 1 : 2);
                if (c.includes("WML-PRE-LOOP")) Atomics.store(PROGRESS, P.prep, 1);
                if (c.includes("WML-IN-LOOP")) Atomics.store(PROGRESS, P.loop, 1);
                if (c.includes("WML-UNRAISABLE")) Atomics.store(PROGRESS, P.unraisable, 1);
            },
            addEventListener: (type, fn) => { if (type === "message") handler = fn; },
        });
        await import("../src/python/python-worker.ts");
        handler({ data: { interruptBuffer: flag } });
    } finally {
        disarmBoot();
    }
}, { timeout: 180000 });

after(() => {
    disarmFileGuard();
    if (shim) fs.rmSync(shim, { recursive: true, force: true });
});

/** Post one bench script the way the offscreen document does and wait for the worker's answer to it. */
async function cell(code) {
    const id = nextId++;
    // The handler runs the script on THIS thread: a cell that freezes it cannot be ended by the row's timer, so
    // the guard names the cell and SIGKILLs 180 s in (2026-11-19, run 44519875129: the one gap with no writer).
    // ALL slots are cleared: a cell that arms no writer must not print the previous writer's `stop=1 left2ms=N`
    // in its kill line, which is the "wrote and believed it landed" reading this exists to rule in or out (janitor-2,
    // comment 7261548549). `wipes` restarts from this cell's posting, so its kill line counts only this cell's own
    // zeros. Safe for a writer's own cell: it writes only after the beacon, inside the script below.
    for (const k of Object.values(P)) Atomics.store(PROGRESS, k, 0);
    const disarm = armFileGuard({ budgetMs: CELL_GUARD_MS, label: "python-bench-stop: cell " + id, state: progress });
    try {
        Atomics.store(PROGRESS, P.handler, 1); // this call does not return until the script has ended
        handler({ data: { id, code, image: null, hardened: true, tables: null, persist: true, stream: true } });
        for (let i = 0; i < 6000; i++) {
            const done = posted.find((m) => m.id === id && !m.partial && !m.started && !m.booted && !m.spending);
            if (done) { Atomics.store(PROGRESS, P.answer, 1); return done; }
            await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error("no answer for cell " + id);
    } finally {
        disarm();
    }
}

/**
 * Arm a stop that is written ONCE, from another thread, when the script prints `BEACON` — while this thread runs
 * Python, where the offscreen document stands to the worker. Exactly one write is the whole point: `run()`'s start
 * wipe erases anything earlier (a re-armed stream only survives it by writing into the END wipe's window too), and
 * anything after the end wipe lands in the run's own `cancel` and fails the file. The beacon is printed inside the
 * script, after the start wipe; the write lands within a 5 ms tick, while the script's blocking section holds
 * (an infinite loop, or a C call far longer than the tick), so it cannot be after the end wipe either.
 *
 * The same thread WATCHES: if the script never reached its beacon, or the stop never ended it, `failAfterMs` later
 * it `SIGKILL`s the PROCESS — its deadline is `Date.now()` checked inside an `Atomics.wait` sleep, not a `setTimeout`,
 * so a main thread spinning in WASM cannot starve the clock (2026-11-12). "Ended" is the CELL's answer (`P.answer`),
 * never the slot leaving 2: the slot leaves 2 when the interpreter merely READS it (see `P`), so a stop consumed and
 * never raised still fails loud here, with the slots in the line, instead of being read as a landing. The product's
 * own bound is `BENCH_STOP_KILL_MS` in offscreen.ts — this test drives the worker's handler directly and so does not
 * get that kill — and `process.exit(1)` on a worker thread is inert (janitor-3's measurement, 2026-11-09).
 */
function stopOnBeacon({ failAfterMs = 15_000 } = {}) {
    Atomics.store(beaconFlag, 0, 0);
    Atomics.store(PROGRESS, P.stop, 0);
    Atomics.store(PROGRESS, P.left2ms, 0);
    const w = new Worker(WRITER_SRC,
        { eval: true, workerData: { sab: flag.buffer, beacon: beaconFlag.buffer, failAfterMs, progress: PROGRESS.buffer, at: P, names: progress.names } });
    return () => w.terminate();
}

const text = (r) => `${r.error ?? ""}${r.stdout ?? ""}`;
const vars = (r) => (r.bench?.vars ?? []).map((v) => v.name);

// --- the stop's writer: one write at the beacon, none after the end wipe ---

test("the writer writes nothing before the beacon, the stop once at it, and nothing after the end wipe", async () => {
    Atomics.store(flag, 0, 0);
    const done = stopOnBeacon({ failAfterMs: 10_000 });
    try {
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(Atomics.load(flag, 0), 0, "no write before the beacon: a stop may not land while boot or setup runs");
        Atomics.store(beaconFlag, 0, 1); // the hook saw the script's beacon print: its blocking section is running
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(Atomics.load(flag, 0), 2, "the stop landed after the beacon");
        Atomics.store(flag, 0, 0); // stand in for run()'s END wipe (its finally), after which nothing may write
        await new Promise((r) => setTimeout(r, 50));
        assert.equal(Atomics.load(flag, 0), 0, "no write after the end wipe: the writer wrote exactly once");
    } finally {
        done();
    }
    Atomics.store(flag, 0, 0);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(Atomics.load(flag, 0), 0, "done() stopped the writer");
});

// --- the ending note: a run that ends with its SIGINT still pending says so in the second slot ---

test("a run that ends with its stop still pending notes it in the second slot before clearing the first", async () => {
    Atomics.store(flag, 0, 0);
    Atomics.store(flag, 1, 0);
    stopAtEndRead = 1;
    let r;
    try { r = await cell("kept_end = 7"); } finally { stopAtEndRead = 0; }
    assert.equal(Atomics.load(flag, 1), 1, "the ending is noted where the offscreen kill timer reads it");
    assert.equal(Atomics.load(flag, 0), 0, "and the pending SIGINT is cleared, so no later Python entry takes it");
    assert.equal(r.ok, true, `the cell's own result is kept, not failed as killed: ${JSON.stringify(r).slice(0, 300)}`);
});

test("a run that ends with no stop leaves the second slot clear", async () => {
    Atomics.store(flag, 0, 0);
    Atomics.store(flag, 1, 0);
    const r = await cell("kept_note = 8");
    assert.equal(r.ok, true);
    assert.equal(Atomics.load(flag, 1), 0, "no ending note without a pending interrupt to explain");
});

// --- the backstop: a script the stop never ends fails loud, killing the process ---

test("the writer's backstop SIGKILLs the whole process, so a blocked main thread cannot outlive it", () => {
    // The child's main thread blocks forever, like `while True` in WASM; only the writer thread can fail it. A
    // backstop that `process.exit(1)`d (worker thread only) left the process to exit 0 whenever the block lifted
    // (janitor-3, 2026-11-09) — the child then dies on the spawn's own timeout with SIGTERM, and this row reds.
    const t0 = Date.now();
    const r = spawnSync(process.execPath, ["-e", `
        const { Worker } = require('node:worker_threads');
        new Worker(${JSON.stringify(WRITER_SRC)}, {
            eval: true,
            workerData: { sab: new SharedArrayBuffer(4), beacon: new SharedArrayBuffer(4), failAfterMs: 200, progress: new SharedArrayBuffer(${PROGRESS.byteLength}), at: ${JSON.stringify(P)} },
        });
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    `], { timeout: 10_000, encoding: "utf8" });
    assert.equal(r.signal, "SIGKILL", `the backstop killed the process itself: signal ${r.signal}, status ${r.status}`);
    assert.ok(Date.now() - t0 < 5000, "killed at the backstop's deadline, not by the spawn's own timeout");
    assert.match(r.stderr, /never reached its beacon within 200ms\n/, `the kill names the stage: ${JSON.stringify(r.stderr)}`);
});

// --- the file guard: the whole file, boot included, cannot outlive its budget ---

test("the file guard SIGKILLs its own process when the file does not disarm it in time, and lets a disarmed one go", () => {
    // The child blocks its main thread the way a WASM boot does, and never calls the disarm `after()` would:
    // only the guard's own thread can end it. Same shape as the writer's backstop above — the kill it asserts
    // is the kill this file's rows rely on when `before()` never returns.
    const t0 = Date.now();
    const guard = pathToFileURL(path.resolve(import.meta.dirname, "helpers-fileguard.mjs")).href;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { armFileGuard } from ${JSON.stringify(guard)};
        armFileGuard({ budgetMs: 200, label: "child" });
        await new Promise(() => {});
    `], { timeout: 10_000, encoding: "utf8" });
    assert.equal(r.signal, "SIGKILL", `the file guard killed the process itself: signal ${r.signal}, status ${r.status}`);
    assert.ok(Date.now() - t0 < 5000, "killed at the guard's budget, not by the spawn's own timeout");
    // The line must survive the kill: stderr through the event loop is lost when the SIGKILL lands first
    // (2026-11-19, run 44519875129), which leaves the failure with no stage named.
    assert.match(r.stderr, /^child armed, 200ms budget\nchild did not finish within 200ms: SIGKILL\n/, `the start names when it began and the kill names what died: ${JSON.stringify(r.stderr)}`);

    // With `state`, the kill line carries the caller's own slots: the thread that could have explained the wedge is
    // the one that is frozen, so a "cell 2 did not finish" that names nothing is what three sightings left behind.
    const stated = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { armFileGuard } from ${JSON.stringify(guard)};
        const slots = new Int32Array(new SharedArrayBuffer(8));
        Atomics.store(slots, 0, 7);
        armFileGuard({ budgetMs: 200, label: "child", state: { slots, names: ["stop", "left2ms"] } });
        await new Promise(() => {});
    `], { timeout: 10_000, encoding: "utf8" });
    assert.equal(stated.signal, "SIGKILL", `the stated guard still kills: signal ${stated.signal}`);
    assert.match(stated.stderr, /SIGKILL; stop=7 left2ms=0\n/, `the kill line carries the slots: ${JSON.stringify(stated.stderr)}`);

    // And the disarm is real: a file that finishes in time is never killed, even with a budget this tight.
    const ok = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { armFileGuard } from ${JSON.stringify(guard)};
        const disarm = armFileGuard({ budgetMs: 200, label: "child" });
        disarm();
        await new Promise((r) => setTimeout(r, 400));
        console.log("SURVIVED");
    `], { timeout: 10_000, encoding: "utf8" });
    assert.equal(ok.signal, null, `a disarmed guard kills nothing: signal ${ok.signal}`);
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /SURVIVED/);
});

// --- a stop ends the script, and the kept variables survive ---

test("a stop written while a Python loop runs ends it with KeyboardInterrupt, and the bench's variables are kept", { skip, timeout: 180000 }, async () => {
    assert.match(text(await cell("kept_before = 41\nprint('SET')")), /SET/, "positive control: the bench runs");
    const done = stopOnBeacon({ failAfterMs: 15_000 });
    let r, t0;
    try {
        t0 = Date.now();
        // The CI shape (`while True: pass`) plus what the kill line needs to tell its cases apart, all through the
        // chunk hook: the SIGINT handler the script sees, the beacon, the print that follows it, and the loop's
        // first iteration. The unraisablehook is the only way to SEE the interpreter drop a tripped signal (the
        // default hook would write into the cell's captured stderr, which a hang never returns).
        r = await cell([
            "import signal, sys",
            "sys.unraisablehook = lambda u: print('WML-UNRAISABLE', repr(u.exc_value), flush=True)",
            // This hook belongs to THIS cell only. Left installed it would also see the later rows' cells, where a
            // dropped signal would print into their stdout (the `doesNotMatch(/KeyboardInterrupt/)` rows read it);
            // the KeyboardInterrupt passes through the finally and the hang path is SIGKILLed whole.
            "try:",
            "    print('WML-GETSIG', repr(signal.getsignal(signal.SIGINT)), flush=True)",
            `    print('${BEACON}', flush=True)`,
            "    print('WML-PRE-LOOP', flush=True)",
            "    _i = 0",
            "    while True:",
            "        _i += 1",
            "        if _i == 1:",
            "            print('WML-IN-LOOP', flush=True)",
            "finally:",
            "    sys.unraisablehook = sys.__unraisablehook__",
        ].join("\n"));
    } finally {
        done(); // the writer is spent (one write), and its backstop must not outlive the row
    }
    assert.match(text(r), /KeyboardInterrupt/, JSON.stringify(r).slice(0, 400));
    assert.ok(Date.now() - t0 < 10000, "the loop ended on the stop, not on anything slower");
    // The instrument, on the row that hangs in CI: any of these failing names the state a recurrence is in.
    assert.equal(Atomics.load(PROGRESS, P.getsig), 1, "the SIGINT handler at the beacon was default_int_handler, the one PyErr_SetInterruptEx can trip");
    assert.equal(Atomics.load(PROGRESS, P.prep), 1, "the beacon print returned: the pre-loop print ran");
    assert.equal(Atomics.load(PROGRESS, P.loop), 1, "control reached the loop's first iteration");
    assert.equal(Atomics.load(PROGRESS, P.unraisable), 0, "no signal was dropped as unraisable during the spin");
    assert.equal(Atomics.load(PROGRESS, P.wipes), 2, "run()'s start and end wipes are the only zeros the slot saw");
    assert.ok(vars(r).includes("kept_before"), `the kept namespace is listed: ${vars(r)}`);
    assert.match(text(await cell("print(kept_before + 1)")), /42/, "and the next script reads it");
    // And that next cell, which arms no writer, did not inherit the spent writer's slots in its kill line.
    assert.equal(Atomics.load(PROGRESS, P.stop), 0, "a cell that arms no writer carries no stop");
    assert.equal(Atomics.load(PROGRESS, P.left2ms), 0, "and no writer's exit time");
    assert.equal(Atomics.load(flag, 0), 0, "the buffer is clear once the run ends");
});

// --- clear before run: a stop that did not land does not interrupt the next script ---

test("a stop left pending between scripts does not interrupt the next one, which runs to its end", { skip, timeout: 180000 }, async () => {
    // Where a stop lands after the script's last bytecode (a C call that returned as the run ended): nothing read it.
    Atomics.store(flag, 0, 2);
    const r = await cell("total = sum(range(1000))\nprint('RAN-TO-END', total)");
    assert.match(text(r), /RAN-TO-END 499500/, JSON.stringify(r).slice(0, 400));
    assert.doesNotMatch(text(r), /KeyboardInterrupt/);
});

test("a stop written while a C call runs ends that script, never the next one", { skip, timeout: 180000 }, async () => {
    // `sum(range(…))` is one C call, far longer than the writer's 5 ms tick: the stop lands inside it, waits for it
    // to return, and fires at the next bytecode, in this script. The watchdog is longer than the loop's: a loaded
    // WASM `sum` of 60M is allowed to take its time.
    const done = stopOnBeacon({ failAfterMs: 60_000 });
    let r;
    try {
        r = await cell(`print('${BEACON}')\nbig = sum(range(60_000_000))\nprint('AFTER-C')`);
    } finally {
        done(); // the writer is spent (one write), and its backstop must not outlive the row
    }
    assert.doesNotMatch(text(r), /AFTER-C/, `positive control: the stop fired in this script: ${text(r).slice(0, 300)}`);
    assert.match(text(r), /KeyboardInterrupt/);
    const next = await cell("print('NEXT-RAN')");
    assert.match(text(next), /NEXT-RAN/, JSON.stringify(next).slice(0, 400));
    assert.doesNotMatch(text(next), /KeyboardInterrupt/);
});
