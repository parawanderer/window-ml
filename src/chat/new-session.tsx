// STARTING OR RESUMING A SESSION FROM THE CHAT PAGE: the list header's `+`, the small form behind it, and the same
// form with the message taken out for picking a saved run back up (docs/spec/CHAT_PAGE.md). Until this, every session
// in the list had been started somewhere else — a console call, a page script, the HUD — and the page could only
// answer what already existed.
//
// Starting and resuming ask the same question about WHERE, which is why the picker is one component: a resume is a
// navigation from the agent's side, so offering it a different set of places to go than a fresh run would be a
// difference with nothing behind it.
//
// Rendered by capability, like everything else here: a runtime offers "new chat" only where `capabilities.chat` says
// it can, "new agent run" only where `capabilities.agent` does, and the tab picker only where `capabilities.tabs`
// does. A phone talking to a headless box gets a chat form and no tabs, without this file knowing what a box is.
import type { ComponentChildren } from "preact";
import { STEP_BUDGETS } from "../agent/step-budget";
import { useEffect, useRef, useState } from "preact/hooks";
import type { AgentTarget, RuntimeInfo, TabGroupInfo, TabInfo } from "../session/session-host";
import { truncate } from "../sidebar/format";
import type { ChatStore } from "./chat-store";
import { Dialog } from "../sidebar/dialog";
import type { ChatExtras } from "./extras";
import { mayStart } from "./grants";
import { NO_TAB_ROW_DETACH, NO_TAB_TIP, noTabTipDetach, TabPicker } from "./tab-picker";
import { blankStartState } from "./blank-start";
import { BlankStartDialog } from "./blank-start-dialog";
import { IconInfo, IconWarn } from "../sidebar/icons";
import { cursorTipPlain } from "../sidebar/ui-kit";
import { lastTargets, rememberTarget, type RememberedTarget } from "./view-mode";

/** What a new session can be. */
export type StartKind = "chat" | "agent";

/**
 * The runtimes this device may start `kind` on: it can, and this client is allowed to ask. THIS CLIENT'S OWN RUNTIME
 * COMES FIRST, so a session started from a page in a browser that is itself a runtime runs there unless another is
 * picked: the first in the host's list was whichever machine happened to be listed first. The rest keep the host's order.
 */
export function startableOn(store: ChatStore, kind: StartKind): RuntimeInfo[] {
    const can = store.runtimes.value.filter((rt) => mayStart(rt, kind));
    return [...can.filter((rt) => store.isLocal(rt.id)), ...can.filter((rt) => !store.isLocal(rt.id))];
}

/** The compose button, in the list's header and on the rail: it opens the start page (start-page.tsx), on Agent
 *  where some runtime can run one. Nothing at all where no runtime offers either kind. `icon` replaces the `+`. */
export function StartMenu({ store, onPick, icon }: { store: ChatStore; onPick: (kind: StartKind) => void; icon?: ComponentChildren }) {
    const kinds: StartKind[] = (["agent", "chat"] as const).filter((k) => startableOn(store, k).length > 0);
    if (!kinds.length) return null;
    return (
        <button class="tt chat-start hbtn" aria-label="New session" onClick={() => onPick(kinds[0])}>
            {icon ?? "+"}<span class="tt-pop" role="tooltip">New session</span>
        </button>
    );
}

/** Where a run goes: an open tab, or a new one. Shared by a fresh run and a resume, which ask the same question. */
export interface TargetPick {
    /** the command's `target`, built from whatever is currently chosen */
    target(): AgentTarget;
    /** is there something to go to? (a tab chosen, or a new tab, which always is) */
    ready: boolean;
    /** the form rows, to drop into a form */
    fields: preact.JSX.Element | null;
    /** the same choice as one compact control, for a composer's row */
    inline: preact.JSX.Element | null;
    /** the line under the row, never in it: the page a NEW tab opens at, where one is being picked, or what a run with
     *  no tab can and cannot do, where "No tab" is */
    urlField: preact.JSX.Element | null;
    /** is a NEW tab what is currently chosen? (the one target whose page has to be opened, and so permitted) */
    blank: boolean;
    /** the page a new tab would open, where one was NAMED here. Empty means "whatever the runtime's setting says",
     *  which is the only case a client can be told about in advance. */
    url: string;
    /** point a new-tab run at `url`. For an answer to "that page cannot be opened": the chooser picks another. */
    useUrl(url: string): void;
    /** send the chooser back to the runtime's open tabs, which need no page opened and so no permission. */
    useTabs(): void;
}

