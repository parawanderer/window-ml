// popup-site.gallery.ts — a MOCKUP of the toolbar popup's "This site" block, redesigned, before it is built: the popup's own
// tokens and its header and Manage card as context, then the site as one card with two segmented choices and "bring a
// session here" (MOVE_RUN.md shape (a), as the HUD offers it). Static: nothing here talks to the worker.

import type { GalleryEntry, MountedEntry } from "./gallery-entry";

/** One session "bring a session here" offers, as `LIST_BRINGABLE` answers. */
interface Bringable { title: string; host: string; age: string; running?: boolean }

/** The mockup's props: the site's state as the worker reports it, and whether the bring list is open. */
interface SiteMockProps {
    theme: "dark" | "light";
    origin: string;
    access: "unknown" | "session" | "always" | "denied";
    /** For an origin neither allowed nor denied: hidden from it, or it may ask. */
    presence: "hidden" | "ask";
    agents: "off" | "ask" | "always" | "denied";
    selfApprove: boolean;
    bringOpen: boolean;
    sessions: Bringable[];
}

const SESSIONS: Bringable[] = [
    { title: "Summarise the pricing table", host: "shop.example.com", age: "10 min" },
    { title: "Watch the build log", host: "ci.example.com", age: "1 min", running: true },
    { title: "Find the cheapest flight to Lisbon in March and compare the layovers", host: "flights.example.org", age: "1 h" },
];

const BASE: SiteMockProps = {
    theme: "dark", origin: "https://github.com", access: "always", presence: "hidden", agents: "off",
    selfApprove: false, bringOpen: false, sessions: SESSIONS,
};

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

const ICON = {
    globe: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>`,
    bring: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12h12M11 6l6 6-6 6"/><path d="M20 4v16"/></svg>`,
    chevron: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>`,
    lock: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>`,
    puzzle: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M10 4a2 2 0 1 1 4 0v2h4v4h-2a2 2 0 1 0 0 4h2v4h-4v-2a2 2 0 1 0-4 0v2H6v-4h2a2 2 0 1 0 0-4H6V6h4z"/></svg>`,
    chat: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 12a8 8 0 1 1 3.5 6.6L4 20l1.2-3.6A8 8 0 0 1 4 12z"/></svg>`,
    gear: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1"/></svg>`,
};

