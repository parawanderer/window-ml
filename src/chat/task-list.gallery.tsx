// task-list.gallery.tsx — the background-task page (`#/tasks`) in the component gallery, over the typed fixture feed:
// empty, one session, every status and stop cost, a gone session with a task that survives it, and a long list.
// Stop and Stop all are the fixture's stubs, and each call is written to the entry's log.

import { h, render } from "preact";
import { signal } from "@preact/signals";
import type { GalleryEntry, MountedEntry } from "../gallery/gallery-entry";
import { installServices, services } from "../sidebar/services";
import type { SessionKey, SessionSummary } from "../session/session-host";
import { TasksPage } from "./task-list";
import { demoTaskRows, fixtureTaskService, manyTaskRows } from "./task-fixture";
import type { TaskRow } from "./task-rows";

const NOW = 1_795_100_000_000;
const KEYS = { waiting: "laptop:3f9a0c21", chat: "laptop:7b21d4e8", gone: "laptop:0ddba115" };
const TITLES: Record<string, string> = { [KEYS.waiting]: "Cheapest AMS → LIS fare", [KEYS.chat]: "Back up the photos" };

/** Which rows a variant draws. */
type Variant = "empty" | "one session" | "every status" | "gone session" | "long list";

function rowsFor(v: Variant): TaskRow[] {
    const all = demoTaskRows(NOW, KEYS);
    switch (v) {
        case "empty": return [];
        case "one session": return all.filter((r) => r.owner.session === KEYS.waiting);
        case "every status": return all;
        case "gone session": return all.filter((r) => r.owner.gone);
        case "long list": return manyTaskRows(NOW, 200, 12);
    }
}

/** The index the page reads titles and the button's count from: the listed sessions, never the gone one. */
function indexFor(rows: TaskRow[]): ReadonlyMap<SessionKey, SessionSummary> {
    const m = new Map<SessionKey, SessionSummary>();
    for (const r of rows) {
        if (r.owner.gone || m.has(r.owner.session as SessionKey)) continue;
        const i = r.owner.session.lastIndexOf(":");
        m.set(r.owner.session as SessionKey, { id: { runtime: r.owner.session.slice(0, i), hash: r.owner.session.slice(i + 1) }, kind: "agent", status: "running",
            title: TITLES[r.owner.session] ?? `Session ${r.owner.session.slice(i + 1)}`, createdTs: NOW, lastTs: NOW, pendingApprovals: 0, saved: true } as SessionSummary);
    }
    return m;
}

/** The tasks page in the component gallery: one entry, a variant per fixture (empty, one session, every status, a gone session, a long list). */
export const gallery: GalleryEntry[] = [{
    id: "tasks-page",
    title: "Background tasks page",
    summary: "The #/tasks page over a fixture feed: a header per session, status and text filters, Stop and Stop all running.",
    groups: ["chat"],
    props: { variant: "every status" },
    variants: Object.fromEntries((["empty", "one session", "every status", "gone session", "long list"] as Variant[]).map((v) => [v, { variant: v }])),
    notes: "The rows are `task-fixture.ts`. Stop and Stop all call the fixture's stub, which marks the row cancelled; each call is logged. A Stop on a Python task asks first.",
    mount(el, props, api): MountedEntry {
        const before = services();
        const draw = (p: unknown) => {
            const rows = rowsFor(((p as { variant?: Variant })?.variant) ?? "every status");
            const feed = fixtureTaskService("laptop", rows, () => NOW);
            const cancel = feed.cancel;
            installServices({ ...before, tasks: feed.list, tasksRuntime: "laptop",
                cancelTask: async (s, run, id) => { api.log(`cancelTask ${s} ${run} ${id}`); return cancel(s, run, id); } });
            render(null, el);
            render(h(TasksPage, { store: { index: signal(indexFor(rows)) } }), el);
        };
        draw(props);
        return { update: draw, destroy: () => { render(null, el); installServices(before); } };
    },
}];
