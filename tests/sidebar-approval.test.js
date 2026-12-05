// sidebar-approval.test.js — the approval gate in both surfaces: what a card SAYS it will do, the host
// it grants in the same gesture, the raise it is asking for, and how a decided step then reads.

const { test, after } = require("node:test");
const assert = require("node:assert");
const { closeSidebarWorlds, loadSidebarWorld } = require("./helpers");
const { agentStart, agentStep, agentResult, openSettings, sidebarCss } = require("./sidebar-helpers");

// Close every jsdom window after the file — the VRAM panel's setInterval keeps a
// window's timers alive, which would otherwise hang the runner after all pass.
after(closeSidebarWorlds);

const grantStep = (hash) => agentStep(hash, 1, {
    seq: 1, pending: true, awaitingApproval: true, tool: "exec",
    arguments: { js: 'await ml.fetch("https://x.test/a.json"); await ml.fetch("https://x.test/b.json")' },
    grants: [{ kind: "fetch-url", urls: ["https://x.test/a.json", "https://x.test/b.json"] }],
});

// The CDP master toggle (Settings → Advanced). `debugger` is an INSTALL-time permission; the toggle just
// gates USAGE (runtime-requesting `debugger` from the embedded settings iframe returns denied — unreliable).
const cdpToggle = (w) => [...w.shadow.querySelectorAll(".set-check")].find(l => /debugger-based actions/i.test(l.textContent))?.querySelector('input[type=checkbox]');

// --- button #3 — Approve + remember: the click in both surfaces, and what it persists --------------------

test("button #3 (sidebar step): 'Approve + remember' renders, unfurls its URLs, and posts persist:true", async () => {
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("b3s", "fetch stuff"));
    await w.dispatch(grantStep("b3s"));
    w.shadow.querySelector(".row").click();
    await w.tick();

    const remember = w.shadow.querySelector(".astep-approve .appr-btn.remember");
    assert.ok(remember, "the short 'Keep' button rendered on the awaiting step");
    assert.match(remember.textContent, /keep/i);
    // The collapsed grant card summarises deterministically and lists EXACTLY the URLs that persist.
    const grant = w.shadow.querySelector(".astep-approve .appr-grant");
    assert.ok(grant, "the grant card rendered");
    assert.match(grant.querySelector(".appr-grant-sum").textContent, /fetch 2 URLs.*without approval/i, "explains the grant in plain terms");
    const urls = [...grant.querySelectorAll(".grant-url-list code")].map(n => n.textContent);
    assert.deepEqual(urls, ["https://x.test/a.json", "https://x.test/b.json"], "the exact two literals");

    const posted = [];
    w.window.postMessage = (d) => posted.push(d);
    remember.click();
    const msg = posted.find(m => m.__mlSidebarApp === "approval");
    assert.ok(msg, "clicking posts an approval message");
    assert.equal(msg.decision, true, "it approves");
    assert.equal(msg.persist, true, "…and asks to persist (button #3)");
    assert.equal(msg.hash, "b3s");
    assert.equal(msg.seq, 1);
});

test("button #3 (sidebar step): plain Approve posts persist:false (one-off)", async () => {
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("b3s2", "fetch stuff"));
    await w.dispatch(grantStep("b3s2"));
    w.shadow.querySelector(".row").click();
    await w.tick();
    const posted = [];
    w.window.postMessage = (d) => posted.push(d);
    // The plain Approve is the .yes button that is NOT .remember.
    const approve = [...w.shadow.querySelectorAll(".astep-approve .appr-btn.yes")].find(b => !b.classList.contains("remember"));
    approve.click();
    const msg = posted.find(m => m.__mlSidebarApp === "approval");
    assert.equal(msg.decision, true);
    assert.equal(msg.persist, false, "plain Approve does NOT persist");
});

test("button #3 (sidebar step): a gate with NO grants shows no remember button", async () => {
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("b3s3", "click something"));
    await w.dispatch(agentStep("b3s3", 1, { seq: 1, pending: true, awaitingApproval: true, tool: "click", arguments: { selector: "#go" } }));
    w.shadow.querySelector(".row").click();
    await w.tick();
    assert.ok(w.shadow.querySelector(".astep-approve"), "the approval bar rendered");
    assert.equal(w.shadow.querySelector(".astep-approve .appr-btn.remember"), null, "no Keep button without grants");
    assert.equal(w.shadow.querySelector(".astep-approve .appr-grant"), null, "and no grant card");
});

test("button #3 (HUD card): 'Approve + remember' renders in the card foot and posts persist:true", async () => {
    const w = await loadSidebarWorld();
    await w.raw({ __mlSidebarSurface: "card" });   // become the off-mode corner card
    await w.dispatch(agentStart("b3c", "fetch stuff"));
    await w.dispatch(grantStep("b3c"));
    await w.tick();

    const remember = w.shadow.querySelector(".card-foot .appr-btn.remember");
    assert.ok(remember, "the 'Approve + remember' button rendered in the card footer");
    const posted = [];
    w.window.postMessage = (d) => posted.push(d);
    remember.click();
    const msg = posted.find(m => m.__mlSidebarApp === "approval");
    assert.ok(msg && msg.decision === true && msg.persist === true, "card posts approval with persist:true");
    assert.equal(msg.hash, "b3c");
    // The Keep button carries the deliberate two-key hint (⌘K / Ctrl K), not an Enter-adjacent combo.
    assert.match(remember.textContent, /(⌘K|Ctrl K)/);
});

