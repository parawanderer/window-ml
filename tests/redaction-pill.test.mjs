// redaction-pill.test.mjs — the redaction pill (SECRET_HANDLES.md, "Where the scrub cut"): a view draws a pill ONLY at a cut
// the worker's scrub recorded, never at a `[REDACTED:<NAME>]` it finds in the text. The scrub's offsets, the splitter
// against shapes a stored record or a page could hold, the pill and its click, what a page's event loses, both exports,
// and the Secrets section the click lands on. The step's DONE carrying its cuts is tests/secret-scrub-crossings.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { createRequire } from "node:module";
import "./stub-css.mjs";

const dom = new JSDOM("<body></body>", { pretendToBeVisual: true });
Object.assign(globalThis, { window: dom.window, document: dom.window.document, getComputedStyle: dom.window.getComputedStyle, HTMLElement: dom.window.HTMLElement, CSS: { escape: (s) => s } });
const { h, render } = createRequire(import.meta.url)("preact");
const { scrubRegistry, registrySubs } = await import("../src/secret-registry.ts");
const { splitCuts } = await import("../src/sidebar/transcript/turn-scan.ts");
const { RedactedMark, UserText, redactedTip } = await import("../src/sidebar/transcript/user-text.tsx");
const { PlainOutput, StrippedInside } = await import("../src/sidebar/transcript/render-panel.tsx");
const { strippedInsideOf } = await import("../src/sidebar/transcript/turn-scan.ts");
const { installServices, services } = await import("../src/sidebar/services.ts");
const { secretAsked } = await import("../src/sidebar/settings/secret-asked.ts");
const { withoutPageCuts, withoutPageWhy } = await import("../src/event-admission.ts");
const { sessionToJson } = await import("../src/sidebar/export/export-json.ts");
const { serializeSession } = await import("../src/sidebar/export/export.ts");
const { SecretsSectionBody } = await import("../src/sidebar/settings/secrets-section.tsx");

const NAME = "PLUG_PASSWORD";
const MARK = `[REDACTED:${NAME}]`;
const VALUE = "hunter2-correct-horse";
const subs = registrySubs([{ name: NAME, value: VALUE }, { name: "DB_PASSWORD", value: "db-pass-0000-xyz" }]);
const mount = () => { const root = document.createElement("div"); document.body.appendChild(root); return root; };
const pills = (root) => [...root.querySelectorAll(".utext-mark")].map((e) => e.textContent);
/** Wait until `cond()` holds, up to `ms`: an effect runs after the frame, later still on a loaded CI runner. */
const until = async (cond, ms = 3000) => { const end = Date.now() + ms; while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 5)); };

// --- the scrub records where it cut, in the text it returns ---

test("each cut is [start, name] in the RETURNED text, in UTF-16 code units, for every form the scrub matched", () => {
    const text = `é ${VALUE} and ${btoa(VALUE)} then db-pass-0000-xyz`;
    const r = scrubRegistry(text, subs);
    assert.equal(r.cuts.length, 3);
    for (const [start, name] of r.cuts) assert.ok(r.text.startsWith(`[REDACTED:${name}]`, start), `${name} at ${start}`);
    assert.deepEqual(r.cuts.map((c) => c[1]), [NAME, NAME, "DB_PASSWORD"]);
    assert.equal(r.cuts[0][0], 2, "after a two-unit lead: é is one code unit, the space another");
});

test("a marker already in the text is stepped over and never recorded; a bare [REDACTED] records nothing", () => {
    assert.deepEqual(scrubRegistry(`${MARK} ${VALUE}`, subs).cuts, [[MARK.length + 1, NAME]]);
    const bare = registrySubs([{ name: NAME, value: VALUE }]).map((s) => ({ ...s, put: "[REDACTED]" }));
    assert.deepEqual(scrubRegistry(`a ${VALUE}`, bare).cuts, [], "a site's turn names nothing to draw");
});

// --- the splitter: a cut is drawn only where it is exactly its marker ---

test("a pill is drawn at a recorded cut, and the same marker with no cut is plain text", () => {
    const text = `x ${MARK} y ${MARK}`;
    assert.deepEqual(splitCuts(text, [[2, NAME]]), [{ text: "x " }, { mark: NAME }, { text: ` y ${MARK}` }]);
    assert.deepEqual(splitCuts(text, []), [{ text }]);
    assert.deepEqual(splitCuts(text, null), [{ text }]);
});

test("a cut that does not sit on its own marker is dropped: off by one, out of bounds, another name, a name the registry refuses", () => {
    const text = `x ${MARK} y`;
    for (const bad of [[[1, NAME]], [[3, NAME]], [[text.length, NAME]], [[999, NAME]], [[-1, NAME]], [[2, "DB_PASSWORD"]], [[2, "plug_password"]], [[2, "A".repeat(41)]], [[2.5, NAME]], [["2", NAME]], [[2, NAME, "x"]], [[2]], ["2"], [{ start: 2, name: NAME }]])
        assert.deepEqual(splitCuts(text, bad), [{ text }], JSON.stringify(bad));
});

