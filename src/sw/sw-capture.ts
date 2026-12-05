// sw-capture.ts — a screenshot of the tab that asked for it, never of another tab that happens to be showing.

import { refuseIfCovered, tabCovered, privacyRefusal, PrivacyRefused } from "./sw-privacy";

/** Why a tab that is not showing gets no screenshot: without the debugger, the browser shoots whatever its window shows. */
export const NOT_SHOWING = "Can't screenshot this tab: it isn't the one showing in its window, and without the debugger a screenshot is of whatever tab is showing. Switch to it, or turn on \"Debugger-based actions and user scripts\" in window.ml Settings → Advanced.";

/**
 * `captureVisibleTab` for one tab. It takes a WINDOW and shoots the tab that window shows, so it is taken only while
 * `tabId` is that tab, and thrown away if the window showed another tab at any point while it was taken.
 * @param tabId the tab the screenshot is for (the sender's own)
 * @param opts the image format (PNG by default)
 * @returns the image as a data URL
 * @throws {@link NOT_SHOWING} when the tab is not the one showing, before or during the capture; or the browser's error
 */
export async function captureOwnTab(tabId: number, opts: { format: "png" | "jpeg"; quality?: number } = { format: "png" }): Promise<string> {
    // Privacy mode (PRIVACY_MODE.md, gate 3), before anything is read of the tab: a refusal after the `active` check below
    // would tell whether the covered tab is the one in front.
    await refuseIfCovered("capture", tabId);
    const before = await chrome.tabs.get(tabId);
    if (!before.active) throw new Error(NOT_SHOWING);
    let switched = false;
    const onActivated = (info: { tabId: number; windowId: number }): void => { if (info.windowId === before.windowId) switched = true; };
    chrome.tabs.onActivated.addListener(onActivated);
    try {
        let shot: string;
        // A capture that fails while the window shows another tab fails about THAT tab: its error is not the page's to read.
        try { shot = await chrome.tabs.captureVisibleTab(before.windowId, opts); }
        catch (e) {
            const now = switched ? null : await chrome.tabs.get(tabId).catch(() => null);
            if (switched || !now?.active || now.windowId !== before.windowId) throw new Error(NOT_SHOWING);
            throw e;
        }
        const after = await chrome.tabs.get(tabId).catch(() => null);
        if (switched || !after?.active || after.windowId !== before.windowId) throw new Error(NOT_SHOWING);
        return shot;
    } finally {
        chrome.tabs.onActivated.removeListener(onActivated);
    }
}

/** How many times a capture that hit captureVisibleTab's quota (about two calls a second) is retried before its error stands. */
export const CAPTURE_RETRIES = 5;

/** The wait between those retries: just over the quota's one-second window, so the next try clears it. */
export const CAPTURE_RETRY_MS = 550;

/**
 * `captureVisibleTab` for a caller with no tab of its own (an extension page): it shoots whatever the window shows, so it
 * is refused when that tab is covered by privacy mode (gate 3), checked before and after the shot.
 * @returns the image as a data URL
 * @throws {@link PrivacyRefused} when the tab showing is covered
 */
export async function captureShowingTab(): Promise<string> {
    const showing = async (): Promise<number | undefined> => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []))[0]?.id;
    const refuse = async (): Promise<void> => {
        const id = await showing();
        // No tab to name is covered only by "all tabs"; a tab is covered by either.
        if (await tabCovered(id)) { privacyRefusal("capture", { tabId: id }); throw new PrivacyRefused("capture"); }
    };
    await refuse();
    const shot = await chrome.tabs.captureVisibleTab({ format: "png" });
    await refuse();
    return shot;
}