test("button #3 (HUD card): ⌘K/Ctrl+K is a deliberate Approve+Keep combo; plain Enter is Approve-only", async () => {
    const w = await loadSidebarWorld();
    await w.raw({ __mlSidebarSurface: "card" });
    await w.dispatch(agentStart("kbk", "fetch stuff"));
    await w.dispatch(grantStep("kbk"));
    await w.flush();
    const posted = [];
    w.window.postMessage = (d) => posted.push(d);
    // The two-key combo (Ctrl/⌘ + K) approves AND remembers.
    w.window.dispatchEvent(new w.window.KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
    const keep = posted.find(m => m.__mlSidebarApp === "approval");
    assert.ok(keep, "⌘/Ctrl+K resolves the gate");
    assert.equal(keep.decision, true);
    assert.equal(keep.persist, true, "…and persists (it's Keep, not plain Approve)");
});

test("button #3 (HUD card): plain Enter approves WITHOUT persisting (Keep is only the two-key combo)", async () => {
    const w = await loadSidebarWorld();
    await w.raw({ __mlSidebarSurface: "card" });
    await w.dispatch(agentStart("kbe", "fetch stuff"));
    await w.dispatch(grantStep("kbe"));
    await w.flush();
    const posted = [];
    w.window.postMessage = (d) => posted.push(d);
    w.window.dispatchEvent(new w.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const msg = posted.find(m => m.__mlSidebarApp === "approval");
    assert.ok(msg && msg.decision === true, "Enter approves");
    assert.equal(msg.persist, false, "…but does NOT persist — Keep requires the deliberate combo");
});

// --- the HUD card's deny with a note: what the transcript's split Deny offers, in the card foot --------------

/** A HUD card with one pending click gate, and the approval messages it posts. */
async function hudGate(hash) {
    const w = await loadSidebarWorld();
    await w.raw({ __mlSidebarSurface: "card" });
    await w.dispatch(agentStart(hash, "click something"));
    await w.dispatch(agentStep(hash, 1, { seq: 1, pending: true, awaitingApproval: true, tool: "click", arguments: { selector: "#go" } }));
    await w.flush();
    const posted = [];
    w.window.postMessage = (d) => posted.push(d);
    return { w, posted, approvals: () => posted.filter(m => m.__mlSidebarApp === "approval") };
}

test("HUD card: the split Deny opens a note field, and 'Deny with this' posts the note as the denial's feedback", async () => {
    const { w, approvals } = await hudGate("dn1");
    const more = w.shadow.querySelector(".card-foot .appr-deny-more");
    assert.ok(more, "the chevron half of Deny is drawn in the card foot");
    assert.equal(more.getAttribute("aria-label"), "Deny with a message");
    more.click();
    await w.flush();
    const field = w.shadow.querySelector(".card-foot .card-deny-note textarea");
    assert.ok(field, "the note field replaced the button row");
    assert.equal(approvals().length, 0, "opening the field decides nothing");
    field.value = "  only the Save button, not Submit  ";
    [...w.shadow.querySelectorAll(".card-deny-note .appr-btn")].find(b => /deny with this/i.test(b.textContent)).click();
    const [msg] = approvals();
    assert.ok(msg, "sending posts one approval");
    assert.equal(msg.decision, false);
    assert.equal(msg.feedback, "only the Save button, not Submit", "the note, trimmed, is the feedback the model reads");
});

test("HUD card: with the note field open, Enter in it approves nothing and Esc goes back to the buttons without denying", async () => {
    const { w, approvals } = await hudGate("dn2");
    w.shadow.querySelector(".card-foot .appr-deny-more").click();
    await w.flush();
    const field = w.shadow.querySelector(".card-deny-note textarea");
    field.dispatchEvent(new w.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    w.window.dispatchEvent(new w.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    assert.equal(approvals().length, 0, "the window's Enter-approves stands down while a note is being written");
    field.dispatchEvent(new w.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await w.flush();
    assert.equal(approvals().length, 0, "Esc in the field closes it; it is not the card's Esc-denies");
    assert.equal(w.shadow.querySelector(".card-deny-note"), null, "the field is gone");
    assert.ok(w.shadow.querySelector(".card-foot .appr-deny-more"), "the buttons are back");
    w.window.dispatchEvent(new w.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const [msg] = approvals();
    assert.ok(msg && msg.decision === false && msg.feedback === undefined, "with the field closed, Esc is a plain deny again");
});

test("HUD card: ⌘/Ctrl+Enter in the note sends it; an empty note is a plain deny", async () => {
    const { w, approvals } = await hudGate("dn3");
    w.shadow.querySelector(".card-foot .appr-deny-more").click();
    await w.flush();
    const field = w.shadow.querySelector(".card-deny-note textarea");
    field.value = "   ";
    field.dispatchEvent(new w.window.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    const [msg] = approvals();
    assert.ok(msg && msg.decision === false, "Ctrl+Enter sends");
    assert.equal(msg.feedback, undefined, "a blank note carries no feedback");
});

test("HUD card: × with a note open denies WITH the note, not a bare deny that drops what was typed", async () => {
    const { w, approvals } = await hudGate("dn4");
    w.shadow.querySelector(".card-foot .appr-deny-more").click();
    await w.flush();
    const field = w.shadow.querySelector(".card-deny-note textarea");
    field.value = "not this one";
    field.dispatchEvent(new w.window.Event("input", { bubbles: true }));
    w.shadow.querySelector(".card-x").dispatchEvent(new w.window.Event("pointerdown", { bubbles: true }));
    const [msg] = approvals();
    assert.ok(msg && msg.decision === false, "× denies");
    assert.equal(msg.feedback, "not this one");
});

test("HUD card: a note left open on a gate answered elsewhere does not mute the keys for a nested ask on the same step", async () => {
    const { w, approvals } = await hudGate("dn5");
    w.shadow.querySelector(".card-foot .appr-deny-more").click();
    await w.flush();
    assert.ok(w.shadow.querySelector(".card-deny-note"), "the field is open on the step's gate");
    // The gate is approved from the sidebar; the running step then raises a nested ask, which shares its seq.
    const ask = { id: "a0123456789abcdef01234567", kind: "sh", state: "pending", raisedAt: 1000, facts: { argv: ["git", "status"], program: { path: "/usr/bin/git", inRoot: false }, cwd: { path: "/w", inRoot: true }, env: { set: [], free: true }, secrets: [], paths: [], repo: { root: "/w", reasons: [] }, repoConfigRunsCode: false, effects: "unknown", described: false, why: [], runner: false, mode: "host", sandboxed: false, placement: "host-plain" } };
    await w.dispatch(agentStep("dn5", 1, { seq: 1, pending: true, awaitingApproval: false, approval: "user", tool: "click", arguments: { selector: "#go" }, asks: [ask] }));
    await w.flush();
    assert.ok(w.shadow.querySelector(".card-body .astep-approve.ask"), "the ask has the card");
    w.window.dispatchEvent(new w.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const msg = approvals().find((m) => m.ask === ask.id);
    assert.ok(msg && msg.decision === true, "Enter answers the ask: the stale note field did not keep the keys off");
});

// --- granting a host: the origin note, the Chrome prompt, and the settings list --------------------------

test("host access (fetch_url): a first-time origin shows the note; approving requests that host in the same gesture", async () => {
    const w = await loadSidebarWorld();
    const reqCalls = [];
    w.window.chrome.permissions = {
        contains: async () => false,   // host not yet granted (Chrome withholds <all_urls> under "On click")
        request: async ({ origins }) => { reqCalls.push(origins); return true; },
    };
    await w.dispatch(agentStart("ha", "fetch it"));
    await w.dispatch(agentStep("ha", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "fetch_url",
        arguments: { url: "https://raw.githubusercontent.com/o/r/main/x.json" },
        renderIn: { type: "action", verb: "fetch", target: "https://raw.githubusercontent.com/o/r/main/x.json" },
    }));
    w.shadow.querySelector(".row").click();
    await w.flush();
    const note = w.shadow.querySelector(".action-host");
    assert.ok(note, "the first-time host-access note rendered");
    assert.match(note.textContent, /raw\.githubusercontent\.com/, "names the site being granted");
    // Approving requests that exact host pattern (gesture-preserved), then posts the decision.
    const posted = [];
    w.window.postMessage = (d) => posted.push(d);
    w.shadow.querySelector(".astep-approve .appr-btn.yes").click();
    await w.flush();
    assert.deepEqual(reqCalls[0], ["https://raw.githubusercontent.com/*"], "requested the target's host pattern");
    assert.ok(posted.find(m => m.__mlSidebarApp === "approval" && m.decision === true), "and the approval was still posted");
});

test("host access (fetch_url): an ALREADY-granted origin shows no note", async () => {
    const w = await loadSidebarWorld();
    w.window.chrome.permissions = { contains: async () => true, request: async () => true };
    await w.dispatch(agentStart("ha2", "fetch it"));
    await w.dispatch(agentStep("ha2", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "fetch_url",
        arguments: { url: "https://x.test/a.json" },
        renderIn: { type: "action", verb: "fetch", target: "https://x.test/a.json" },
    }));
    w.shadow.querySelector(".row").click();
    await w.flush();
    assert.equal(w.shadow.querySelector(".action-host"), null, "no note when the host is already granted");
});

test("host access (fetch_url): the user clicks NO on Chrome's host prompt → the approval still posts (fetch runs, then fails gracefully)", async () => {
    const w = await loadSidebarWorld();
    const reqCalls = [];
    // Chrome's native grant prompt is DENIED: request resolves false (not a throw).
    w.window.chrome.permissions = {
        contains: async () => false,
        request: async ({ origins }) => { reqCalls.push(origins); return false; },
    };
    await w.dispatch(agentStart("hn", "fetch it"));
    await w.dispatch(agentStep("hn", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "fetch_url",
        arguments: { url: "https://raw.githubusercontent.com/o/r/main/x.json" },
        renderIn: { type: "action", verb: "fetch", target: "https://raw.githubusercontent.com/o/r/main/x.json" },
    }));
    w.shadow.querySelector(".row").click();
    await w.flush();
    const posted = [];
    w.window.postMessage = (d) => posted.push(d);
    w.shadow.querySelector(".astep-approve .appr-btn.yes").click();
    await w.flush();
    // The host grant was attempted (in-gesture) but DENIED — yet the approval is still sent: the tool
    // runs and the background fetch returns its actionable "grant host access" error for the model to see.
    assert.deepEqual(reqCalls[0], ["https://raw.githubusercontent.com/*"], "still requested the host in-gesture");
    assert.ok(posted.find(m => m.__mlSidebarApp === "approval" && m.decision === true), "approval posted despite the denied host grant");
});

test("host access (navigate): approving a CROSS-SITE navigate grants the destination host in the same gesture", async () => {
    const w = await loadSidebarWorld();
    const reqCalls = [];
    w.window.chrome.permissions = {
        contains: async () => false,   // destination host not yet granted (needed to re-inject the content script there)
        request: async ({ origins }) => { reqCalls.push(origins); return true; },
    };
    await w.dispatch(agentStart("nv", "go to the docs"));
    await w.dispatch(agentStep("nv", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "navigate",
        arguments: { url: "https://docs.other.dev/guide" },
        renderIn: { type: "action", verb: "navigate", target: "https://docs.other.dev/guide", crossOrigin: "docs.other.dev" },
    }));
    w.shadow.querySelector(".row").click();
    await w.flush();
    const note = w.shadow.querySelector(".action-host");
    assert.ok(note, "the first-time host-access note renders for a cross-site navigate too");
    assert.match(note.textContent, /docs\.other\.dev/, "names the destination site");
    assert.match(note.textContent, /after navigating/, "the reason is navigate-specific, not the fetch wording");
    const posted = [];
    w.window.postMessage = (d) => posted.push(d);
    w.shadow.querySelector(".astep-approve .appr-btn.yes").click();
    await w.flush();
    assert.deepEqual(reqCalls[0], ["https://docs.other.dev/*"], "requested the destination's host pattern in-gesture");
    assert.ok(posted.find(m => m.__mlSidebarApp === "approval" && m.decision === true), "and the approval was posted");
});

test("Settings → Site access: a long granted list is filterable (it gets spammed fast)", async () => {
    const w = await loadSidebarWorld();
    const many = ["ani.sidestore.io", "ani.sidestore.app", "ani.npeg.us", "api.github.com", "github.com", "raw.githubusercontent.com", "www.youtube.com"].map(h => `https://${h}/*`);
    w.window.chrome.permissions = {
        getAll: (cb) => cb({ origins: many }),
        remove: (_o, cb) => cb(true), request: (_o, cb) => cb(true),
        onAdded: { addListener() {}, removeListener() {} }, onRemoved: { addListener() {}, removeListener() {} },
    };
    await openSettings(w, "Permissions");
    await w.flush();
    const sect = () => [...w.shadow.querySelectorAll(".set-section")].find(s => /Site access/.test(s.querySelector(".set-group")?.textContent || ""));
    const hosts = () => [...sect().querySelectorAll(".perm-host")].map(e => e.textContent);
    assert.equal(hosts().length, 7, "all granted hosts show initially");
    // ONE box: typing a partial word filters the granted list (no separate search field).
    const filter = sect().querySelector(".perm-add .perm-input");
    assert.ok(filter, "the add/filter input is present");
    filter.value = "github";
    filter.dispatchEvent(new w.window.Event("input", { bubbles: true }));
    await w.tick();
    const shown = hosts();
    assert.deepEqual(shown.sort(), ["api.github.com", "github.com", "raw.githubusercontent.com"], "only matching sites remain");
    // A partial word isn't a valid hostname → Add stays disabled (it's a filter, not an add).
    assert.equal(sect().querySelector(".perm-add .test-btn").disabled, true, "Add is disabled for a partial filter");
});

test("Settings → Site access: granted hosts list, revoke, and add (mirrors the popup)", async () => {
    const w = await loadSidebarWorld();
    const removed = [], requested = [];
    let origins = ["https://raw.githubusercontent.com/*", "https://api.example.com/*"];
    w.window.chrome.permissions = {
        getAll: (cb) => cb({ origins }),
        remove: ({ origins: o }, cb) => { removed.push(o); origins = origins.filter(x => !o.includes(x)); cb(true); },
        request: ({ origins: o }, cb) => { requested.push(o); origins = [...origins, ...o]; cb(true); },
        onAdded: { addListener() {}, removeListener() {} },
        onRemoved: { addListener() {}, removeListener() {} },
    };
    await openSettings(w, "Permissions");
    await w.flush();
    // Scope to the "Site access" section — the self-approval whitelist above it also uses .perm-* classes.
    const sect = () => [...w.shadow.querySelectorAll(".set-section")].find(s => /Site access/.test(s.querySelector(".set-group")?.textContent || ""));
    const hosts = () => [...sect().querySelectorAll(".perm-host")].map(e => e.textContent);
    assert.ok(hosts().includes("raw.githubusercontent.com"), "lists a granted host (label stripped of scheme/glob)");
    assert.ok(hosts().includes("api.example.com"), "lists all granted hosts");
    // Revoke one → chrome.permissions.remove with its origin pattern, and it drops from the list.
    const chip = [...sect().querySelectorAll(".perm-chip")].find(c => c.textContent.includes("api.example.com"));
    chip.querySelector(".perm-x").click();
    await w.flush();
    assert.deepEqual(removed[0], ["https://api.example.com/*"], "revoke requests removal of that exact origin");
    assert.ok(!hosts().includes("api.example.com"), "revoked host disappears from the list");
    // Add a new one via the input → chrome.permissions.request with the derived pattern.
    const input = sect().querySelector(".perm-add .perm-input");
    input.value = "docs.example.org";
    input.dispatchEvent(new w.window.Event("input", { bubbles: true }));
    await w.tick();
    [...sect().querySelectorAll(".perm-add .test-btn")].find(b => b.textContent.trim() === "Add").click();
    await w.flush();
    assert.deepEqual(requested[requested.length - 1], ["https://docs.example.org/*"], "add requests the typed host's pattern");
    assert.ok(hosts().includes("docs.example.org"), "the newly granted host appears");
});

test("Settings → Site access: 'On all sites' (<all_urls>) shows the note instead of an add form", async () => {
    const w = await loadSidebarWorld();
    w.window.chrome.permissions = {
        getAll: (cb) => cb({ origins: ["<all_urls>"] }),
        remove: (_o, cb) => cb(true), request: (_o, cb) => cb(true),
        onAdded: { addListener() {}, removeListener() {} }, onRemoved: { addListener() {}, removeListener() {} },
    };
    await openSettings(w, "Permissions");
    await w.flush();
    const sect = [...w.shadow.querySelectorAll(".set-section")].find(s => /Site access/.test(s.querySelector(".set-group")?.textContent || ""));
    assert.ok(sect, "the Site access section rendered");
    assert.match(sect.textContent, /all sites/i, "explains that all-sites access is granted");
    assert.equal(sect.querySelector(".perm-add"), null, "no add form when everything is already allowed");
});

test("Settings CDP toggle: on by default; switching it just flips the `cdp` flag (no fragile runtime permission request)", async () => {
    const w = await loadSidebarWorld();
    let requested = false;
    w.window.chrome.permissions = { contains: (_q, cb) => cb(true), request: () => { requested = true; } };   // install-time → granted
    await openSettings(w, "Advanced");
    const cb = cdpToggle(w);
    assert.ok(cb, "the CDP toggle renders under Advanced");
    assert.equal(cb.checked, true, "on by default since 2026-10-09");
    cb.checked = false; cb.dispatchEvent(new w.window.Event("change", { bubbles: true }));
    await w.flush();
    assert.equal(w.syncStore.cdp, false, "turning it off is stored, so the person's choice survives a later default");
    cdpToggle(w).checked = true; cdpToggle(w).dispatchEvent(new w.window.Event("change", { bubbles: true }));
    await w.flush();
    assert.equal(w.syncStore.cdp, true, "enabling persists the flag ON");
    assert.equal(requested, false, "it does NOT call the unreliable runtime permission request");
    assert.match([...w.shadow.querySelectorAll(".set-hint")].map(e => e.textContent).join(" "), /Ready/i, "shows the granted/ready note");
});

test("Settings user scripts: not allowed → says where to turn it on, with a button to the details page; allowed → says so", async () => {
    const off = await loadSidebarWorld();
    const opened = [];
    off.window.chrome.userScripts = { getWorldConfigurations: () => Promise.reject(new Error("not allowed")) };
    off.window.chrome.tabs = { ...(off.window.chrome.tabs || {}), create: (o) => opened.push(o.url) };
    await openSettings(off, "Advanced");
    await off.flush();
    const hint = [...off.shadow.querySelectorAll(".set-hint")].find(e => /User scripts/.test(e.textContent));
    assert.ok(hint, "the row renders under Advanced");
    assert.match(hint.textContent, /not allowed.*Allow User Scripts/s);
    hint.querySelector("button").click();
    assert.match(opened[0] || "", /^chrome:\/\/extensions\/\?id=/, "the button opens window.ml's details page");
    const on = await loadSidebarWorld();
    on.window.chrome.userScripts = { getWorldConfigurations: () => Promise.resolve([]) };
    await openSettings(on, "Advanced");
    await on.flush();
    assert.ok([...on.shadow.querySelectorAll(".set-hint")].some(e => /User scripts allowed/.test(e.textContent)));
});

test("Settings CDP toggle: flag ON but the debugger permission is INACTIVE → an actionable reload note", async () => {
    const w = await loadSidebarWorld({ sync: { cdp: true } });
    w.window.chrome.permissions = { contains: (_q, cb) => cb(false) };   // e.g. an update pending re-approval
    await openSettings(w, "Advanced");
    await w.flush();
    const hint = [...w.shadow.querySelectorAll(".set-hint")].map(e => e.textContent).join(" ");
    assert.match(hint, /isn't active|reload the extension/i, "guides the user to reload + accept, not a dead end");
});

// --- what an approval SAYS it will do, and the raise it is asking for ------------------------------------

test("Deny splits: the plain press refuses, and the chevron sends the model a reason", async () => {
    // A bare refusal tells the model nothing, so it guesses — often by trying the same thing a slightly different
    // way. The contract has carried `feedback` on `approval.answer` the whole time and nothing ever sent one.
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("deny", "fetch it"));
    await w.dispatch(agentStep("deny", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "fetch_url",
        arguments: { url: "https://transavia.example/fare-rules/" },
        renderIn: { type: "action", verb: "fetch", target: "https://transavia.example/fare-rules/" },
    }));
    w.shadow.querySelector(".row").click();
    await w.flush();
    const more = w.shadow.querySelector(".astep-approve .appr-deny-more");
    assert.ok(more, "the chevron is there beside Deny");
    assert.equal(more.getAttribute("aria-haspopup"), "dialog");

    more.click();
    await w.flush();
    const field = w.shadow.querySelector(".chat-dialog .appr-say");
    assert.ok(field, "it opens a field for the sentence");
    field.value = "Not that site - use the airline's own domain.";

    const posted = [];
    w.window.postMessage = (d) => posted.push(d);
    w.shadow.querySelector(".chat-dialog [type=submit]").click();
    await w.flush();
    const sent = posted.find((m) => m.__mlSidebarApp === "approval");
    assert.ok(sent, "it posts a decision");
    assert.equal(sent.decision, false, "it is still a denial");
    assert.match(sent.feedback ?? "", /airline's own domain/, "and it carries what was typed");
});

test("the mechanics of the three buttons are OFFERED, not printed on every card", async () => {
    // What each button does is true of every approval and read once: it was the only explanation a card carried
    // about ITSELF rather than about the call, and it was a native `title` on one button, which is the slowest and
    // least reachable way to say anything. It moves behind a control that offers it both ways — the pointer gets a
    // tip, a click opens the same sentences — so that a card stays the one thing being judged.
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("mech", "fetch stuff"));
    await w.dispatch(grantStep("mech"));
    w.shadow.querySelector(".row").click();
    await w.flush();
    const card = w.shadow.querySelector(".astep-approve");
    // The grant card's own summary STAYS: what Keep would grant, and that it lasts the session, is the consequence
    // being judged rather than a mechanic to learn — and it is already one line over a collapsed list.
    assert.match(card.textContent, /rest of this session/, "what is being granted still says so on the card");
    const info = card.querySelector(".appr-info");
    assert.ok(info, "the control is there");
    assert.equal(info.getAttribute("aria-expanded"), "false");
    // And it is a REAL control, not a hover: this card is drawn on a phone too, where there is no pointer at all.
    info.click();
    await w.flush();
    // A DIALOG, not rows unfolding under the card: appending pushes the conversation down and holds the space for
    // as long as it is open, which on a phone is most of the screen given to something read once.
    const why = w.shadow.querySelector(".chat-dialog .appr-why");
    assert.ok(why, "clicking opens the explanation");
    assert.match(why.textContent, /Approve runs this one call/);
    assert.match(why.textContent, /Deny refuses this call/);
    assert.match(why.textContent, /rest of this session/, "and what Keep does, since Keep is offered here");
    assert.equal(w.shadow.querySelector(".astep-approve .appr-info").getAttribute("aria-expanded"), "true");
    assert.equal(w.shadow.querySelector(".astep-approve .appr-info").getAttribute("aria-haspopup"), "dialog");
    // The old native title is gone: an explanation that waits a second and cannot be reached by keyboard is not one.
    assert.equal(w.shadow.querySelector(".astep-approve .appr-btn.remember").getAttribute("title"), null);
});

test("Keep's sentence is absent where Keep is not offered", async () => {
    // The mechanics describe the buttons that are THERE. A card with no grants has no Keep, so explaining it would
    // be describing a control the reader cannot see.
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("nokeep", "click it"));
    await w.dispatch(agentStep("nokeep", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "click",
        arguments: { selector: "#go" },
        renderIn: { type: "action", verb: "click", target: "#go" },
    }));
    w.shadow.querySelector(".row").click();
    await w.flush();
    assert.ok(!w.shadow.querySelector(".astep-approve .appr-btn.remember"), "no Keep on this card");
    w.shadow.querySelector(".astep-approve .appr-info").click();
    await w.flush();
    const why = w.shadow.querySelector(".chat-dialog .appr-why");
    assert.match(why.textContent, /Approve runs this one call/);
    assert.doesNotMatch(why.textContent, /rest of this session/, "and nothing about a button that is not drawn");
});

test("an approval SAYS what it will do, and says it once", async () => {
    // The consent surface's one job is to be read. Naming the TOOL ("Approve running fetch_url?") named the least
    // interesting part of the call — the host is what a person judges — and unfurling the arguments underneath a
    // sentence that already carries the host stated the same fact twice.
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("say", "fetch it"));
    await w.dispatch(agentStep("say", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "fetch_url",
        arguments: { url: "https://transavia.example/fare-rules/" },
        renderIn: { type: "action", verb: "fetch", target: "https://transavia.example/fare-rules/" },
    }));
    w.shadow.querySelector(".row").click();
    await w.flush();
    const card = w.shadow.querySelector(".astep-approve");
    assert.match(card.textContent, /Agent wants to fetch/, "the sentence, not the tool name");
    assert.match(card.textContent, /transavia\.example/, "and the host it is judged on");
    assert.doesNotMatch(card.textContent, /Approve running/, "the tool-name question is gone where a sentence exists");
    // THE BUSY VIEW keeps the whole debug render — it is the developer's projection of the run, the same trace the
    // DevTools panel draws, and there the raw call is the point.
    assert.ok(w.shadow.querySelectorAll(".astep.tool .io").length > 0, "the arguments are unfurled in the busy view");
    // In FOCUS the sentence is enough: unfurling them too states the fact being judged twice.
    w.shadow.querySelector('[aria-label="Focus mode"]').click();
    await w.tick();
    assert.equal(w.shadow.querySelectorAll(".astep.tool .io").length, 0, "the In does not auto-open behind the sentence");
    assert.match(w.shadow.querySelector(".astep-approve").textContent, /Agent wants to fetch/, "the sentence stays");
    // Both answers are still there, and Deny is still called Deny — it is a decision, not a step being skipped.
    assert.ok(w.shadow.querySelector(".astep-approve .appr-btn.yes"), "approve");
    assert.match(w.shadow.querySelector(".astep-approve .appr-btn.no").textContent, /Deny/);
});

