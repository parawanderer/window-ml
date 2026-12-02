// The card bring list's search, as a pure function: filtering a session list by what a person types (src/sidebar/session-search.ts): which sessions match, this site's
// first, and which parts of a title are marked as the match.
import { test, before } from "node:test";
import assert from "node:assert/strict";

let S;
before(async () => { S = await import("../src/sidebar/session-search.ts"); });

const R = [
    { title: "Pricing table", url: "https://shop.example.com/p" },
    { title: "Shipping costs", url: "https://air.example.org/s" },
    { title: "Expense form", url: "https://shop.example.com/e" },
    { title: "Broken", url: "not a url" },
];

// --- searchSessions: which match, and the split by site ---

test("an empty or blank query matches every session, in order", () => {
    for (const q of ["", "   "]) assert.deepEqual(S.searchSessions(R, q).rest, R);
});

test("a term matches the title or the host, case ignored; every term must match", () => {
    assert.deepEqual(S.searchSessions(R, "SHOP").rest.map((s) => s.title), ["Pricing table", "Expense form"]);
    assert.deepEqual(S.searchSessions(R, "shop form").rest.map((s) => s.title), ["Expense form"]);
    assert.deepEqual(S.searchSessions(R, "path-only").rest, [], "the URL's path is not searched");
});

test("a URL that does not parse is matched as its own text", () => {
    assert.deepEqual(S.searchSessions(R, "a url").rest.map((s) => s.title), ["Broken"]);
});

test("with a site, its sessions are `here` and the rest `rest`, each in order; without one, all are `rest`", () => {
    const r = S.searchSessions(R, "", "shop.example.com");
    assert.deepEqual(r.here.map((s) => s.title), ["Pricing table", "Expense form"]);
    assert.deepEqual(r.rest.map((s) => s.title), ["Shipping costs", "Broken"]);
    assert.deepEqual(S.searchSessions(R, "").here, []);
});

// --- markMatches: the marked pieces ---

test("pieces join back to the text, and only occurrences are marked", () => {
    const cases = [["Shop shop SHOP", "shop"], ["abcabc", "bc"], ["no hit", "zz"], ["", "x"], ["any", ""], ["aaa", "aa"], ["x y", "x y"]];
    for (const [text, q] of cases) {
        const p = S.markMatches(text, q);
        assert.equal(p.map((x) => x.text).join(""), text, `${text} / ${q}`);
        for (const x of p) if (x.hit) assert.ok(q.toLowerCase().split(/\s+/).some((t) => t && x.text.toLowerCase().includes(t)));
    }
    assert.deepEqual(S.markMatches("Shop it", "shop"), [{ text: "Shop", hit: true }, { text: " it", hit: false }]);
    assert.deepEqual(S.markMatches("aaa", "aa"), [{ text: "aaa", hit: true }], "overlaps merge");
});

test("a text whose lowercase changes length is left unmarked rather than marked in the wrong place", () => {
    assert.deepEqual(S.markMatches("İstanbul shop", "shop"), [{ text: "İstanbul shop", hit: false }]);
});

test("SESSION_SEARCH_FROM is five", () => assert.equal(S.SESSION_SEARCH_FROM, 5));