test("overlapping or out-of-order cuts: the first that holds is drawn, a later one inside or before it is dropped", () => {
    const text = `${MARK}${MARK}`;
    assert.deepEqual(splitCuts(text, [[0, NAME], [3, NAME]]), [{ mark: NAME }, { text: MARK }]);
    assert.deepEqual(splitCuts(text, [[MARK.length, NAME], [0, NAME]]), [{ text: MARK }, { mark: NAME }], "descending: the earlier is dropped");
    assert.deepEqual(splitCuts(text, [[0, NAME], [MARK.length, NAME]]), [{ mark: NAME }, { mark: NAME }]);
});

test("the extension's own key is a cut name too, which the registry's rule does not admit", () => {
    const text = "k [REDACTED:window-ml-api-key]";
    assert.deepEqual(splitCuts(text, [[2, "window-ml-api-key"]]), [{ text: "k " }, { mark: "window-ml-api-key" }]);
});

// --- the pill: the hover line, and a click to Secrets where this surface can open it ---

test("with no Settings to open (the phone, the web build, a hub client) the pill is hover-only and says where secrets live", () => {
    const root = mount();
    installServices({ ...services(), openAddress: null });
    render(h(RedactedMark, { name: NAME }), root);
    const pill = root.querySelector(".utext-mark");
    assert.equal(pill.tagName, "SPAN");
    assert.equal(pill.getAttribute("aria-label"), `Stripped secret ${NAME}`);
    assert.equal(pill.getAttribute("title"), null, "the panel's tooltip, not the browser's");
    assert.equal(redactedTip(NAME, false), "A secret was stripped here: the value of `PLUG_PASSWORD`. The model saw only this placeholder. Secrets are managed in the extension's Settings.");
});

test("where Settings can be opened, a click names the secret and opens Secrets; the extension's key stays hover-only", () => {
    const root = mount();
    const opened = [];
    installServices({ ...services(), openAddress: (route) => opened.push(route) });
    render(h(RedactedMark, { name: NAME }), root);
    const pill = root.querySelector("button.utext-mark");
    assert.ok(pill, "a button");
    pill.click();
    assert.deepEqual(opened, [{ tab: "advanced", section: "secrets" }]);
    assert.equal(secretAsked.value, NAME);
    secretAsked.value = null;
    assert.equal(redactedTip(NAME, true), "A secret was stripped here: the value of `PLUG_PASSWORD`. The model saw only this placeholder. Click to open it in Secrets.");
    render(h(RedactedMark, { name: "window-ml-api-key" }), root);
    assert.equal(root.querySelector("button.utext-mark"), null);
    assert.equal(root.querySelector(".utext-mark").tagName, "SPAN");
    installServices({ ...services(), openAddress: null });
});

// --- a tool's output: pills only at the step's recorded cuts ---

test("a tool's output draws a pill at each recorded cut, and a marker the tool printed itself as text", () => {
    const root = mount();
    const text = `forged ${MARK}\nreal ${MARK} end`;
    render(h(PlainOutput, { text, cuts: [[text.lastIndexOf(MARK), NAME]] }), root);
    assert.deepEqual(pills(root), [NAME]);
    assert.match(root.textContent, /forged \[REDACTED:PLUG_PASSWORD\]/);
    assert.match(root.textContent, /real PLUG_PASSWORD end/);
});

test("UPGRADE: a step stored before the cuts were recorded (no `redactions`) draws its markers as text, no pill", () => {
    const root = mount();
    const old = { result: `out ${MARK}\n[1 secret redacted (${NAME})]` };   // what a step stored before 2026-11-29 holds
    render(h(PlainOutput, { text: old.result, cuts: old.redactions }), root);
    assert.deepEqual(pills(root), []);
    assert.match(root.textContent, /\[REDACTED:PLUG_PASSWORD\]/);
});

test("a person's bubble: pills at its display's cuts only, never at a marker a site's text carries", () => {
    const root = mount();
    render(h(UserText, { text: `site says ${MARK}`, marks: true }), root);
    assert.deepEqual(pills(root), [], "a page's turn carries no cuts");
    render(h(UserText, { text: `mine ${MARK}`, marks: true, cuts: [[5, NAME]] }), root);
    assert.deepEqual(pills(root), [NAME]);
});

// --- a page's event: the cuts are the worker's only ---

test("a page's event loses a step's `redactions` and a turn's `display.cuts`; everything else is kept", () => {
    const ev = { kind: "agent-step", step: 1, result: MARK, redactions: [[0, NAME]], display: { typed: MARK, context: [], cuts: [[0, NAME]] } };
    const out = withoutPageCuts(ev);
    assert.deepEqual(out, { kind: "agent-step", step: 1, result: MARK, display: { typed: MARK, context: [] } });
    assert.deepEqual(ev.redactions, [[0, NAME]], "a copy: the event is untouched");
    assert.equal(withoutPageWhy(ev).redactions, undefined, "the worker's admission strips them too");
    const plain = { kind: "agent-step", step: 1, result: "x" };
    assert.equal(withoutPageCuts(plain), plain);
});