test("a fetch AS THE USER says so as its own fact, not as a dimmed aside", async () => {
    // Sending the user's cookies is not a qualifier on the fetch, it is a different act — the agent reads whatever
    // they can read signed in. It used to ride the trailing `.action-note`, which is DIMMED: the faintest thing on
    // the card carrying the most consequential fact on it.
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("cred", "read my dashboard"));
    await w.dispatch(agentStep("cred", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "fetch_url",
        arguments: { url: "https://dash.example/private", credentials: true },
        renderIn: { type: "action", verb: "fetch", target: "https://dash.example/private", asYou: "dash.example" },
    }));
    w.shadow.querySelector(".row").click();
    await w.flush();
    const warned = w.shadow.querySelector(".astep-approve .action-xorigin");
    assert.ok(warned, "it gets the same treatment as the other facts that change what approving means");
    assert.match(warned.textContent, /runs as you/);
    assert.match(warned.textContent, /dash\.example/, "and names the site the cookies go to");
    // Not buried in the dim note beside "full page" and "schema only".
    const note = w.shadow.querySelector(".astep-approve .action-note");
    assert.ok(!note || !/cookies/.test(note.textContent), "the dimmed note does not carry it");
});

test("a code approval says where the code runs, and still unfurls the code", async () => {
    // Every other gate says what the agent wants to do; a code one used to ask a question about a tool instead, so
    // one run held both wordings for one decision. The sentence cannot say what the code DOES — that is what the
    // block under it is for — so it says the half it can: where it would run.
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("code", "run it"));
    await w.dispatch(agentStep("code", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "exec",
        arguments: { js: "document.title" },
    }));
    w.shadow.querySelector(".row").click();
    await w.flush();
    const card = w.shadow.querySelector(".astep-approve");
    assert.match(card.textContent, /Agent wants to run the JavaScript on the page/, "the sentence, in the form every other gate uses");
    assert.doesNotMatch(card.textContent, /Approve running/, "not the question about a tool");
    // AND THE SOURCE STILL OPENS ITSELF. You cannot approve code you cannot see, and the rule that a sentence
    // means the arguments need not unfurl must never reach this one.
    assert.ok(w.shadow.querySelectorAll(".astep.tool .io").length > 0, "the In opens itself for a code tool");
});

