// link-address.ts — what a `window-ml:` address names: the DevTools Settings panel's part of the chat page's
// addresses (docs/spec/LINKS.md), parsed by its parser (`parseRoute`, src/chat/route.ts), and formatted back.
//
// Pure, so the worker parses with it too: a surface that cannot open the panel (the HUD card) asks the worker to open
// the chat page at an address, and the worker accepts exactly the addresses a link resolves, never a URL.

import { parseRoute, formatRoute, type SummaryTab } from "./chat/route";
import type { TaskStatusName } from "./chat/task-rows";
import { parseSessionKey } from "./session/session-host";
import { type PanelTab, type MlConfig, SETTING_PLACES } from "./contract";

/** A view of the DevTools Settings panel a link can open: a tab, a section open on it, or one setting's row. */
export interface PanelRoute {
    tab: PanelTab;
    section?: string;
    /** the config key whose row is scrolled to and marked */
    setting?: keyof MlConfig;
    /** an element id to scroll to (the Backup block) */
    target?: string;
    /** a policy (by id) to open for editing on the Policies section. Never part of an address: a surface that cannot open
     *  the panel (the HUD card) opens the section only. */
    policy?: string;
}

/** Settings → Storage → Backup and restore: what the `settings/extension/backup` alias opens. Mirrors
 *  `BACKUP_TAB`/`BACKUP_BLOCK_ID` in settings.tsx, which this file does not import so a renderer stays light;
 *  tests/setting-places.test.js holds the copy to the panel it draws. */
export const BACKUP: PanelRoute = { tab: "appearance", section: "storage", target: "set-backup" };

/**
 * The panel view an address names, or null for anything this grammar does not know. Null is final for a link: the
 * model naming a place that is not there renders as its label. `parseRoute` falls back to a wider view for what it
 * does not know (an old URL still opens the page); a link does not, so an address is accepted only when it is
 * exactly the one its route formats back to: no query, fragment, unknown part or extra part.
 * @param address what follows `window-ml:`
 */
export function parseAddress(address: string): PanelRoute | null {
    if (!/^[A-Za-z0-9_/-]+$/.test(address)) return null;
    const hash = `#/${address}`;
    const r = parseRoute(hash);
    if (formatRoute(r) !== hash) return null;
    if (r.setting) return { ...SETTING_PLACES[r.setting as keyof MlConfig]!, setting: r.setting as keyof MlConfig };
    if (r.anchor === "backup") return { ...BACKUP };
    if (!r.panelTab) return null;
    return r.section ? { tab: r.panelTab, section: r.section } : { tab: r.panelTab };
}

/**
 * The address of a panel view: the inverse of `parseAddress`, so `formatAddress(parseAddress(a)!) === a` for every
 * address that parses. How a surface that cannot open the panel names the view to open elsewhere.
 * @param r the resolved view
 */
export function formatAddress(r: PanelRoute): string {
    if (r.setting) return `setting/${r.setting}`;
    if (r.target === BACKUP.target) return "settings/extension/backup";
    return r.section ? `settings/extension/${r.tab}/${r.section}` : `settings/extension/${r.tab}`;
}

/** A chat page view a link can name besides Settings: the tasks page (with one status preset), or a session's view with
 *  its summary page open on a tab. */
export type ViewRoute = { main: "tasks"; status?: TaskStatusName } | { session: string; summary?: SummaryTab };

/**
 * The chat page view an address names (`tasks`, `tasks/running`, `s/<runtime:hash>`, `s/<runtime:hash>/summary/tasks`), or
 * null. Exact, as `parseAddress` is: an unknown tab, an unknown status or any extra part is null, where the same hash opens
 * the nearest view. The key may be written with its ':' bare or encoded; a key holding a '/' is written with %2F. Which
 * sessions a link may open is the surface's to check (LINKS.md, threat 5: only one it already lists); this says only what
 * the address names.
 * @param address what follows `window-ml:`
 */
export function parseViewAddress(address: string): ViewRoute | null {
    if (!/^[A-Za-z0-9_.:%/-]+$/.test(address)) return null;
    const hash = `#/${address}`;
    let r;
    try { r = parseRoute(hash); } catch { return null; }   // a malformed %-escape
    let canonical: string;
    try { canonical = decodeURIComponent(hash); } catch { return null; }
    if (decodeURIComponent(formatRoute(r)) !== canonical) return null;
    if (r.main === "tasks") return r.status ? { main: "tasks", status: r.status } : { main: "tasks" };
    if (r.session && !r.main && parseSessionKey(r.session)) return r.summary ? { session: r.session, summary: r.summary } : { session: r.session };
    return null;
}