const CSS = /* css */ `
.pm { --bg:#1e1f24; --panel:#27272a; --panel-2:#3f3f46; --panel-2-hover:#52525b; --border:#3f3f46; --fg:#e4e4e7;
  --fg-dim:#a1a1aa; --fg-faint:#71717a; --accent:#6366f1; --ok:#4ade80; --err:#f87171; --warn:#fbbf24;
  --card-border:rgba(255,255,255,.10); --radius:13px;
  width:340px; box-sizing:border-box; padding:14px; background:var(--bg); color:var(--fg);
  font:13px system-ui,-apple-system,sans-serif; }
.pm[data-theme=light] { --bg:#fff; --panel:#f4f4f5; --panel-2:#e4e4e7; --panel-2-hover:#d4d4d8; --border:#d4d4d8;
  --fg:#18181b; --fg-dim:#52525b; --fg-faint:#a1a1aa; --ok:#16a34a; --err:#dc2626; --warn:#b45309; --card-border:rgba(0,0,0,.09); }
.pm button { font:inherit; color:inherit; cursor:pointer; }
.pm svg { width:16px; height:16px; flex:none; }
.pm-head { display:flex; align-items:center; justify-content:space-between; margin-bottom:12px; }
.pm-head h1 { font-size:14px; margin:0; display:flex; gap:7px; align-items:center; }
.pm-head h1::before { content:"🤖"; font-size:16px; }
.pm-icons { display:flex; gap:2px; color:var(--fg-faint); }
.pm-icons span { padding:6px; display:inline-flex; }
.pm-card { border:1px solid var(--card-border); border-radius:var(--radius); padding:11px 12px; margin-bottom:10px; }
.pm-card-h { color:var(--fg-dim); margin:0 0 8px; }
.pm-hint { font-size:11px; color:var(--fg-faint); }
.pm-k { color:var(--fg); font-weight:600; }
.pm-btn { padding:6px 12px; border:none; border-radius:6px; background:var(--panel-2); }
.pm-manage-row { display:flex; gap:8px; align-items:center; }
.pm-manage-row .pm-hint { flex:1; }
.pm-sep { border-top:1px solid var(--border); margin:10px 0; }

/* the site card */
.st-id { display:flex; align-items:center; gap:8px; min-width:0; }
.st-id .st-globe { color:var(--fg-faint); }
.st-origin { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; }
.st-origin .st-scheme { color:var(--fg-faint); font-weight:400; }
.st-pill { display:inline-flex; align-items:center; gap:5px; padding:2px 8px; border-radius:999px; font-size:11px;
  background:var(--panel); color:var(--fg-dim); white-space:nowrap; }
.st-pill i { width:6px; height:6px; border-radius:50%; background:currentColor; }
.st-pill.ok { color:var(--ok); } .st-pill.warn { color:var(--warn); } .st-pill.err { color:var(--err); }
.st-rows { display:grid; grid-template-columns:auto 1fr; gap:10px 10px; align-items:center; margin-top:12px; }
.st-label { color:var(--fg-dim); font-size:12px; }
.seg { display:flex; gap:2px; padding:2px; border-radius:9px; background:var(--panel-2); border:1px solid var(--border); }
.seg button { flex:1; border:none; background:transparent; color:var(--fg-dim); font-size:12px; font-weight:600;
  padding:4px 0; border-radius:7px; }
.seg button:not(.on):hover { color:var(--fg); }
.seg button.on { color:var(--fg); background:var(--panel); box-shadow:0 1px 3px rgba(0,0,0,.28); }
.pm[data-theme=light] .seg button.on { background:#fff; box-shadow:0 1px 2px rgba(0,0,0,.15); }
.st-note { grid-column:2; margin-top:-5px; font-size:11px; color:var(--fg-faint); line-height:1.4; }
.st-note a, .st-link { color:var(--fg-dim); text-decoration:underline; text-decoration-color:var(--border);
  text-underline-offset:2px; cursor:pointer; white-space:nowrap; }
.st-note a:hover, .st-link:hover { color:var(--fg); }
.st-fixed { font-size:12px; color:var(--fg-dim); line-height:1.45; }
.st-fixed svg { width:13px; height:13px; vertical-align:-2px; margin-right:4px; }
.st-bring { display:flex; align-items:center; gap:8px; width:100%; margin:12px 0 0; padding:8px 0 0;
  border:none; border-top:1px solid var(--border); background:none; text-align:left; color:var(--fg); }
.st-bring .st-bring-t { flex:1; }
.st-bring .st-count { font-size:11px; color:var(--fg-faint); }
.st-bring .st-chev { color:var(--fg-faint); transition:transform .15s; }
.st-bring[aria-expanded=true] .st-chev { transform:rotate(90deg); }
.st-list { margin-top:6px; display:flex; flex-direction:column; gap:2px; }
.st-row { display:flex; flex-direction:column; gap:1px; padding:6px 8px; border:none; border-radius:7px;
  background:none; text-align:left; }
.st-row:hover { background:var(--panel); }
.st-row-t { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.st-row-m { font-size:11px; color:var(--fg-faint); }
.st-row-m .live { color:var(--ok); }
`;

/** The access choice's note, under the segmented control. */
function accessNote(p: SiteMockProps): string {
    if (p.access === "session") return "Until the browser restarts.";
    if (p.access === "always") return "";
    return p.presence === "ask"
        ? `It can see window.ml and ask you for access. <a>Hide it</a> · <a>Deny</a>`
        : `Its calls are refused, and it sees nothing of window.ml. <a>Let it ask</a> · <a>Deny</a>`;
}

const AGENT_NOTE: Record<SiteMockProps["agents"], string> = {
    off: "", ask: "Each start asks you first.", always: "Starts agents without asking.", denied: "",
};

/** The pill beside the origin: one word for where the site stands. */
function pill(p: SiteMockProps): string {
    if (p.access === "denied") return `<span class="st-pill err"><i></i>Denied</span>`;
    if (p.access === "always") return `<span class="st-pill ok"><i></i>Allowed</span>`;
    if (p.access === "session") return `<span class="st-pill ok"><i></i>This session</span>`;
    return p.presence === "ask" ? `<span class="st-pill warn"><i></i>Can ask</span>` : `<span class="st-pill"><i></i>Off</span>`;
}

const seg = (opts: [string, boolean][]) => `<div class="seg" role="radiogroup">${opts.map(([l, on]) => `<button role="radio" aria-checked="${on}" class="${on ? "on" : ""}">${l}</button>`).join("")}</div>`;