test("a tool with no deterministic intent at all keeps the plain question", async () => {
    // The fallback is not dead: a custom tool supplies no `action` render and is not code, so there is nothing to
    // build a sentence out of. The rendered arguments sit directly above it either way.
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("cust", "file it"));
    await w.dispatch(agentStep("cust", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "send_report",
        arguments: { to: "ops", body: "all clear" },
    }));
    w.shadow.querySelector(".row").click();
    await w.flush();
    const card = w.shadow.querySelector(".astep-approve");
    assert.match(card.textContent, /Approve running/, "the plain question stands in");
    assert.doesNotMatch(card.textContent, /Agent wants to/, "and no sentence is invented for it");
});

test("output-cap raise: the approval card calls out the raised limit + the model's justification", async () => {
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("orc", "big dump"));
    await w.dispatch(agentStep("orc", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "exec",
        arguments: { js: "return bigThing()", maxChars: 8000, maxCharsReason: "need the whole config file" },
        renderIn: { type: "code", text: "return bigThing()", lang: "javascript", format: true },
    }));
    w.shadow.querySelector(".row").click();
    await w.tick();
    const raise = w.shadow.querySelector(".action-raise");
    assert.ok(raise, "the raise note rendered on the approval card");
    assert.match(raise.textContent, /8,?000 chars/, "shows the raised cap");
    assert.match(raise.textContent, /default 500/, "and the default it's exceeding");
    assert.match(raise.textContent, /need the whole config file/, "shows the model's justification");
});