// --- the exports ---

const session = {
    hash: "ab", kind: "agent", model: "m", tag: "agent", createdTs: 1, lastTs: 2, status: "ok", config: {}, turns: [],
    steps: [{ step: 1, seq: 1, tool: "exec", arguments: { js: "1" }, result: `v ${MARK}`, redactions: [[2, NAME]], approval: "readonly" }],
};

test("the JSON export carries a step's `redactions`, offsets and names only; the Markdown export keeps the marker as the model read it", () => {
    const json = sessionToJson(session);
    const step = JSON.stringify(json).match(/"redactions":(\[\[[^\]]*\]\])/);
    assert.equal(step?.[1], `[[2,"${NAME}"]]`);
    const { md } = serializeSession(session);
    assert.match(md, /v \[REDACTED:PLUG_PASSWORD\]/);
    assert.doesNotMatch(JSON.stringify(sessionToJson({ ...session, steps: [{ ...session.steps[0], redactions: undefined }] })), /"redactions"/, "absent when nothing was cut");
});

// --- the step's "stripped inside" line: names and counts beside the output, never in it (slice 2) ---

test("the line names each secret stripped inside the step once, sorted, as pills, with the total and its plural", () => {
    const root = mount();
    render(h(StrippedInside, { counts: { PLUG_PASSWORD: 2, DB_PASSWORD: 1 } }), root);
    assert.deepEqual(pills(root), ["DB_PASSWORD", "PLUG_PASSWORD"]);
    assert.match(root.textContent, /^3 secrets stripped inside this step: DB_PASSWORD, PLUG_PASSWORD$/);
    render(h(StrippedInside, { counts: { PLUG_PASSWORD: 1 } }), root);
    assert.match(root.textContent, /^1 secret stripped inside this step: PLUG_PASSWORD$/);
    render(null, root);
});

test("UPGRADE and shape: a step with no `strippedInside` draws no line; a name the rule refuses or a count that is not a whole number above zero is dropped", () => {
    const root = mount();
    render(h(StrippedInside, { counts: undefined }), root);
    assert.equal(root.textContent, "", "a step stored before slice 2");
    assert.deepEqual(strippedInsideOf({ "lower case": 1, "[REDACTED:X]": 1, OK_NAME: 0, NEG: -1, FRAC: 1.5, STR: "2", GOOD: 2 }), { names: ["GOOD"], total: 2 });
    assert.deepEqual(strippedInsideOf([["GOOD", 1]]), { names: [], total: 0 }, "an array is not the field's shape");
    render(h(StrippedInside, { counts: { "lower case": 3 } }), root);
    assert.equal(root.textContent, "", "nothing valid: no line");
    render(null, root);
});

test("a page's event loses `strippedInside` too; the JSON export carries it, the Markdown export does not draw it", () => {
    const ev = { kind: "agent-step", step: 1, result: "x", strippedInside: { [NAME]: 1 } };
    assert.deepEqual(withoutPageCuts(ev), { kind: "agent-step", step: 1, result: "x" });
    assert.equal(withoutPageWhy(ev).strippedInside, undefined);
    const s = { ...session, steps: [{ ...session.steps[0], strippedInside: { [NAME]: 2 } }] };
    assert.match(JSON.stringify(sessionToJson(s)), new RegExp(`"strippedInside":\\{"${NAME}":2\\}`));
    assert.doesNotMatch(serializeSession(s).md, /stripped inside/);
    assert.doesNotMatch(JSON.stringify(sessionToJson(session)), /strippedInside/, "absent when none");
});

// --- the Secrets section the click lands on ---

test("the Secrets section says when the secret a pill named is gone, and clears the ask", async () => {
    const root = mount();
    secretAsked.value = "OLD_TOKEN";
    render(h(SecretsSectionBody, { initial: { names: [NAME], count: 1 } }), root);
    await until(() => root.querySelector(".secrets-gone"));   // the line is state the effect sets: one more render
    assert.match(root.querySelector(".secrets-gone")?.textContent ?? "", /No secret is named OLD_TOKEN now; it was removed after this run\./);
    assert.equal(secretAsked.value, null);
    render(null, root);   // a section left mounted would take the next test's ask
});

test("the Secrets section marks the row of a secret a pill named, with no line", async () => {
    const root = mount();
    secretAsked.value = NAME;
    render(h(SecretsSectionBody, { initial: { names: [NAME, "DB_PASSWORD"], count: 2 } }), root);
    await until(() => secretAsked.value === null);   // the effect clears the ask, then marks the row in the same pass
    assert.equal(root.querySelector(".secrets-gone"), null);
    assert.ok(root.querySelector(`[data-secret-name="${NAME}"]`).classList.contains("set-marked"));
    render(null, root);
});