function render(p: SiteMockProps): string {
    const u = (() => { try { return new URL(p.origin); } catch { return null; } })();
    const origin = u ? `<span class="st-scheme">${esc(u.protocol)}//</span>${esc(u.host)}` : esc(p.origin);
    const allowed = p.access === "always" || p.access === "session";
    let rows = "";
    if (p.access === "denied") {
        rows += `<span class="st-label">Access</span><span class="st-fixed">Refused, and it can't ask again. <a class="st-link">Stop denying</a></span>`;
    } else {
        rows += `<span class="st-label">Access</span>${seg([["Off", !allowed], ["Session", p.access === "session"], ["Always", p.access === "always"]])}`;
        const n = accessNote(p);
        if (n) rows += `<span class="st-note">${n}</span>`;
    }
    if (allowed) {
        if (p.selfApprove) rows += `<span class="st-label">Agents</span><span class="st-fixed">${ICON.lock}Approves its own actions. <a class="st-link">Settings</a></span>`;
        else if (p.agents === "denied") rows += `<span class="st-label">Agents</span><span class="st-fixed">Denied: it can't ask. <a class="st-link">Stop denying</a></span>`;
        else {
            rows += `<span class="st-label">Agents</span>${seg([["Off", p.agents === "off"], ["Ask", p.agents === "ask"], ["Always", p.agents === "always"]])}`;
            if (AGENT_NOTE[p.agents]) rows += `<span class="st-note">${AGENT_NOTE[p.agents]}</span>`;
        }
    }
    const list = p.bringOpen ? `<div class="st-list" role="listbox">${p.sessions.length ? p.sessions.map((s) => `<button class="st-row" role="option"><span class="st-row-t">${esc(s.title)}</span><span class="st-row-m">${s.running ? `<span class="live">running · </span>` : ""}${esc(s.host)} · ${esc(s.age)} ago</span></button>`).join("") : `<span class="pm-hint" style="padding:6px 8px">No other session to bring here.</span>`}</div>` : "";
    return `<div class="pm" data-theme="${p.theme}">
  <div class="pm-head"><h1>window.ml</h1><div class="pm-icons"><span>${ICON.puzzle}</span><span>${ICON.chat}</span><span>${ICON.gear}</span></div></div>
  <div class="pm-card"><div class="pm-card-h">Manage</div>
    <div class="pm-manage-row"><div class="pm-hint"><b class="pm-k">Agent runs.</b> Stop every background run and clear any that would auto-resume: the panic button for a run you can't reach.</div><button class="pm-btn">Stop all</button></div>
    <div class="pm-sep"></div>
    <div class="pm-manage-row"><div class="pm-hint"><b class="pm-k">VRAM.</b> Nothing loaded.</div><button class="pm-btn">Free VRAM</button><button class="pm-btn">↻</button></div>
  </div>
  <div class="pm-card st">
    <div class="st-id"><span class="st-globe">${ICON.globe}</span><span class="st-origin">${origin}</span>${pill(p)}</div>
    <div class="st-rows">${rows}</div>
    <button class="st-bring" aria-expanded="${p.bringOpen}"><span class="st-globe">${ICON.bring}</span><span class="st-bring-t">Bring a session here</span><span class="st-count">${p.sessions.length || ""}</span><span class="st-chev">${ICON.chevron}</span></button>
    ${list}
  </div>
</div>`;
}

const v = (o: Partial<SiteMockProps>): SiteMockProps => ({ ...BASE, ...o });

/** The popup site-block mockup as a gallery entry: every access and agent state, the bring list open and empty, and light. */
export const gallery: GalleryEntry[] = [{
    id: "popup-site-mock",
    title: "Popup: This site (mockup)",
    summary: "A redesign of the toolbar popup's site block: one card, access and agents as segmented choices, and bring a session here.",
    groups: ["popup", "mockup"],
    props: BASE,
    variants: {
        "allowed, agents off": v({}),
        "allowed, agents ask": v({ agents: "ask" }),
        "this session, agents always": v({ access: "session", agents: "always" }),
        "self-approving": v({ selfApprove: true }),
        "agents denied": v({ agents: "denied" }),
        "off, hidden": v({ access: "unknown" }),
        "off, can ask": v({ access: "unknown", presence: "ask" }),
        "denied": v({ access: "denied" }),
        "bring list open": v({ agents: "ask", bringOpen: true }),
        "bring list empty": v({ bringOpen: true, sessions: [] }),
        "light, bring open": v({ theme: "light", agents: "ask", bringOpen: true }),
    },
    notes: [
        "A mockup: static HTML in the popup's tokens, nothing wired. The header and Manage card are the popup's today, for context.",
        "- Access is one choice of three (Off, Session, Always), so Revoke is choosing Off. Deny, Let it ask and Hide are the Off state's own links; Denied replaces the choice with a line and Stop denying.",
        "- Agents shows only while access is on, as the popup does now. Self-approval and a denied level are set elsewhere, so they read as a line, not a choice.",
        "- Bring a session here is the HUD's list (card-bring.tsx, MOVE_RUN.md shape (a)). From the popup the worker must take the destination as the popup's active tab, since a popup has no `sender.tab`.",
    ].join("\n"),
    mount(el: HTMLElement, props: unknown): MountedEntry {
        const style = document.createElement("style");
        style.textContent = CSS;
        const host = document.createElement("div");
        el.append(style, host);
        const draw = (p: unknown) => { host.innerHTML = render({ ...BASE, ...(p as Partial<SiteMockProps>) }); };
        draw(props);
        return { update: draw, destroy: () => { style.remove(); host.remove(); } };
    },
}];