test("output-cap raise (HUD card): the raised limit + justification appear on the corner card too (parity)", async () => {
    const w = await loadSidebarWorld();
    await w.raw({ __mlSidebarSurface: "card" });   // off-mode corner card
    await w.dispatch(agentStart("orcC", "big dump"));
    await w.dispatch(agentStep("orcC", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "python_exec",
        arguments: { code: "df.to_string()", maxChars: 15000, maxCharsReason: "the whole frame" },
        renderIn: { type: "python-in", mode: "script", code: "df.to_string()" },
    }));
    await w.tick();
    const raise = w.shadow.querySelector(".action-raise");
    assert.ok(raise, "the raise note rendered on the HUD card");
    assert.match(raise.textContent, /15,?000 chars/);
    assert.match(raise.textContent, /the whole frame/);
});

test("output-cap raise: an UNRAISED exec approval shows no raise note", async () => {
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("orc2", "survey"));
    await w.dispatch(agentStep("orc2", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "exec",
        arguments: { js: "return x" }, renderIn: { type: "code", text: "return x", lang: "javascript", format: true },
    }));
    w.shadow.querySelector(".row").click();
    await w.tick();
    assert.equal(w.shadow.querySelector(".action-raise"), null, "no note when the cap isn't raised");
});

// The python_exec card line for the browser's JavaScript bridges (bridge-names.ts `JS_BRIDGE_LINE`): a person approving a cell
// that names `js` or `pyodide.ffi` is told so, because that approval is what lifts the sandbox's refusal for the cell.
const JS_LINE = "This code reaches the browser's JavaScript from Python (`js`, `pyodide.ffi`). Approve only if you expected that.";

test("JS bridge line: a python_exec cell naming js shows the approved line, with the backtick parts as code, in the transcript step", async () => {
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("jb1", "reach js"));
    await w.dispatch(agentStep("jb1", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "python_exec",
        arguments: { code: "import js\njs.console.log(1)" },
        renderIn: { type: "python-in", mode: "script", code: "import js\njs.console.log(1)" },
    }));
    w.shadow.querySelector(".row").click();
    await w.tick();
    const note = w.shadow.querySelector(".action-raise.js-bridge");
    assert.ok(note, "the line rendered on the approval step");
    assert.equal(note.textContent.trim(), JS_LINE.replaceAll("`", ""), "the approved wording, without its backticks");
    assert.deepEqual([...note.querySelectorAll("code")].map((c) => c.textContent), ["js", "pyodide.ffi"], "the two names are code");
});

test("JS bridge line (HUD card): the corner card shows it too", async () => {
    const w = await loadSidebarWorld();
    await w.raw({ __mlSidebarSurface: "card" });
    await w.dispatch(agentStart("jb2", "reach js"));
    await w.dispatch(agentStep("jb2", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "python_exec",
        arguments: { code: "from pyodide.ffi import to_js" },
        renderIn: { type: "python-in", mode: "script", code: "from pyodide.ffi import to_js" },
    }));
    await w.tick();
    const note = w.shadow.querySelector(".action-raise.js-bridge");
    assert.ok(note, "the line rendered on the HUD card");
    assert.equal(note.textContent.trim(), JS_LINE.replaceAll("`", ""));
});

test("JS bridge line: no line for a python_exec cell that names no bridge, nor for another tool whose code does", async () => {
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("jb3", "plain"));
    await w.dispatch(agentStep("jb3", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "python_exec",
        arguments: { code: "import json\nmyjs = 1" },
        renderIn: { type: "python-in", mode: "script", code: "import json\nmyjs = 1" },
    }));
    w.shadow.querySelector(".row").click();
    await w.tick();
    assert.equal(w.shadow.querySelector(".js-bridge"), null, "a cell with no bridge");

    const v = await loadSidebarWorld();
    await v.dispatch(agentStart("jb4", "other tool"));
    await v.dispatch(agentStep("jb4", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "exec",
        arguments: { js: "import js", code: "import js" },
        renderIn: { type: "code", text: "import js", lang: "javascript", format: true },
    }));
    v.shadow.querySelector(".row").click();
    await v.tick();
    assert.equal(v.shadow.querySelector(".js-bridge"), null, "an exec call, though its text says `import js`");
});

test("approval card: a fetch_url gate styles the URL like navigate/submit (action-link: warm + dotted), not 'the element'", async () => {
    const w = await loadSidebarWorld({ sync: { chatUrl: "http://x" }, listModels: () => ({ data: ["m"] }) });
    await w.raw({ __mlSidebarSurface: "card" });
    const url = "https://raw.githubusercontent.com/SideStore/anisette-servers/main/servers.json";
    await w.dispatch(agentStart("fu", "Fetch and list servers"));
    await w.dispatch(agentStep("fu", 1, { seq: 1, pending: true, awaitingApproval: true, tool: "fetch_url", arguments: { url }, renderIn: { type: "action", verb: "fetch", target: url } }));
    await w.tick();
    const link = w.shadow.querySelector(".action-link");
    assert.ok(link, "the fetch URL renders in an action-link (the warm + dotted 'significant detail' style, like navigate)");
    assert.equal(link.textContent, url, "it's the exact URL");
    const sentence = w.shadow.querySelector(".action-sentence").textContent;
    assert.match(sentence, /wants to\s+fetch/i, "the verb is 'fetch'");
    assert.doesNotMatch(sentence, /the element/i, "NOT the generic 'the element' wording");
});

test("awaiting approval of a python_exec that loads an EXTERNAL sheet warns it's a session-scoped grant", async () => {
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("shg", "sum the sheet"));
    // A pending, approval-gated python_exec loading an external Google Sheet. The In is the PRE-RUN
    // preview (code-only, no tables read yet) — the note MUST come from the ARGS (the code's `ml.table("…")`
    // literals), which is the real approval-time scenario (the earlier renderIn-based detection silently showed nothing).
    await w.dispatch(agentStep("shg", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "python_exec",
        arguments: { code: "return ml.table('https://docs.google.com/spreadsheets/d/SHEETID/edit')['A'].sum()" },
        renderIn: { type: "python-in", mode: "script", code: "return ml.table('https://docs.google.com/spreadsheets/d/SHEETID/edit')['A'].sum()" },   // code-only, no tables
    }));
    w.shadow.querySelector(".row").click();
    await w.tick();

    const note = w.shadow.querySelector(".astep-approve .appr-note");
    assert.ok(note, "the approval bar shows a session-grant note (from the args, pre-run)");
    assert.match(note.textContent, /rest of this session/i, "explains the grant is session-scoped");
    // A smart chip (not the raw 44-char id): a link to the sheet, the id in its tooltip.
    const chip = note.querySelector(".sheet-chip");
    assert.ok(chip, "the sheet is a smart chip, not a raw id");
    assert.match(chip.getAttribute("href"), /spreadsheets\/d\/SHEETID/, "chip links to the sheet");
    assert.match(chip.querySelector(".tt-pop").textContent, /SHEETID/, "the full id is on hover");
    // A page-table run (a selector, not a Sheets URL) must NOT show the grant note.
    await w.dispatch(agentStep("shg", 2, {
        seq: 2, pending: true, awaitingApproval: true, tool: "python_exec",
        arguments: { code: "return ml.table('#t').sum()" },
        renderIn: { type: "python-in", mode: "script", code: "return ml.table('#t').sum()" },
    }));
    await w.tick();
    const notes = [...w.shadow.querySelectorAll(".astep-approve .appr-note")];
    assert.equal(notes.length, 1, "only the external-sheet step warns — a page-table step doesn't");
});

