// route.ts — THE PAGE'S ADDRESSES: which view a URL names, and the URL for the view on screen, so a link can open the
// Devices tab or one session directly (`#/settings/devices`, `#/s/<runtime:hash>`). Pure, so the grammar is tested
// without a page.
//
// In the HASH, never the path: the extension's page is `chrome-extension://…/chat.html`, the phone app is served from
// its own bundle, and a static server has no fallback, so none of them can answer `/settings/devices`. A development
// server redirects such a path to its hash (tests/e2e/chat-shots.mjs). The old `#s=<key>` form still opens a session.
//
// The same grammar, minus the `#/`, is a `window-ml:` link's address (docs/spec/LINKS.md, "Addresses"), so a hash and a
// link cannot disagree about what an address means.

import type { SettingsAnchor, SettingsTab } from "./settings-page";
import { PANEL_SECTIONS, PANEL_TABS, SETTING_PLACES, type PanelTab } from "../contract/contract-config";
import { TASK_STATUSES, type TaskStatusName } from "./task-rows";

/** The views a URL can name. */
export type MainRoute = "search" | "settings" | "attention" | "tasks";

/** What a URL names: a session, or a main view (and, for settings, which tab and block), or one setting's row, or
 *  neither (the list). */
export interface Route {
    session?: string;
    /** With `session`: its summary page is open on this tab (`s/<runtime:hash>/summary/tasks`). */
    summary?: SummaryTab;
    main?: MainRoute;
    /** With `main: "tasks"`: the one status filter the address presets (`tasks/running`). */
    status?: TaskStatusName;
    tab?: SettingsTab;
    anchor?: SettingsAnchor;
    /** Under the Extension tab: a tab of the extension's settings view (`settings/extension/advanced`). */
    panelTab?: PanelTab;
    /** Under a panel tab: one of its sections (`settings/extension/advanced/shell`). */
    section?: string;
    /** One setting's row, by its config key (`setting/autoApproveReadonly`). */
    setting?: string;
}

const TABS: readonly SettingsTab[] = ["page", "runtimes", "devices", "extension", "housekeeping"];

/** The anchors each tab knows; one a tab does not list is dropped. */
const ANCHORS: Partial<Record<SettingsTab, readonly SettingsAnchor[]>> = { extension: ["backup"] };

/** A config key an address may name: one with a row in the DevTools Settings panel (`SETTING_PLACES`, LINKS.md). A
 *  key with no row (`ocrNumCtx`) has nowhere to open, so its address is the list. */
const isSettingKey = (k: string): boolean => Object.hasOwn(SETTING_PLACES, k);

/** The route a hash names. Anything it does not know is the list, never an error: an old or mistyped link still opens the page. */
export function parseRoute(hash: string): Route {
    const legacy = /^#s=(.+)$/.exec(hash);
    if (legacy) return { session: decodeURIComponent(legacy[1]) };
    const parts = hash.replace(/^#\/?/, "").split("/").filter(Boolean);
    // The key is ONE segment: `formatRoute` encodes it, so a key holding a "/" arrives as %2F. What may follow it is the
    // summary page and its tab; a step's address (`s/<key>/step/<n>`, LINKS.md) would fit beside it the same way.
    if (parts[0] === "s" && parts[1]) {
        const session = decodeURIComponent(parts[1]);
        if (parts[2] !== "summary") return { session };
        return { session, summary: SUMMARY_TABS.find((t) => t === parts[3]) ?? "summary" };
    }
    if (parts[0] === "search" || parts[0] === "attention") return { main: parts[0] };
    if (parts[0] === "tasks") {
        const status = TASK_STATUSES.find((x) => x === parts[1]);
        return status ? { main: "tasks", status } : { main: "tasks" };
    }
    if (parts[0] === "settings") {
        const tab = TABS.find((t) => t === parts[1]);
        if (!tab) return { main: "settings" };
        const anchor = ANCHORS[tab]?.find((a) => a === parts[2]);
        if (anchor) return { main: "settings", tab, anchor };
        const panelTab = tab === "extension" ? PANEL_TABS.find((t) => t === parts[2]) : undefined;
        if (!panelTab) return { main: "settings", tab };
        const section = PANEL_SECTIONS[panelTab].find((x) => x === parts[3]);
        return section ? { main: "settings", tab, panelTab, section } : { main: "settings", tab, panelTab };
    }
    if (parts[0] === "setting" && parts[1] && isSettingKey(parts[1])) return { setting: parts[1] };
    return {};
}

/** The hash for what is on screen. A main view wins over an open session, since it is drawn over it. */
export function formatRoute(r: Route): string {
    if (r.main === "settings") {
        if (!r.tab) return "#/settings";
        if (r.anchor && ANCHORS[r.tab]?.includes(r.anchor)) return `#/settings/${r.tab}/${r.anchor}`;
        if (r.tab !== "extension" || !r.panelTab || !PANEL_TABS.includes(r.panelTab)) return `#/settings/${r.tab}`;
        return r.section && PANEL_SECTIONS[r.panelTab].includes(r.section)
            ? `#/settings/${r.tab}/${r.panelTab}/${r.section}` : `#/settings/${r.tab}/${r.panelTab}`;
    }
    if (r.main === "tasks") return r.status && TASK_STATUSES.includes(r.status) ? `#/tasks/${r.status}` : "#/tasks";
    if (r.main) return `#/${r.main}`;
    if (r.setting && isSettingKey(r.setting)) return `#/setting/${r.setting}`;
    if (r.session && r.summary) {
        const tab = SUMMARY_TABS.includes(r.summary) ? r.summary : "summary";
        return `#/s/${encodeURIComponent(r.session)}/summary${tab === "summary" ? "" : `/${tab}`}`;
    }
    if (r.session) return `#/s/${encodeURIComponent(r.session)}`;
    return "";
}

/** The page's tabs, in the spec's order. The summary is home. */
export const SUMMARY_TABS = ["summary", "resources", "files", "access", "tasks"] as const;

/** One of the summary page's tabs, by name. */
export type SummaryTab = typeof SUMMARY_TABS[number];