/**
 * The WHERE half of both forms. A runtime with no tabs at all (a box) is never asked the question, and its form
 * offers no tab to run on: the tabs are the runtime's, so they are asked for per runtime and re-asked when it changes.
 */
/**
 * What a remembered pick means among the tabs open NOW: the same tab if its id is still open on the same site, else a tab
 * at exactly the address it showed (a browser restart gives every tab a new id), else nothing, and the caller makes its
 * usual first guess. The site is checked with the id because after a restart an old id can name some other tab, and
 * starting an agent on a page nobody picked is the mistake this must not make. A new tab is always there to go back to.
 * @param r the pick remembered for this runtime, if any
 * @param tabs the runtime's open tabs, as `tabs.list` just answered
 * @returns the tab to choose, `"blank"` for a new tab, `"none"` for no tab, or null for no remembered choice that still holds
 */
export function rememberedTab(r: RememberedTarget | undefined, tabs: readonly TabInfo[]): number | "blank" | "none" | null {
    if (!r) return null;
    if ("blank" in r) return "blank";
    if ("none" in r) return "none";
    const origin = (u: string): string | null => { try { return new URL(u).origin; } catch { return null; } };
    const same = tabs.find((t) => t.tabId === r.tabId);
    if (same && origin(same.url) !== null && origin(same.url) === origin(r.url)) return same.tabId;
    return tabs.find((t) => t.url === r.url)?.tabId ?? null;
}

/**
 * The tab the start page offers first: the last pick made here or the last tab the person was on, whichever is MORE
 * RECENT. The visit is the newest `lastAccessed` among the listed tabs (the runtime lists no page of ours). A pick with no
 * `pickedAt` (stored before it was kept) is older than any visit. With no `lastAccessed` anywhere the remembered pick
 * stands, as before. The pick still has to hold (`rememberedTab`).
 * @param r the pick remembered for this runtime, if any
 * @param tabs the runtime's open tabs, as `tabs.list` just answered
 * @returns the tab to choose, `"blank"` for a new tab, `"none"` for no tab, or null to make the usual first guess
 */
export function firstTab(r: RememberedTarget | undefined, tabs: readonly TabInfo[]): number | "blank" | "none" | null {
    const back = rememberedTab(r, tabs);
    let visit: TabInfo | undefined;
    for (const t of tabs) if (typeof t.lastAccessed === "number" && t.lastAccessed > (visit?.lastAccessed ?? 0)) visit = t;
    if (!visit) return back;
    if (back !== null && r?.pickedAt !== undefined && r.pickedAt >= visit.lastAccessed!) return back;
    return visit.tabId;
}

/** `remember`: offer the last tab picked on this runtime again (`lastTargets`) and remember each new pick. The start
 *  page and the resume dialog share it: either pick is where the person last wanted an agent on that machine. `noTab`: offer
 *  "No tab" too, where the runtime starts runs with no page (`capabilities.detached`); the start page's, since a resume
 *  with no tab is not built (TABLESS_RUN.md, step 4). `fromTab`: the page chip's form for a run that HAS a tab: "No tab" is offered
 *  where the runtime says `capabilities.detachTab`, as a full row, and chosen it targets `{ kind: "detached", fromTab: true }`. */