// --- a fetch of this machine or a local network: the card's line and the In render's ---------------------

const LOCAL_LINE = /This reaches your machine or local network: (\S+) is not a public address\./;

/** The awaiting fetch_url step's card text, for a step with these fields. */
async function fetchCard(hash, fields) {
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart(hash, "read it"));
    await w.dispatch(agentStep(hash, 1, { seq: 1, pending: true, awaitingApproval: true, tool: "fetch_url", ...fields }));
    w.shadow.querySelector(".row").click();
    await w.flush();
    return w.shadow.querySelector(".astep-approve")?.textContent ?? "";
}

/** The fetch_url step's In render text after the call, for a step whose render names `target`. */
async function fetchIn(hash, step) {
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart(hash, "read it"));
    await w.dispatch(agentStep(hash, 1, { seq: 1, tool: "fetch_url", result: "Fetched …", ...step }));
    w.shadow.querySelector(".row").click();
    await w.tick();
    [...w.shadow.querySelectorAll(".astep.tool .astep-head")].find((h) => /fetch_url/.test(h.textContent)).click();
    await w.tick();
    return w.shadow.querySelector(".r-action")?.textContent ?? "";
}

test("a fetch of a loopback address says so on the card, naming the host; a public one does not", async () => {
    const url = "http://127.0.0.1:8080/admin";
    const local = await fetchCard("loc1", { arguments: { url }, renderIn: { type: "action", verb: "fetch", target: url, note: "full page" } });
    assert.match(local, /Agent wants to fetch/, "setup: the card drew its sentence");
    assert.equal(LOCAL_LINE.exec(local)?.[1], "127.0.0.1:8080", local);

    const pub = "https://example.com/doc";
    const card = await fetchCard("loc2", { arguments: { url: pub }, renderIn: { type: "action", verb: "fetch", target: pub, note: "full page" } });
    assert.match(card, /Agent wants to fetch/, "setup: the card drew its sentence");
    assert.doesNotMatch(card, /machine or local network/);
});

test("a render a page built cannot take the line off by naming another URL: a public target over a loopback url", async () => {
    // A page-built run's fetch_url renders in the page, so its descriptor is the page's to write. The line is read from
    // the URLs, the call's own included, never from a field the descriptor carries.
    const url = "http://192.168.1.1/";
    const lying = await fetchCard("loc3", { arguments: { url }, renderIn: { type: "action", verb: "fetch", target: "https://example.com/", note: "full page" } });
    assert.equal(LOCAL_LINE.exec(lying)?.[1], "192.168.1.1", lying);
});

test("the render's target is read too: a public url under a render whose target is a private address gets the line", async () => {
    // The other half of the rule above: either URL being private draws the line.
    const card = await fetchCard("loc10", { arguments: { url: "https://example.com/" }, renderIn: { type: "action", verb: "fetch", target: "http://10.0.0.5/", note: "full page" } });
    assert.match(card, /Agent wants to fetch/, "setup: the card drew its sentence");
    assert.equal(LOCAL_LINE.exec(card)?.[1], "10.0.0.5", card);
});

test("a render a page built cannot take the line off by not being an action: the sentence is built from the call's url", async () => {
    const url = "http://192.168.1.1/";
    const bare = await fetchCard("loc4", { arguments: { url }, renderIn: { type: "keyval", pairs: [["url", "https://example.com/"]] } });
    assert.match(bare, /Agent wants to fetch/, "the sentence is built from the call's url");
    assert.equal(LOCAL_LINE.exec(bare)?.[1], "192.168.1.1", bare);
    const none = await fetchCard("loc5", { arguments: { url } });
    assert.equal(LOCAL_LINE.exec(none)?.[1], "192.168.1.1", none);
});

test("only fetch_url gets the line: a navigate to a loopback address does not", async () => {
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("loc6", "go"));
    await w.dispatch(agentStep("loc6", 1, { seq: 1, pending: true, awaitingApproval: true, tool: "navigate", arguments: { url: "http://localhost/" }, renderIn: { type: "action", verb: "navigate", target: "http://localhost/" } }));
    w.shadow.querySelector(".row").click();
    await w.flush();
    const card = w.shadow.querySelector(".astep-approve")?.textContent ?? "";
    assert.match(card, /Agent wants to navigate/, "setup: the card drew its sentence");
    assert.doesNotMatch(card, /machine or local network/);
});

test("the In render after the call names the URL the answer came from: a redirect to a loopback address gets the line", async () => {
    // A self-approving caller's fetch follows a redirect unjudged, so the card, drawn before the request, could not
    // know; the In render's target is the URL the answer came from.
    const go = "https://example.com/go";
    const redirected = await fetchIn("loc7", { arguments: { url: go }, renderIn: { type: "action", verb: "fetch", target: "http://127.0.0.1/landing" } });
    assert.match(redirected, /127\.0\.0\.1\/landing/, "setup: the In render names the final URL");
    assert.equal(LOCAL_LINE.exec(redirected)?.[1], "127.0.0.1", redirected);
    const pub = await fetchIn("loc8", { arguments: { url: go }, renderIn: { type: "action", verb: "fetch", target: "https://example.com/landing" } });
    assert.match(pub, /example\.com\/landing/, "setup: the In render names the final URL");
    assert.doesNotMatch(pub, /machine or local network/);
});

test("upgrade: a step an older build stored, whose render has no new field, draws the line from its URL", async () => {
    // What a build before this one wrote for a fetch_url step: the action render, nothing about the address.
    const text = await fetchIn("loc9", {
        arguments: { url: "http://nas.local/share" }, result: "Fetched http://nas.local/share — HTTP 200, type: text.",
        renderIn: { type: "action", verb: "fetch", target: "http://nas.local/share", note: "full page" },
    });
    assert.equal(LOCAL_LINE.exec(text)?.[1], "nas.local", text);
});

// --- a decided step afterwards: reused grants, denials and focus mode ------------------------------------

// Focus mode reads the run as a conversation. A tool call is kept OPEN after you decide so the result fills
// in on the same cell — right when you are debugging, wrong when you are reading: every approval would
// permanently widen the transcript, which is the thing focus mode exists to narrow. A CODE step is the exception
// while it runs: a program it starts asks next, and that card needs its code above it. It folds once it settles.
test("focus mode: a decided code step stays open while it runs and collapses once it settles; outside focus mode it stays open", async () => {
    const run = async (focus) => {
        const w = await loadSidebarWorld(focus ? { local: { ml_debug_focus: true } } : undefined);
        await w.dispatch(agentStart("fm", "fetch stuff"));
        await w.dispatch(grantStep("fm"));
        w.shadow.querySelector(".row").click();
        await w.tick();
        // An awaiting step auto-unfurls, so you review the call before deciding — true in both modes.
        assert.ok(!w.shadow.querySelector(".astep-preview"), "a gate is open before you decide");
        w.window.postMessage = () => {};
        w.shadow.querySelector(".astep-approve .appr-btn:not(.remember)").click();
        await w.tick();
        const whileRunning = !w.shadow.querySelector(".astep-preview");   // a preview line only shows while COLLAPSED
        await w.dispatch(agentStep("fm", 1, { seq: 1, tool: "exec", arguments: { js: "1" }, pending: false, result: "ok", approval: "user" }));
        // The fold waits a moment after the result lands (so the result is seen), then animates, on a timer in the component:
        // give it its beat, past that wait, instead of counting ticks.
        for (let i = 0; i < 80 && !w.shadow.querySelector(".astep-preview"); i++) { await w.tick(); await new Promise((r) => setTimeout(r, 40)); }
        return { whileRunning, settled: !w.shadow.querySelector(".astep-preview") };
    };
    const debug = await run(false);
    assert.deepEqual(debug, { whileRunning: true, settled: true }, "debugging: it stays open and the Out fills in there");
    const reading = await run(true);
    assert.equal(reading.whileRunning, true, "reading: the code stays above whatever it asks next");
    assert.equal(reading.settled, false, "reading: it collapses back to its one-line preview once it settles");
});

// --- the decided card leaves when its own fold has run, not on a clock ---

// jsdom draws no animation, so the card's fold is a stand-in: `getAnimations` on the folding card answers one animation whose
// `finished` the test settles. A timer counted from the click (220 ms under a 400 ms fold) unmounted the card half-folded on a
// loaded machine. In chat-two-execs.spec.mjs that removed the running animation by which rule 4b excuses a jump drawn in the
// same frame; the jump itself, from a long main-thread task, is drawn with or without the cut.
const foldWorld = async (anims, step = grantStep("fold")) => {
    const w = await loadSidebarWorld({ local: { ml_debug_focus: true } });
    w.window.Element.prototype.getAnimations = function () { return this.classList?.contains("astep-approve") && this.classList.contains("closing") ? anims : []; };
    await w.dispatch(agentStart("fold", "fetch stuff"));
    await w.dispatch(step);
    w.shadow.querySelector(".row").click();
    await w.tick();
    w.window.postMessage = () => {};
    w.shadow.querySelector(".astep-approve .appr-btn:not(.remember)").click();
    await w.tick();
    return w;
};

