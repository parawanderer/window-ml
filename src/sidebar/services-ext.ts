// The services seam (services.ts) as the EXTENSION'S frames implement it: the in-page sidebar, the DevTools panel
// and the Commander HUD card, which all run `sidebar-app` in an extension iframe. These are the same calls the
// shared components used to make inline: the background over `chrome.runtime`, and the frame's parent (the
// content-script shell, or panel.ts) over `postMessage`. The parent can prove a message came from this extension
// iframe, which is what makes an approval posted this way unforgeable by the page.
import { hintSession } from "../contract/contract-run";
import { config, sessionMap, surface, view } from "./store";
import { formatAddress, type PanelRoute } from "../link-address";
import { bareHash, type SidebarServices, type SideCallRequest, type SideCallResult } from "./services";
import { residentNow } from "./resource/panel-facts";
import { downloadBlob } from "./export/download";
import { printInFrame } from "./export/print-frame";
import { toHost } from "./parent-channel";
import { askScan } from "./scan-ask";
import { SESSIONS_PORT } from "../session/session-server";


/** A utility-model call through the background's `FETCH_LLM`, tagged as a side task about the session. */
function sideCall(req: SideCallRequest): Promise<SideCallResult> {
    // A TITLE is the session's, not this frame's: the worker answers with the one it keeps, so the sidebar, the
    // DevTools panel, the corner card and the chat page cannot each name the same run differently.
    if (req.purpose === "title") return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage({ type: "SESSION_TITLE", payload: { hash: bareHash(req.session), messages: req.messages } },
                (resp: { data?: string | null; error?: string } | undefined) => {
                    if (chrome.runtime.lastError || !resp || resp.error) resolve({ ok: false, error: resp?.error || chrome.runtime.lastError?.message || "no response" });
                    else resolve({ ok: true, content: resp.data ?? "" });
                });
        } catch (e) {
            resolve({ ok: false, error: String((e as Error)?.message || e) });
        }
    });
    return new Promise((resolve) => {
        try {
            chrome.runtime.sendMessage(
                { type: "FETCH_LLM", payload: {
                    messages: req.messages, extend: "utility", maxTokens: req.maxTokens, think: false,
                    ...(req.schema ? { schema: req.schema } : {}),
                    hint: { session: hintSession(bareHash(req.session)) },
                } },
                (resp: { data?: unknown; error?: string; usage?: { requestId?: string } } | undefined) => {
                    if (chrome.runtime.lastError || !resp || resp.error) {
                        resolve({ ok: false, error: resp?.error || chrome.runtime.lastError?.message || "no response" });
                        return;
                    }
                    resolve({ ok: true, content: String(resp.data ?? ""), requestId: resp.usage?.requestId });
                },
            );
        } catch (e) {
            resolve({ ok: false, error: String((e as Error)?.message || e) });
        }
    });
}

