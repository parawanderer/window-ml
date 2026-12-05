// What a run is told, and what a person reads, when its Python namespace was dropped (src/python/ns-reset.ts): the words
// for each reason, the model's line, which Python state a resume divider shows, and how that line is drawn.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

let R;
before(async () => { R = await import("../src/python/ns-reset.ts"); });

/** The model's words as offscreen.ts printed them before this change (its one ternary): the model column must not move. */
const OLD_MODEL_WORDS = (reason) => reason === "idle" ? "idle (python_exec keep: true holds it through long waits)" : reason === "idle-between-turns" ? "idle between turns" : reason === "kernel-death" ? "the interpreter crashed" : reason;

/** Every slug a stored record may carry (sw-sessions.ts NS_DROP_REASONS), spelled out so this file does not need the worker loaded. */
const SLUGS = ["timeout", "start-timeout", "stopped", "library-removed", "install-deadline", "kernel-death", "crashed", "idle", "idle-between-turns", "tab-closed", "person"];

// --- the words for each reason ---

test("the slug list here is the worker's NS_DROP_REASONS (read from its source: the worker module needs chrome to load)", () => {
    const src = readFileSync(new URL("../src/sw/sw-sessions.ts", import.meta.url), "utf8");
    const body = src.match(/export const NS_DROP_REASONS[^[]*\[([^\]]*)\]/)[1];
    assert.deepEqual([...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort(), [...SLUGS].sort());
});

test("the model's words are byte-identical to the old line for every slug but person, which now reads as words", () => {
    for (const s of SLUGS) {
        if (s === "person") assert.equal(R.nsResetWords(s, "model"), "stopped by the person");
        else assert.equal(R.nsResetWords(s, "model"), OLD_MODEL_WORDS(s), s);
    }
});

test("every slug has person words of its own, never the bare slug", () => {
    for (const s of SLUGS) {
        const w = R.nsResetWords(s, "person");
        assert.ok(w && w !== s, `${s} reads as words`);
        assert.ok(R.knownNsReset(s));
    }
    assert.equal(R.nsResetWords("person", "person"), "it was stopped by hand");
    assert.equal(R.nsResetWords("tab-closed", "person"), "it had no tab and no one came back to it in time");
});

test("an unknown slug is given as itself to both readers, never as 'unknown'", () => {
    assert.equal(R.nsResetWords("brand-new", "model"), "brand-new");
    assert.equal(R.nsResetWords("brand-new", "person"), "brand-new");
    assert.equal(R.nsResetWords("toString", "person"), "toString", "an Object.prototype name is not a table entry");
    assert.equal(R.knownNsReset("toString"), false);
});

test("the model's line keeps its form: namespace reset at <ISO>: <words>", () => {
    assert.equal(R.nsResetLine(Date.UTC(2026, 11, 2, 14, 2), "person"), "namespace reset at 2026-12-02T14:02:00.000Z: stopped by the person");
    assert.equal(R.nsResetLine(0, "idle"), "namespace reset at 1970-01-01T00:00:00.000Z: idle (python_exec keep: true holds it through long waits)");
});

// --- which Python state the divider shows ---

test("held wins over a record; not held with a record is a reset; neither is gone; no python_exec is nothing", () => {
    const rec = { at: 5, reason: "idle", names: ["x"], total: 1 };
    assert.deepEqual(R.resumePython(true, { held: true, count: 3 }, rec), { kept: { count: 3 } }, "a held namespace is newer than any record");
    assert.deepEqual(R.resumePython(true, { held: true }, rec), { kept: {} });
    assert.deepEqual(R.resumePython(true, { held: false }, rec), { reset: rec });
    assert.deepEqual(R.resumePython(true, { held: false }, { at: 5, reason: "idle" }), { reset: { at: 5, reason: "idle" } }, "no names: none invented");
    assert.deepEqual(R.resumePython(true, { held: false }), { gone: true });
    assert.equal(R.resumePython(false, { held: true, count: 3 }, rec), undefined);
});

// --- the divider's line ---

test("kept: a count, one name, none yet, and not reported", () => {
    assert.equal(R.pythonResumeText({ kept: { count: 12 } }), "Python: kept 12 names");
    assert.equal(R.pythonResumeText({ kept: { count: 1 } }), "Python: kept 1 name");
    assert.equal(R.pythonResumeText({ kept: { count: 0 } }), "Python: kept, no names yet");
    assert.equal(R.pythonResumeText({ kept: {} }), "Python: kept its names");
});

test("reset: the time, the person's reason, at most three names and how many more", () => {
    const at = Date.UTC(2026, 11, 2, 14, 2);
    assert.equal(R.pythonResumeText({ reset: { at, reason: "person", names: ["x", "df", "model", "a", "b"], total: 12 } }),
        "Python: started fresh at 2026-12-02T14:02:00.000Z, because it was stopped by hand (x, df, model and 9 more)");
    assert.equal(R.pythonResumeText({ reset: { at, reason: "idle", names: ["x", "y", "z", "w"] } }),
        "Python: started fresh at 2026-12-02T14:02:00.000Z, because it sat idle (x, y, z and 1 more)", "no total: counted from the names");
    assert.equal(R.pythonResumeText({ reset: { at, reason: "idle", names: ["x", "y"], total: 2 } }),
        "Python: started fresh at 2026-12-02T14:02:00.000Z, because it sat idle (x, y)");
    assert.equal(R.pythonResumeText({ reset: { at, reason: "tab-closed" } }),
        "Python: started fresh at 2026-12-02T14:02:00.000Z, because it had no tab and no one came back to it in time", "no names: no parenthesis");
    const p = R.pythonResumeParts({ reset: { at, reason: "idle" } });
    assert.equal(p.lead, "Python: started fresh at ");
    assert.equal(p.at, at, "the transcript draws its own stamp at the time");
});

test("every stored slug draws a reset line with its person words", () => {
    for (const s of SLUGS) assert.ok(R.pythonResumeText({ reset: { at: 0, reason: s } }).endsWith(`, because ${R.nsResetWords(s, "person")}`), s);
});

test("an unknown slug: the time and the slug as text, cut at 40", () => {
    assert.equal(R.pythonResumeText({ reset: { at: 0, reason: "brand-new", names: ["x"] } }), "Python: started fresh at 1970-01-01T00:00:00.000Z (brand-new)");
    const long = "r".repeat(300);
    const t = R.pythonResumeText({ reset: { at: 0, reason: long } });
    assert.equal(t, `Python: started fresh at 1970-01-01T00:00:00.000Z (${"r".repeat(39)}…)`);
});

test("gone", () => {
    assert.equal(R.pythonResumeText({ gone: true }), "Python: started fresh; why is not recorded");
});

test("a 5,000-character name is cut at 40 with an ellipsis, and a name with markup stays as it is", () => {
    const t = R.pythonResumeText({ reset: { at: 0, reason: "idle", names: ["n".repeat(5000), "[a](b)", "*x*<y>"] } });
    assert.ok(t.includes(`(${"n".repeat(39)}…, [a](b), *x*<y>)`), t);
});

test("a cut never splits a surrogate pair", () => {
    const name = "a".repeat(38) + "😀😀😀";   // 41 code points, 44 UTF-16 units
    const t = R.pythonResumeText({ reset: { at: 0, reason: "idle", names: [name] } });
    assert.ok(t.includes(`(${"a".repeat(38)}😀…)`), t);
});

// --- the index's check of an arriving note ---

test("isResumePython admits the three forms and refuses what the divider could not read", () => {
    for (const ok of [{ kept: {} }, { kept: { count: 0 } }, { reset: { at: 1, reason: "idle" } }, { reset: { at: 1, reason: "idle", names: ["x"], total: 4 } }, { gone: true }])
        assert.equal(R.isResumePython(ok), true, JSON.stringify(ok));
    for (const bad of [null, "kept", 1, {}, { kept: null }, { kept: { count: -1 } }, { kept: { count: 1.5 } }, { reset: null }, { reset: { at: "1", reason: "idle" } },
        { reset: { at: Infinity, reason: "idle" } }, { reset: { at: 1 } }, { reset: { at: 1, reason: "idle", names: "x" } }, { reset: { at: 1, reason: "idle", names: [1] } },
        { reset: { at: 1, reason: "idle", names: Array(51).fill("x") } }, { reset: { at: 1, reason: "x".repeat(257) } }, { gone: false }, { gone: "yes" }])
        assert.equal(R.isResumePython(bad), false, JSON.stringify(bad));
});