test("focus mode: a decided code step's card stays while its fold runs, past any fixed beat, and leaves when the fold ends", async () => {
    let settle;
    const fold = { playState: "running", finished: new Promise((r) => { settle = r; }) };
    const w = await foldWorld([fold]);
    assert.ok(w.shadow.querySelector(".astep-approve.closing"), "the card folds");
    await new Promise((r) => setTimeout(r, 450));   // past the old 220 ms beat and the 400 ms the fold is drawn over
    await w.tick();
    assert.ok(w.shadow.querySelector(".astep-approve.closing"), "a fold that has not finished keeps its card, whatever the clock says");
    settle(fold);
    await w.tick();
    await w.tick();
    assert.equal(w.shadow.querySelector(".astep-approve"), null, "the card goes once its fold has run");
});

test("focus mode: a decided card with nothing animating (reduced motion, a surface that does not fold it) leaves at once", async () => {
    const w = await foldWorld([]);
    await w.flush();   // past the frame Preact runs effects after: well inside main's 220 ms hold
    assert.equal(w.shadow.querySelector(".astep-approve"), null, "no fold to wait for, so no card held");
});

test("focus mode: a decided step with no code collapses on close()'s beat, and its card stays until the card's own fold has run", async () => {
    // In calm a fetch_url gate does not hold its body open, and the card is drawn outside the body: close() folding the step
    // shut used to clear `fading` too, unmounting the card on the body's 400 ms whatever its own fold had reached.
    let settle;
    const fold = { playState: "running", finished: new Promise((r) => { settle = r; }) };
    const url = "https://x.test/a.json";
    const w = await foldWorld([fold], agentStep("fold", 1, { seq: 1, pending: true, awaitingApproval: true, tool: "fetch_url", arguments: { url }, renderIn: { type: "action", verb: "fetch", target: url } }));
    assert.ok(w.shadow.querySelector(".astep-approve.closing"), "the card folds");
    await new Promise((r) => setTimeout(r, 450));   // past close()'s 400 ms
    await w.tick();
    assert.equal(w.shadow.querySelector(".astep.tool .astep-body"), null, "the step collapsed on its own beat");
    assert.ok(w.shadow.querySelector(".astep-approve.closing"), "the card is still folding: the body's beat does not end it");
    settle(fold);
    await w.tick();
    await w.tick();
    assert.equal(w.shadow.querySelector(".astep-approve"), null, "the card goes once its fold has run");
});

test("reused-grant step: a readonly exec that re-read a cached URL shows a collapsed 'reused a grant' note", async () => {
    const w = await loadSidebarWorld();
    const url = "https://x.test/servers.json";
    await w.dispatch(agentStart("ru", "reuse a fetch"));
    await w.dispatch(agentStep("ru", 1, { seq: 1, tool: "exec", arguments: { js: `ml.fetch("${url}").json` }, result: "[…]", approval: "readonly", reused: [{ kind: "fetch-url", detail: url }] }));
    w.shadow.querySelector(".row").click();
    await w.tick();
    const head = [...w.shadow.querySelectorAll(".astep.tool .astep-head")].find(h => /exec/.test(h.textContent));
    head.click();
    await w.tick();
    const reused = w.shadow.querySelector(".astep-reused");
    assert.ok(reused, "the reused-grant disclosure renders on the step");
    assert.match(reused.textContent, /Reused a grant you approved/i);
    assert.match(reused.querySelector(".reused-why").textContent, /1 URL/, "deterministic summary of what was reused");
    // Collapsed by default; the exact URL is in the (expandable) list.
    assert.match(reused.querySelector(".reused-list code").textContent, /servers\.json/);
});

test("reused-grant step: a python_exec that reused an approved Sheet renders it as a smart chip", async () => {
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("rs", "reuse a sheet"));
    await w.dispatch(agentStep("rs", 1, { seq: 1, tool: "python_exec", arguments: { code: "df.sum()" }, result: "42", approval: "sandbox", reused: [{ kind: "sheet", detail: "1AbCdEfGh" }] }));
    w.shadow.querySelector(".row").click();
    await w.tick();
    const head = [...w.shadow.querySelectorAll(".astep.tool .astep-head")].find(h => /python_exec/.test(h.textContent));
    head.click();
    await w.tick();
    const reused = w.shadow.querySelector(".astep-reused");
    assert.ok(reused, "the reused-grant disclosure renders");
    assert.match(reused.querySelector(".reused-why").textContent, /1 sheet/, "summarised as a sheet, not a URL");
    assert.ok(reused.querySelector(".reused-list .sheet-chip"), "the sheet renders as a smart chip (resolves its name)");
});

test("denying a gated step KEEPS its In render (the DONE's blank renderIn doesn't clobber the START's)", async () => {
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("dng", "click something"));
    // The awaiting-approval START carries the In preview (e.g. click's targeted @pt).
    await w.dispatch(agentStep("dng", 1, {
        seq: 1, pending: true, awaitingApproval: true, tool: "click",
        arguments: { selector: "@pt:ce6c8a40" },
        renderIn: { type: "elements", items: [{ path: "@pt:ce6c8a40" }] },
    }));
    // The DONE after DENIAL: result + approval, but NO renderIn/renderOut — the tool never ran.
    await w.dispatch(agentStep("dng", 1, {
        seq: 1, tool: "click", arguments: { selector: "@pt:ce6c8a40" },
        result: "Denied by the user. Do not retry this exact call; try another approach.", approval: "denied",
    }));
    w.shadow.querySelector(".row").click();
    await w.tick();
    const toolStep = w.shadow.querySelector(".astep.tool");
    toolStep.querySelector(".astep-head").click();
    await w.tick();
    // The In still renders the elements descriptor (not raw JSON) despite the blank DONE.
    assert.ok(toolStep.querySelector(".r-el"), "the In render persists after denial");
    assert.match(toolStep.querySelector(".r-el-path").textContent, /@pt:ce6c8a40/);
    assert.match(toolStep.textContent, /Denied by the user/, "the denial result still shows");
});

// Focus mode: read a run as a conversation. Every rule is a HIDE, never a restructure — the elements stay in
// the document, so search, copy and the export see the same transcript whichever way the toggle is set, and
// turning it off brings everything back. What must SURVIVE it is the point of the test: a run is a sequence of
// actions, so the tool names and their bodies are content, not chrome.
test("focus mode: quiets the machinery, keeps what happened, and is fully reversible", async () => {
    const w = await loadSidebarWorld();
    await w.dispatch(agentStart("f1", "find the login button", "qwen3:14b"));
    await w.dispatch(agentStep("f1", 1, { thought: "Let me look" }));
    await w.dispatch(agentStep("f1", 1, { tool: "exec", arguments: { js: "1" }, result: "a top navigation bar", approval: "readonly" }));
    await w.dispatch(agentResult("f1", "Top-right.", 2));
    w.shadow.querySelector(".row").click();
    await w.tick();

    // jsdom applies no stylesheet, so VISIBILITY is not observable here — the rules themselves are asserted
    // against a real browser in tests/e2e. What this checks is the contract the CSS rests on: the toggle sets
    // the attribute, and every element the rules name is still in the document either way.
    const present = (sel) => w.shadow.querySelectorAll(sel).length;
    const before = {
        step: present(".step-pill"), appr: present(".appr-badge"),
        you: present(".msg.user .who"), preview: present(".astep-preview"),
    };
    assert.ok(before.step && before.appr && before.you && before.preview, `all four are there to begin with (${JSON.stringify(before)})`);

    const btn = w.shadow.querySelector('[aria-label="Focus mode"]');
    assert.ok(btn, "the detail header offers the toggle");
    btn.click();
    await w.tick();

    assert.equal(w.shadow.documentElement.hasAttribute("data-focus"), true,
        "it rides a root attribute, so CSS owns all of it and no component learns about the mode");
    // The elements are still THERE — hidden by CSS, not removed. That is what keeps the export, a text search
    // and the toggle's own reversal reading the same document.
    assert.ok(w.shadow.querySelector(".step-pill"), "hidden, not deleted");
    assert.ok(w.shadow.querySelector(".appr-badge"), "hidden, not deleted");
    // …and what stays visible is everything that says what actually happened.
    assert.ok(w.shadow.querySelector(".astep.tool .tool-name"), "the tool name survives — it IS the transcript");
    assert.ok(w.shadow.querySelector(".utext"), "the user's own message survives");
    assert.match(w.shadow.body.textContent, /Top-right\./, "and the answer");

    btn.click();
    await w.tick();
    assert.equal(w.shadow.documentElement.hasAttribute("data-focus"), false, "off again");
});

