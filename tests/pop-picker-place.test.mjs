// pop-picker-place.test.mjs — where a picker's list goes (placePop, pop-picker.ts): inside the window, every time. In the
// toolbar popup, a separate window as tall as its document, what is past the edge is cut off rather than scrolled to.
import { test } from "node:test";
import assert from "node:assert/strict";

const { placePop } = await import("../src/chat/pop-picker.ts");

const MARGIN = 8, GAP = 6;
/** The windows a picker opens in: the toolbar popup (340 wide, as short as its content), a phone, a side panel, a desktop. */
const VIEWS = [
    { name: "popup, short", width: 340, height: 220 },
    { name: "popup", width: 340, height: 480 },
    { name: "popup, tallest", width: 340, height: 600 },
    { name: "too short for any list", width: 340, height: 60 },
    { name: "phone", width: 390, height: 844 },
    { name: "side panel", width: 400, height: 900 },
    { name: "desktop", width: 1280, height: 800 },
];
/** The width ranges the pickers ask for: the model picker's, and the default. */
const WIDTHS = [[280, 420], [320, 460]];
const BUTTON = 28;

/** Every button position on a grid over the window, at a few widths, wholly inside it. */
function* buttons(view) {
    for (const bw of [60, 160, 300]) {
        if (bw > view.width) continue;
        for (let top = 0; top + BUTTON <= view.height; top += Math.max(4, Math.floor(view.height / 25))) {
            for (let left = 0; left + bw <= view.width; left += Math.max(4, Math.floor(view.width / 12))) {
                yield { left, right: left + bw, top, bottom: top + BUTTON, width: bw };
            }
        }
    }
}

// --- the list stays inside the window ---

for (const view of VIEWS) {
    test(`placePop: in a ${view.name} window (${view.width}×${view.height}) the list is never past an edge, and never covers its button`, () => {
        let n = 0;
        for (const widths of WIDTHS) for (const align of ["start", "end"]) for (const r of buttons(view)) {
            const at = placePop(r, view, widths, align);
            const where = JSON.stringify({ r, widths, align, at });
            assert.ok(at.width <= widths[1], `no wider than asked: ${where}`);
            assert.ok(at.left >= MARGIN && at.left + at.width <= view.width - MARGIN, `inside left and right: ${where}`);
            assert.ok(at.maxHeight >= 0, `a height: ${where}`);
            const top = at.top ?? view.height - at.bottom - at.maxHeight;
            const bottom = at.top != null ? at.top + at.maxHeight : view.height - at.bottom;
            assert.ok(top >= 0 && bottom <= view.height, `inside top and bottom: ${where}`);
            assert.ok(bottom <= r.top || top >= r.bottom, `clear of its button: ${where}`);
            n++;
        }
        assert.ok(n > 0, "the grid placed at least one button");
    });
}

// --- the side it opens, and the cases that broke ---

test("placePop: a pill near the foot of the popup opens its list above, as wide as the popup allows", () => {
    const view = { width: 340, height: 480 };
    const at = placePop({ left: 26, right: 206, top: 400, bottom: 428, width: 180 }, view, [280, 420]);
    assert.equal(at.top, undefined, "above");
    assert.equal(at.bottom, view.height - 400 + GAP);
    assert.equal(at.width, 280, "the narrowest it asks for, which fits");
    assert.ok(at.left + at.width <= view.width - MARGIN);
});

test("placePop: wider than the window asks, the list is the window less its margins", () => {
    const at = placePop({ left: 0, right: 100, top: 10, bottom: 38, width: 100 }, { width: 340, height: 600 }, [420, 460]);
    assert.equal(at.width, 340 - 2 * MARGIN);
    assert.equal(at.left, MARGIN);
});

test("placePop: with under 120 px of room on either side the list is that short and scrolls; it is never pushed past the edge", () => {
    // The old floor (Math.max(120, …)) made this list 120 px tall in 100 px of room: its top rows were cut off.
    const view = { width: 340, height: 240 };
    const r = { left: 20, right: 200, top: 106, bottom: 134, width: 180 };
    const at = placePop(r, view, [280, 420]);
    assert.ok(at.maxHeight < 120);
    const top = at.top ?? view.height - at.bottom - at.maxHeight;
    assert.ok(top >= 0);
});

test("placePop: aligned to its end, a button at the right edge gets a list that ends at the button's right", () => {
    const at = placePop({ left: 1000, right: 1200, top: 300, bottom: 328, width: 200 }, { width: 1280, height: 800 }, [320, 460], "end");
    assert.equal(at.left + at.width, 1200);
});
