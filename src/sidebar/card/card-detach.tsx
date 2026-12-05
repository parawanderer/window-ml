// card-detach.tsx — the run card's "Detach from this tab" menu item: the run goes on with no tab.

import { useState } from "preact/hooks";
import { services } from "../services";
import { cursorTipOn } from "../ui-kit";

/**
 * The card menu's "Detach from this tab" item: the run goes on with no tab (DETACH_RUN), and the person talks to it on the
 * chat page. Drawn only where the surface offers `detachRun`. A queued answer shows the worker's sentence under the item
 * and keeps the menu open; a refusal shows its error the way "bring a session here" does.
 * @gallery {"hash":"a1","detach":"fn"}
 * @group card
 * @param props.hash the run to detach
 * @param props.detach the service to call, for the gallery; omitted, `services().detachRun`
 * @param props.onDone called when the run was detached at once, so the menu can close
 */
export function DetachItem({ hash, onDone, detach }: { hash: string; onDone: () => void; detach?: (hash: string) => ReturnType<NonNullable<ReturnType<typeof services>["detachRun"]>> }) {
    const [busy, setBusy] = useState(false);
    const [err, setErr] = useState("");
    const [info, setInfo] = useState("");
    const call = detach ?? services().detachRun;
    if (!call) return null;
    const go = async () => {
        setBusy(true); setErr(""); setInfo("");
        const r = await call(hash);
        if ("error" in r) { setBusy(false); setErr(r.error); }
        else if (r.queued) setInfo(r.queued);   // busy stays so a second click cannot queue it again
        else { setBusy(false); onDone(); }
    };
    return (
        <>
            <button class="menu-item" role="menuitem" disabled={busy} {...cursorTipOn("The session goes on with no tab: talk to it on the chat page.")} onClick={() => void go()}>Detach from this tab</button>
            {err ? <div class="card-cmp-err">{err}</div> : null}
            {info ? <div class="card-bring-empty" role="status">{info}</div> : null}
        </>
    );
}