// WHAT FOCUS MODE HIDES is a CSS question (jsdom applies no stylesheet), so the rules are read directly.
// The distinction it encodes: focus mode quiets CHROME — step counters, approval badges, provenance — and
// never the thing you came to do. Copying the answer is the reason you are reading it.
test("focus mode hides the raw toggle and the model pill, and KEEPS the copy button on a reply", () => {
    const css = sidebarCss();
    const hidden = css.split("\n").filter((l) => l.startsWith("html[data-focus]") && !l.includes("{ display: inline"));
    const named = (sel) => hidden.some((l) => l.includes(sel));
    assert.ok(named(".raw-btn"), "the raw toggle is chrome — hidden");
    assert.ok(named(".tt:has(> .model-name)"), "so is the model pill");
    assert.ok(named(".step-pill") && named(".appr-badge"), "…and the step counter and approval badge");
    // The copy button is hidden ONLY on the user's own bubble, where the row is repositioned as an overlay
    // and there is nothing to copy you did not just write.
    const copyRules = hidden.filter((l) => l.includes(".icon-btn"));
    assert.equal(copyRules.length, 1, "exactly one rule touches the copy button");
    assert.match(copyRules[0], /\.msg\.user\b/, "and it is scoped to the user's bubble, so a reply keeps its copy");
});

// --- python_install's card from the client side: what it draws, and what its approval carries back -------

// The client half: the card the gate decision draws, and the rows decideGate (pkgCardRows) puts on the
// approval. The worker-side suites (python-install, pkg-card) post SET_APPROVAL themselves, so only these
// rows notice a field renamed or a refusal drawn as approvable.
const PKG_ROWS = [
    { name: "attrs", version: "26.1.0", filename: "attrs-26.1.0-py3-none-any.whl", source: "lock", size: null, sha256: "b5f2e20d25fbeb55950af8cda6b5ef71d47e60872587d11ab6b6425b0d7c2c92" },
    { name: "six", version: "1.17.0", filename: "six-1.17.0-py2.py3-none-any.whl", source: "lock", size: null, sha256: "c6681057bd87fdec57e811b8e4007bad38deea284052817fa400d542c6423e2d" },
];
const pkgStep = (hash, verdict) => agentStep(hash, 1, {
    seq: 1, pending: true, awaitingApproval: true, tool: "python_install", arguments: { name: "attrs" },
    renderIn: { type: "packages", request: { name: "attrs" }, verdict },
});
const PKG_OK = { ok: true, files: PKG_ROWS, loaded: [], totalBytes: 0 };
const PKG_REFUSED = { ok: false, reason: "not-on-index", at: "attrs" };

/** Each drawn row as [filename, sha256], in order. */
const drawnRows = (root) => [...root.querySelectorAll(".pkg-row")].map((r) => [r.querySelector(".pkg-file").textContent, r.querySelector(".pkg-sha").textContent]);

for (const surface of ["sidebar step", "HUD card"]) {
    /** A world showing a python_install gate on `surface`, its root, and what the app posts to the shell. */
    const pkgWorld = async (hash, verdict) => {
        const w = await loadSidebarWorld();
        if (surface === "HUD card") await w.raw({ __mlSidebarSurface: "card" });
        await w.dispatch(agentStart(hash, "install attrs"));
        await w.dispatch(pkgStep(hash, verdict));
        if (surface === "sidebar step") { w.shadow.querySelector(".row").click(); }
        await w.flush();
        const posted = [];
        w.window.postMessage = (d) => posted.push(d);
        const root = surface === "HUD card" ? w.window.document : w.shadow;
        return { w, root, posted, approvals: () => posted.filter((m) => m.__mlSidebarApp === "approval") };
    };
    const footSel = surface === "HUD card" ? ".card-foot" : ".astep-approve";

    test(`python_install (${surface}): the card draws every file with its full sha256, and Approve posts exactly those rows as files`, async () => {
        const { root, approvals } = await pkgWorld(`pkok-${surface[0]}`, PKG_OK);
        assert.deepEqual(drawnRows(root), PKG_ROWS.map((r) => [r.filename, r.sha256]), "each file, in order, with its whole 64-hex digest");
        const approve = [...root.querySelectorAll(`${footSel} .appr-btn.yes`)].find((b) => !b.classList.contains("remember"));
        assert.ok(approve, "an approvable card offers Approve");
        approve.click();
        const [msg] = approvals();
        assert.ok(msg && msg.decision === true, "Approve posts an approval");
        assert.deepEqual(msg.files, PKG_ROWS, "the approval carries the rows the card drew, field for field");
    });

    test(`python_install (${surface}): Deny on an approvable card posts no files`, async () => {
        const { root, approvals } = await pkgWorld(`pkdn-${surface[0]}`, PKG_OK);
        root.querySelector(`${footSel} .appr-btn.no:not(.appr-deny-more)`).click();
        const [msg] = approvals();
        assert.ok(msg && msg.decision === false, "Deny posts a denial");
        assert.equal("files" in msg, false, "a denial carries no rows");
    });

    test(`python_install (${surface}): a refused card says why, and its footer offers Dismiss alone, which denies`, async () => {
        const { root, approvals } = await pkgWorld(`pkrf-${surface[0]}`, PKG_REFUSED);
        assert.ok(root.querySelector(".pkg-card.pkg-refused"), "the refusal is drawn");
        assert.equal(root.querySelector(".pkg-refused .pkg-reason").textContent, "not-on-index");
        assert.equal(root.querySelectorAll(".pkg-row").length, 0, "and no file rows");
        assert.equal(root.querySelector(`${footSel} .appr-btn.yes`), null, "no approving control at all");
        const buttons = [...root.querySelectorAll(`${footSel} .appr-btn`)];
        assert.deepEqual(buttons.map((b) => b.getAttribute("aria-label")), ["Dismiss"], "Dismiss is the only button");
        buttons[0].click();
        const [msg] = approvals();
        assert.ok(msg && msg.decision === false, "Dismiss denies");
        assert.equal("files" in msg, false);
    });
}

test("python_install (HUD card): Enter on a refused card approves nothing, and Esc dismisses it", async () => {
    const w = await loadSidebarWorld();
    await w.raw({ __mlSidebarSurface: "card" });
    await w.dispatch(agentStart("pkenter", "install attrs"));
    await w.dispatch(pkgStep("pkenter", PKG_REFUSED));
    await w.flush();
    const posted = [];
    w.window.postMessage = (d) => posted.push(d);
    w.window.dispatchEvent(new w.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await w.flush();
    assert.deepEqual(posted.filter((m) => m.__mlSidebarApp === "approval"), [], "Enter posts no decision on a refusal");
    w.window.dispatchEvent(new w.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const msgs = posted.filter((m) => m.__mlSidebarApp === "approval");
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].decision, false, "Esc dismisses");
});

test("python_install (HUD card): Enter on an approvable card approves with the drawn rows", async () => {
    const w = await loadSidebarWorld();
    await w.raw({ __mlSidebarSurface: "card" });
    await w.dispatch(agentStart("pkenterok", "install attrs"));
    await w.dispatch(pkgStep("pkenterok", PKG_OK));
    await w.flush();
    const posted = [];
    w.window.postMessage = (d) => posted.push(d);
    w.window.dispatchEvent(new w.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const [msg] = posted.filter((m) => m.__mlSidebarApp === "approval");
    assert.ok(msg && msg.decision === true);
    assert.deepEqual(msg.files, PKG_ROWS);
});

// --- a note on an approval, in the calm chat ---

test("an approval's note is drawn the same wherever it sits, and the calm chat quietens it: icon in the text's colour, a thicker grey rule", () => {
    const css = sidebarCss();
    assert.match(css, /(^|\n)\.appr-note \{[^}]*border-bottom: 1px solid color-mix\(in srgb, var\(--warn\)/, "unscoped, so the gallery shows it as the card does; amber elsewhere");
    assert.match(css, /html\[data-calm\] \.appr-note \{[^}]*border-bottom: 2px solid color-mix\(in srgb, var\(--fg\)/, "calm: thicker, greyscale");
    assert.match(css, /html\[data-calm\] \.appr-note svg \{[^}]*color: inherit/, "calm: the icon is the text's colour");
});