export function useTargetPick(store: ChatStore, rt: RuntimeInfo | undefined, enabled: boolean, extras?: ChatExtras, remember = false, noTab = false, fromTab = false): TargetPick {
    const offersNoTab = fromTab ? !!rt?.capabilities?.detachTab : noTab && !!rt?.capabilities?.detached;
    const [where, setWhere] = useState<"tab" | "blank" | "none">("tab");
    const [tabId, setTabId] = useState<number | null>(null);
    const [url, setUrl] = useState("");
    const [tabs, setTabs] = useState<TabInfo[] | null>(null);
    const [groups, setGroups] = useState<TabGroupInfo[]>([]);
    const [withheld, setWithheld] = useState(0);
    const wantsTabs = enabled && !!rt?.capabilities?.tabs;
    // Asked when the runtime changes, and again each time the picker opens: tabs open and close while this page sits,
    // and an icon that was still on its way the first time is there the second. A refresh keeps the list it has on
    // screen until the new one lands, rather than flashing "Loading".
    const seq = useRef(0);
    const load = (fresh: boolean) => {
        if (!wantsTabs || !rt) { setTabs(null); return; }
        const n = ++seq.current;
        if (fresh) setTabs(null);
        void store.send({ type: "tabs.list", runtime: rt.id }, { quiet: true }).then((r) => {
            if (n !== seq.current) return;
            if (!r.ok && !fresh) return;   // a refresh that failed leaves the last good list
            const list = r.ok ? r.data.tabs : [];
            setGroups(r.ok ? r.data.groups ?? [] : []);
            setWithheld(r.ok ? r.data.withheld ?? 0 : 0);
            setTabs(list);
            // The first list picks whichever is more recent: the last tab picked here (if still open) or the last tab
            // visited (`firstTab`), else the tab showing in the first window. A refresh NEVER moves a choice: a chosen tab that has closed stays chosen and says so (`closed`),
            // because silently switching to whichever tab is in front would start an agent on a page nobody picked.
            // A remembered "No tab" counts only where it is still offered; elsewhere the usual first guess is made. Never on
            // the page chip's form for a run that HAS a tab (`fromTab`): there "No tab" is a detach, a different act from
            // the start page's "start with no page", so one never becomes the other's default.
            const remembered = fresh && remember ? firstTab(lastTargets.peek()[rt.id], list) : null;
            const back = remembered === "none" && (!offersNoTab || fromTab) ? null : remembered;
            setTabId((id) => (typeof back === "number" ? back
                : id != null && (!fresh || list.some((t) => t.tabId === id)) ? id : list.find((t) => t.active)?.tabId ?? list[0]?.tabId ?? null));
            if (fresh && back === "none") setWhere("none");
            else if (fresh && (back === "blank" || !list.length)) setWhere("blank");
            else if (typeof back === "number") setWhere("tab");
        });
    };
    // A TAB BELONGS TO ONE MACHINE, so nothing about the target survives a change of device. Keeping the id meant the
    // pill read "That tab closed · pick another" about a tab that is open and perfectly fine on the machine you had
    // just left — and on a runtime with no tabs at all there was no list coming that could ever clear it. It goes back
    // to a new tab rather than to that device's active tab: picking one machine's foreground page because you chose
    // the machine is a second choice nobody made. What was TYPED stays, since a URL is not a tab.
    //
    // Deps are the runtime OBJECT, not its id: a worker restart re-announces the same `local` under a new object, and
    // that is the only signal that a tab opened while the port was down has to reach this list. A different runtime is
    // a full ask (and a dropped choice); the same one arriving again is a refresh, so the list on screen stays until
    // the new one lands instead of flashing "Loading tabs…".
    const lastRt = useRef<string | undefined>(rt?.id);
    const loaded = useRef(false);
    useEffect(() => {
        const first = !loaded.current;
        loaded.current = true;
        // `first` is not an id change: the mount's own `rt` is not a device switch, and forcing "A new tab" there
        // dropped a perfectly good first list's choice.
        const idChanged = !first && lastRt.current !== rt?.id;
        if (idChanged) { lastRt.current = rt?.id; setWhere("blank"); setTabId(null); }
        load(first || idChanged);
        return () => { seq.current++; };
    }, [rt, wantsTabs]);

    // TABS OPEN WHILE THIS PAGE SITS, and opening one means leaving it: another tab, another window. So the list is
    // asked again when the page is shown again or its window takes focus back, as well as when the picker opens, and
    // the pill and the list are current by the time anyone looks. A refresh, so a choice made stays made.
    useEffect(() => {
        if (!wantsTabs) return;
        const again = (): void => { if (document.visibilityState === "visible") load(false); };
        window.addEventListener("focus", again);
        document.addEventListener("visibilitychange", again);
        return () => { window.removeEventListener("focus", again); document.removeEventListener("visibilitychange", again); };
    }, [rt, wantsTabs]);

    const closed = where === "tab" && tabId != null && !!tabs && !tabs.some((t) => t.tabId === tabId);
    // "No tab" chosen on a runtime that stopped offering it (a device switch, an older runtime): a new tab instead.
    const none = where === "none" && offersNoTab;
    return {
        target: () => (none ? (fromTab ? { kind: "detached", fromTab: true } : { kind: "detached" }) : where === "tab" && tabId != null ? { kind: "tab", tabId } : { kind: "blank", ...(url.trim() ? { url: url.trim() } : {}) }),
        ready: none || where === "blank" || where === "none" || (tabId != null && !closed),
        blank: where === "blank" || (where === "none" && !none),
        url: url.trim(),
        useUrl: (u) => { setWhere("blank"); setUrl(u); },
        useTabs: () => { setWhere("tab"); },
        fields: enabled ? (
            <>
                <label class="chat-new-field" data-field="where"><span>Where</span>
                    <select value={where} onChange={(e: any) => setWhere(e.target.value)}>
                        <option value="tab" disabled={!tabs?.length}>{tabs?.length ? "An open tab" : "An open tab (none)"}</option>
                        <option value="blank">A new tab</option>
                    </select>
                </label>
                {where === "tab" ? (
                    <label class="chat-new-field" data-field="tab"><span>Tab</span>
                        <select value={tabId ?? ""} onChange={(e: any) => setTabId(Number(e.target.value))} disabled={!tabs}>
                            {tabs === null ? <option>Loading…</option>
                                : tabs.map((t) => <option key={t.tabId} value={t.tabId}>{truncate(t.title || t.url, 70)}</option>)}
                        </select>
                    </label>
                ) : (
                    <label class="chat-new-field" data-field="page"><span>Page</span>
                        <input type="url" value={url} placeholder="https://… (or the runtime's own start page)"
                            onInput={(e: any) => setUrl(e.target.value)} />
                    </label>
                )}
            </>
        ) : null,
        inline: enabled ? (
            <>
                <TabPicker tabs={tabs} groups={groups} value={none ? "none" : where === "tab" && tabId != null ? tabId : "blank"} noTab={offersNoTab} {...(fromTab ? { noTabRow: NO_TAB_ROW_DETACH } : {})}
                    onOpen={() => load(false)}
                    loading={wantsTabs && tabs === null}
                    runtime={rt?.id}
                    groupsGrant={rt ? extras?.fix?.(rt.id, "tab-groups") : null}
                    withheld={withheld}
                    sitesGrant={rt ? extras?.fix?.(rt.id, "site-access") : null}
                    groupsHint="Group names and colours need a browser permission, given on the computer these tabs are on."
                    onChange={(v) => {
                        if (v === "blank" || v === "none") setWhere(v); else { setWhere("tab"); setTabId(v); }
                        if (remember && rt && !(fromTab && v === "none")) rememberTarget(rt.id, v === "blank" ? { blank: true } : v === "none" ? { none: true } : { tabId: v, url: tabs?.find((t) => t.tabId === v)?.url ?? "" });
                    }} />
            </>
        ) : null,
        // A LINE OF ITS OWN, not another item in the pills' row. It is the only control there that grows, so it took
        // the room and left the device, the tab and the model reading "Desk …", "New t…", "qwen3:3…" — four labels
        // cut to nothing so a placeholder could keep its width. It is also the rarest thing on the row now that a new
        // tab has a page to open without being told one, which makes it the wrong thing to charge the others for.
        // Said in the form, not only in the row's tip: what a run with no page gets is what decides whether to pick it.
        urlField: enabled && none ? <p class="chat-pick-note" data-field="no-tab">{fromTab ? noTabTipDetach(rt?.capabilities?.releaseGraceMin) : NO_TAB_TIP}</p>
            : enabled && (where === "blank" || where === "none") ? (
            <input class="chat-pick-url" type="url" value={url} aria-label="Page to open" placeholder="https://… (optional)"
                onInput={(e: any) => setUrl(e.target.value)} />
        ) : null,
    };
}