/** The extension frames' services. Installed by `app.tsx` before it renders. */
export const extensionServices: SidebarServices = {
    sideCall,
    // Without a utility model, `extend: "utility"` falls back to the (expensive) main model, and someone who has not
    // set one has not asked for glosses.
    sideCalls: () => !!config.value.utilityModel.trim(),
    bench: true,
    // The shell forwards it to the background as SET_APPROVAL, having checked it came from this iframe.
    answerApproval: (hash, seq, decision, persist, feedback, ask, files) => toHost({ __mlSidebarApp: "approval", hash, seq, decision, persist, feedback, ...(ask !== undefined ? { ask } : {}), ...(files !== undefined ? { files } : {}) }),
    // The shell, or the DevTools panel, forwards it as SET_START_APPROVAL, having checked it came from this frame.
    answerStart: (requestId, decision) => toHost({ __mlSidebarApp: "startDecision", requestId, decision }),
    // Written here, by the person's click in this extension frame: never through change_setting or a message a page can send.
    revealsAllow: async (program) => {
        const had = await new Promise<unknown>((r) => chrome.storage.sync.get({ shellRevealsAllow: [] }, (o) => r(o.shellRevealsAllow)));
        const list = Array.isArray(had) ? had.filter((x): x is string => typeof x === "string") : [];
        if (!list.includes(program)) await chrome.storage.sync.set({ shellRevealsAllow: [...list, program] });
    },
    // A post to the page, which answers nothing: what goes wrong from there shows in the run itself.
    // An agent run takes files with any message: one the worker built holds each as an `@file:` pointer, and one a page
    // built takes text files whole, its refusal of a PDF said in the run's step list (sw-run-start.ts). A chat here is
    // a page's, which frames no file.
    acceptsFiles: (hash) => sessionMap.get(hash)?.kind === "agent",
    acceptsPdf: (hash) => sessionMap.get(hash)?.kind === "agent",
    sendToSession: async (hash, text, images, files, _progress, asIs) => { toHost({ __mlSidebarApp: "sessionSend", hash, text, images, ...(files?.length ? { files } : {}), ...(asIs?.length ? { asIs } : {}) }); return { ok: true }; },
    // This frame is an extension page, so the worker answers it (SCAN_TURN is an extension sender's only).
    scanTurn: (texts) => askScan(texts),
    cancelSession: (hash) => toHost({ __mlSidebarApp: "sessionCancel", hash }),
    continueSession: (hash, maxSteps) => toHost({ __mlSidebarApp: "continueRun", hash, ...(maxSteps ? { maxSteps } : {}) }),
    // This frame is attached to the tab the run is in: if it were gone, so would this panel be.
    canContinue: () => true,
    // Straight to the worker, which proves the sender is this extension frame and moves to the tab the frame sits in.
    bringable: () => new Promise((resolve) => {
        try { chrome.runtime.sendMessage({ type: "LIST_BRINGABLE" }, (resp: { data?: unknown } | undefined) => resolve(Array.isArray(resp?.data) ? resp.data : [])); }
        catch { resolve([]); }
    }),
    bringHere: (hash) => new Promise((resolve) => {
        try { chrome.runtime.sendMessage({ type: "MOVE_RUN", payload: { runId: hash } }, (resp: { data?: unknown; error?: string } | undefined) => resolve(resp?.data ? { ok: true, ...(typeof (resp.data as { queued?: unknown }).queued === "string" ? { queued: (resp.data as { queued: string }).queued } : {}) } : { error: resp?.error || "The session was not brought here." })); }
        catch (e) { resolve({ error: (e as Error)?.message || String(e) }); }
    }),
    // Straight to the worker, which answers only an extension frame on the run's own tab.
    detachRun: (hash) => new Promise((resolve) => {
        try { chrome.runtime.sendMessage({ type: "DETACH_RUN", payload: { runId: hash } }, (resp: { data?: unknown; error?: string } | undefined) => resolve(resp?.data ? { ok: true, ...(typeof (resp.data as { queued?: unknown }).queued === "string" ? { queued: (resp.data as { queued: string }).queued } : {}) } : { error: resp?.error || "The session was not detached." })); }
        catch (e) { resolve({ error: (e as Error)?.message || String(e) }); }
    }),
    stillLive: () => true,   // this panel is attached to the tab that holds the run; its reduction IS the runtime's
    // This panel polls the box itself, so it has the reading; `residentNow` answers `undefined` until the
    // first /api/ps lands, which is the right answer rather than "cold".
    modelResident: (_session, model) => residentNow(model),
    highlight: (ref) => toHost({ __mlHighlight: ref }),
    openLightbox: (src) => toHost({ __mlLightbox: src }),
    // `noopener` is not politeness here: without it the opened page gets a handle on this one, and this one is the
    // extension's own surface.
    openLink: (url) => { window.open(url, "_blank", "noopener,noreferrer"); },
    hostAccess: {
        has: async (pattern) => {
            if (typeof chrome === "undefined" || !chrome.permissions?.contains) return true;   // nothing to ask: say granted, so no note shows
            try { return await chrome.permissions.contains({ origins: [pattern] }); } catch { return true; }
        },
        request: async (pattern) => {
            if (typeof chrome === "undefined" || !chrome.permissions?.request) return;
            try { await chrome.permissions.request({ origins: [pattern] }); } catch { /* dismissed, or an older Chrome: the fetch returns the actionable error */ }
        },
    },
    sheetTitle: (id) => new Promise((resolve) => {
        try { chrome.runtime.sendMessage({ type: "FETCH_SHEET_TITLE", payload: { id } }, (resp: { data?: string } | undefined) => resolve(resp?.data || null)); }
        catch { resolve(null); }
    }),
    priceCalls: (calls) => new Promise((resolve) => {
        try { chrome.runtime.sendMessage({ type: "PRICE_CALLS", payload: { calls } }, (resp: { data?: import("../spend/price-book").CallCost[] } | undefined) => resolve(Array.isArray(resp?.data) ? resp.data : null)); }
        catch { resolve(null); }
    }),
    connectSessions: () => chrome.runtime.connect({ name: SESSIONS_PORT }),
    // Loaded on the click, not with this file: Settings is the whole settings view, and what loads the services
    // (the code-block tools under Node, among others) must not pull it in.
    findSetting: (query) => { void import("./settings/settings").then((m) => { m.searchSettings(query); view.value = { name: "settings" }; }); },
    // The HUD card is this same app in its own frame, and draws no Settings: there the worker opens the chat page at
    // that view, or focuses it where it is open (OPEN_CHAT_PAGE, docs/spec/LINKS.md). Read at the click, since the
    // surface is set by message.
    openAddress: (route: PanelRoute) => {
        if (surface.value !== "card") { void import("./settings/settings").then((m) => m.openPanelRoute(route)); return; }
        try { chrome.runtime.sendMessage({ type: "OPEN_CHAT_PAGE", payload: { address: formatAddress(route) } }); }
        catch { /* no runtime channel: the click does nothing */ }
    },
    savePref: (key, value) => { try { chrome.storage.local.set({ [key]: value }); } catch { /* no chrome in a bare render */ } },
    saveFile: (name, data) => downloadBlob(name, data),
    // Print from a REAL browser tab via the background, NOT this frame: `window.print()` is suppressed for a frame
    // inside DOCKED DevTools, so the PDF export silently did nothing there while the markdown one worked (that
    // downloads through an `<a download>`). `chrome.runtime.sendMessage` reaches the background from every extension
    // frame, so no surface detection is needed; the background opens print.html in a normal tab that renders, prints
    // and closes itself. The in-frame print stays as the fallback for a degraded context with no runtime channel.
    printDoc: (html) => {
        try { chrome.runtime.sendMessage({ type: "PRINT_SESSION", payload: { html } }); }
        catch { printInFrame(html); }
    },
    appVersion: (() => { try { return chrome.runtime.getManifest().version; } catch { return null; } })(),
    assetUrl: (path) => { try { return chrome.runtime.getURL(path); } catch { return path; } },
    // The panel holds a run's whole log in the worker's ring already: there is no earlier page to ask for.
    loadEarlier: null,
    // Every extension frame is extension-origin, so it opens the same value store the service worker writes, and decodes
    // the bytes with the parsers the preview came from. Reads only: the budget never applies.
    storedTable: typeof indexedDB === "undefined" ? null : async (key, opts) => {
        const [{ ValueStore }, { storedColumns }] = await Promise.all([import("../pointers/value-store"), import("../table/table-data")]);
        const { row, blob } = await new ValueStore({ budgetBytes: () => Number.POSITIVE_INFINITY }).get(key);
        return storedColumns(await blob.arrayBuffer(), row.format, opts.columns, { delimiter: opts.delimiter, headerless: opts.headerless });
    },
};