/** What a resumed or attached run keeps and loses: the resume dialog's info tip, and its description. */
/** The same text, for the page chip's "No tab" choice on a run that has a tab (`fromTab`): it leaves the tab rather than moving to another. */
const DETACH_CARRIES = "The same run, not a new one: it keeps its hash and its history. The tab it leaves keeps its page and the approvals given in it; the run takes its Python names, its saved values and its own policies with it.";
const RESUME_CARRIES = "The same run, not a new one: it keeps its hash and its history, and carries straight on from what it had said, on the page you pick. It does not carry over live references to elements on the old page, that page's state, cached fetches, tools a page script defined, or approval grants: consent belongs to the tab it was given in, and is asked again. The run's own policies (a URL you said to remember) come with it.";

/**
 * Pick a saved run back up on a page. The same WHERE the start form asks, with the message taken out: resuming takes
 * no turn, so there is nothing to type. What it will LOSE is one hover or press away on the info control, before it
 * happens rather than reported after: the runtime writes the same list into the transcript. It is not drawn by default,
 * since a paragraph read on every resume stops being read.
 *
 * It is a DIALOG over the session rather than a screen replacing it: this is a question about the run you are reading,
 * and the form used to take the transcript away to ask it — so deciding meant leaving, and changing your mind meant
 * finding the ×. It leaves the same way every other dialog here does (Escape, the backdrop, Cancel).
 */
export function ResumeSession({ store, rt, session, onResumed, onCancel, extras, attach, fromTab }: {
    store: ChatStore;
    rt: RuntimeInfo;
    session: { runtime: string; hash: string };
    onResumed: () => void;
    onCancel: () => void;
    /** what this device can fix here, for the permission a new tab may need (blank-start.ts) */
    extras?: ChatExtras;
    /** the page chip's form (TABLESS_RUN.md, "Resuming with no page"): put the run on the tab picked and take no turn,
     *  so no step budget is asked; the person's next message is the turn */
    attach?: boolean;
    /** the run HAS a tab: the form also offers "No tab: the next turn runs with no page" (`capabilities.detachTab`), which sends
     *  `target: { kind: "detached", fromTab: true }` */
    fromTab?: boolean;
}) {
    const [busy, setBusy] = useState(false);
    const [why, setWhy] = useState(false);
    // The budget it carries on with. A resume that re-homes a run and leaves it stopped is two presses for one
    // intention — you came here to make it go — so the form asks how far, and the answer is what makes it go.
    const [steps, setSteps] = useState<number>(STEP_BUDGETS[1]);
    const pick = useTargetPick(store, rt, true, extras, true, false, !!fromTab);
    const carries = fromTab && pick.target().kind === "detached" ? DETACH_CARRIES : RESUME_CARRIES;
    const [askingPage, setAskingPage] = useState(false);
    // THE SAME GATE THE START PAGE HAS. A resume lands on a page like any other run, so a runtime that may not open
    // the blank one cannot resume onto it either — and this dialog is where that bites hardest: a run whose tab has
    // closed, on a machine with no tabs left and no site access, has nowhere at all to go. Without this the button
    // was enabled and the resume simply failed, which is the dead end the start page stopped having.
    const grantOrigin = extras?.grantOrigin?.bind(extras);
    const canGrant = !!grantOrigin?.(rt.id, "https://x/*");
    const blocked = pick.blank && !pick.url ? blankStartState(rt, canGrant) : { kind: "ok" as const };
    const ready = pick.ready && blocked.kind === "ok";
    const resume = async (): Promise<void> => {
        if (!ready || busy) return;
        setBusy(true);
        try {
            // A refusal is already on screen as a notice, so the form stays as it is: pick somewhere else and retry.
            const r = await store.send({ type: "session.resume", session, target: pick.target(), ...(attach ? {} : { maxSteps: steps }) });
            if (r.ok) onResumed();
        } finally { setBusy(false); }
    };
    return (
        <Dialog onClose={onCancel} labelledBy="chat-res-h" describedBy="chat-res-p" wide>
            {/* What carries over is behind the info control: hover says it, a press (a phone has no hover) opens it
                under the picker. The dialog's description is the same text, so a screen reader still hears it. */}
            <div class="chat-dialog-title">
                <h2 id="chat-res-h">{attach ? "Pick a tab" : "Resume this run"}</h2>
                <button type="button" class="appr-info" aria-label="What carries over" aria-expanded={why} aria-controls="chat-res-p"
                    {...cursorTipPlain(carries)} onClick={() => setWhy(!why)}><IconInfo /></button>
            </div>
            {/* `inline`, not `fields`: the same pickers the start page uses, with the page's own icon on a tab and the
                group rail down its list. The `fields` pair is a native `<select>` each, which reads as a different
                product's form the moment it sits beside them. */}
            <div class="chat-dialog-form">
                <div class="chat-dialog-pick"><span class="chat-dialog-lead">{attach ? "Attach to" : "Resume on"}</span>{pick.inline}</div>
                {/* On its own row here too, and for the same reason: it is the widest thing either layout holds, and
                    beside the pill it squeezed the page's name to nothing. This dialog is also where it matters most
                    — a runtime with NO open tabs can only resume on a new one, so this is the whole answer then. */}
                {pick.urlField ? <div class="chat-dialog-pick">{pick.urlField}</div> : null}
                {blocked.kind !== "ok" ? (
                    <button class="chat-start-blocked" onClick={() => setAskingPage(true)}>
                        <IconWarn />A new tab needs permission
                    </button>
                ) : null}
                {askingPage && blocked.kind !== "ok" ? (
                    <BlankStartDialog state={blocked} onClose={() => setAskingPage(false)}
                        onUrl={(u) => pick.useUrl(u)} onTabs={() => { pick.useTabs(); setAskingPage(false); }}
                        {...(canGrant && grantOrigin ? { grant: (o: string) => (grantOrigin(rt.id, o) ?? (async () => false))() } : {})} />
                ) : null}
                {attach ? null : <div class="chat-dialog-pick"><span class="chat-dialog-lead">And give it</span>
                    <div class="chat-seg" role="radiogroup" aria-label="Steps to carry on with">
                        {STEP_BUDGETS.map((n) => (
                            <button key={n} type="button" role="radio" aria-checked={steps === n}
                                class={`chat-seg-opt${steps === n ? " on" : ""}`} onClick={() => setSteps(n)}>{n} steps</button>
                        ))}
                    </div>
                </div>}
                <p id="chat-res-p" class="chat-resume-lost" data-field="lost" hidden={!why}>{carries}</p>
            </div>
            <div class="chat-dialog-actions">
                <button class="btn" onClick={onCancel}>Cancel</button>
                <button class="btn primary" disabled={!ready || busy} onClick={() => void resume()}>{attach ? (fromTab && pick.target().kind === "detached" ? (busy ? "Detaching…" : "Detach") : busy ? "Attaching…" : "Attach") : busy ? "Resuming…" : "Resume and go"}</button>
            </div>
        </Dialog>
    );
}
