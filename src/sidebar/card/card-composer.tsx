// The off-mode card's Spotlight composer: the model-picker chip (ComposerModelBar) and the task-input
// card (ComposerCard) that starts/steers a run from the HUD. Extracted from hud-card.tsx; reads the shared
// composer signals from ./card-state and the shared attach/thumb bits from ./composer.
import { useState, useEffect, useRef } from "preact/hooks";
import { models, modelKinds, config, ollamaIds, rev, sessionMap, backendError } from "../store";
import { generatesText, producesEmbeddings } from "../../contract/contract-server";
import { IconChevron, IconEye, IconEyeOff } from "../icons";
import { useImageAttach, ThumbStrip, FileStrip } from "../transcript/composer";
import { services } from "../services";
import { ElementPill } from "../transcript/user-text";
import {
    composerModel, composerModelOpen, setComposerVision, COMMANDER_SCOPE, composerStream, composerMaxSteps, composerResolvedModel,
    composerOpen, composerElement, composerTarget, composerStarting, composerDraft, setDefaultModel,
    isOllamaModel,
} from "./card-state";
import { isCloudModel } from "../model";
import { visionChoices } from "../store";
import { visionFor, visionTip } from "../../vision-choice";
import { STEP_BUDGETS } from "../../agent/step-budget";
import { toHost } from "../parent-channel";
import { imagesRefusal, promptLine } from "../../contract/contract-run";
import { BringHereList, type Bringable } from "./card-bring";
import { TurnChips, useTurnScan } from "../transcript/turn-scan-ui";

// The composer's model control: a chip showing the run's model (the per-call pick, else the default) that
// opens a dropdown of the allowed models. Picking a row overrides the model FOR THIS RUN; the ★ persists it
// as the new default (SET_MODEL) — a testing shortcut so you rarely open Settings. A non-Ollama pick also
// gets an eye toggle for per-call native vision. Mirrors the Settings vision lock: Ollama auto-detects, so
// no toggle there.
export function ComposerModelBar() {
    const open = composerModelOpen.value;
    const sel = composerResolvedModel();
    const def = config.value.model || "";
    // The allowed set (LIST_MODELS already applied modelFilter) — but ALWAYS include the configured default:
    // a cloud default often isn't in the server's model list, and it'd be absurd to omit the model you're on.
    // Sorted A→Z so a long local list is scannable.
    //
    // EMBEDDING MODELS ARE NOT CHAT MODELS. This picker chooses who ANSWERS a task, and an embedding model
    // cannot answer anything — picking `embeddinggemma:300m` here spends a round trip to be told so, in a
    // list where it sits between two models that would have worked. The same predicate the Settings pickers
    // and the popup use, so the three cannot disagree about what a chat model is.
    //
    // `generatesText` fails OPEN and `producesEmbeddings` fails CLOSED, deliberately: a model we cannot
    // classify (a cloud id, an old server with no /api/show) stays offered, because dropping a model that
    // works is worse than listing one that does not. Only an AFFIRMATIVE "this embeds" removes a row.
    const chatOnly = (m: string) => {
        const caps = modelKinds.value[m] ?? null;
        return generatesText(caps) && !producesEmbeddings(caps);
    };
    const list = [...new Set(def ? [def, ...models.value.filter(chatOnly)] : models.value.filter(chatOnly))]
        .sort((a, b) => a.localeCompare(b));
    // Offer the native-vision toggle ONLY for an AFFIRMATIVELY non-Ollama model — provenance is unknown until
    // LIST_MODELS lands, and treating unknown as cloud made the eye flash in then out once the list loaded,
    // shoving the chip sideways (the "snap" on open). Unknown → no eye, no flash.
    const cloud = !!sel && isCloudModel(sel);
    const wrapRef = useRef<HTMLDivElement>(null);
    // Type-to-filter (contains-anywhere, case-insensitive) — a long local model list is a pain to scan.
    const [filter, setFilter] = useState("");
    const filterRef = useRef<HTMLInputElement>(null);
    const q = filter.trim().toLowerCase();
    const shown = q ? list.filter(m => m.toLowerCase().includes(q)) : list;
    // Close on any pointer-down outside the control (the iframe's own document — the menu floats over the body).
    useEffect(() => {
        if (!open) return;
        const onDown = (e: PointerEvent) => { if (!wrapRef.current?.contains(e.target as Node)) composerModelOpen.value = false; };
        document.addEventListener("pointerdown", onDown, true);
        return () => document.removeEventListener("pointerdown", onDown, true);
    }, [open]);
    // Reset the filter + focus the box each time the menu opens, so you can just type.
    useEffect(() => { if (open) { setFilter(""); const id = requestAnimationFrame(() => filterRef.current?.focus()); return () => cancelAnimationFrame(id); } }, [open]);
    const pick = (m: string) => { composerModel.value = m === def ? "" : m; composerModelOpen.value = false; };
    return (
        <div class="cmp-model" ref={wrapRef}>
            <button class="cmp-model-btn" type="button" aria-haspopup="listbox" aria-expanded={open}
                title="Model for this run — click to switch (★ sets your default)"
                onClick={() => (composerModelOpen.value = !open)}>
                <span class="cmp-model-name">{sel || "no model"}</span>
                <IconChevron />
            </button>
            {cloud ? (() => {
                const { on, chosen } = visionFor(visionChoices.value, COMMANDER_SCOPE, sel);
                return (
                    <button class={`cmp-vis${on ? " on" : ""}${chosen ? "" : " assumed"}`} type="button" aria-pressed={on}
                        aria-label={on ? "Native vision on for this model" : "Native vision off for this model"}
                        title={visionTip(on, chosen)}
                        onClick={() => setComposerVision(sel, !on)}>{on ? <IconEye /> : <IconEyeOff />}</button>
                );
            })() : null}
            {open ? (
                <div class="cmp-model-menu" role="listbox">
                    <input ref={filterRef} class="cmp-model-filter" type="text" value={filter} placeholder="Filter models…"
                        aria-label="Filter models"
                        onInput={e => setFilter((e.target as HTMLInputElement).value)}
                        onKeyDown={e => {
                            if (e.key === "Enter" && shown.length) { e.preventDefault(); pick(shown[0]); }
                            else if (e.key === "Escape") { e.preventDefault(); composerModelOpen.value = false; }
                        }} />
                    {list.length === 0
                        ? <div class="cmp-model-empty">No models loaded — check the server URL / API key in Settings.</div>
                        : shown.length === 0
                            ? <div class="cmp-model-empty">No models match "{filter.trim()}".</div>
                            : shown.map(m => {
                                const isSel = m === sel, isDef = m === def, tag = isOllamaModel(m) ? "ollama" : (ollamaIds.value ? "cloud" : "");
                                return (
                                    <div key={m} class={`cmp-model-row${isSel ? " sel" : ""}`} role="option" aria-selected={isSel}
                                        onClick={() => pick(m)}>
                                        <span class="cmp-model-row-name">{m}</span>
                                        {tag ? <span class={`cmp-model-tag ${tag}`}>{tag}</span> : null}
                                        <button class={`cmp-model-star${isDef ? " on" : ""}`} type="button"
                                            title={isDef ? "Your default model" : "Set as default model"}
                                            onClick={e => { e.stopPropagation(); setDefaultModel(m); }}>{isDef ? "★" : "☆"}</button>
                                    </div>
                                );
                            })}
                </div>
            ) : null}
        </div>
    );
}

// The Spotlight composer — the HUD morphed into a task input. Reuses the card's head/body/foot anatomy
// (same 🤖 in the same top-left spot as every other state) so it reads as the SAME blob reshaping, not a
// new panel. On send it posts `startRun` to the shell → the page runs a real ml.agent() (hash, resumable).
/**
 * The HUD composer card: the task input, or (after "Bring a session here") the list of sessions to move to this tab.
 * @gallery bring list {"bring": {"now": 1800000000000, "rows": [
 *   {"hash": "a1", "title": "Summarise the pricing table", "url": "https://shop.example.com/pricing", "lastTs": 1799999400000, "held": true},
 *   {"hash": "b2", "title": "Find the cheapest flight to Lisbon in March and compare the layovers across every airline listed on the results page", "url": "https://flights.example.org/search?q=lis", "lastTs": 1799996400000, "held": false},
 *   {"hash": "c3", "title": "Extract the changelog entries", "url": "https://docs.example.net/changelog", "lastTs": 1799900000000, "held": false},
 *   {"hash": "d4", "title": "Fill in the expense form", "url": "https://shop.example.com/expenses", "lastTs": 1799500000000, "held": false},
 *   {"hash": "e5", "title": "Watch the build log", "url": "https://ci.example.com/builds/42", "lastTs": 1799999900000, "held": true, "running": true}]}}
 * @group card
 * @param props.bring for the gallery: open on the bring list with these rows (read against `now`, searched for `query`) instead of the task input
 */
export function ComposerCard({ bring }: { bring?: { rows: Bringable[]; now?: number; query?: string } } = {}) {
    // A refused start comes back with what it took (`startRefused`): the text, the files and the reason, read once.
    const [back] = useState(() => { const d = composerDraft.peek(); composerDraft.value = null; return d?.refusal !== undefined ? d : null; });
    const [text, setText] = useState(back?.text ?? "");
    const [err, setErr] = useState(back?.refusal ?? "");   // pre-flight complaint (e.g. no model configured) — blocks the send
    const target = composerTarget.value;   // NEW run (default) vs APPEND to the open run
    // Files ride along as in the session composer. A NEW run is the worker's (`startUserRun` checks them as an "agent"
    // run, PDFs included); a follow-up asks the runtime that holds the run, as the session composer does.
    const appendTo = target.mode === "append" ? target.hash : "";
    const att = useImageAttach(() => back?.imgs ?? [], {
        files: { target: () => "agent", accepts: () => !appendTo || services().acceptsFiles(appendTo), acceptsPdf: () => !appendTo || services().acceptsPdf(appendTo), initial: () => back?.files ?? [] },
    });
    // Registered values in the draft (SECRET_HANDLES.md): chips with "send as is"; a detection never blocks the send.
    const scan = useTurnScan(text, att.docs, appendTo);
    const budget = composerMaxSteps.value;   // the step budget (persists across opens)
    // "Move session" (MOVE_RUN.md, "bring a session here"): the body lists this browser's sessions instead of the
    // task input, chosen by the header's second tab. A new task only, and only where the surface sits in a tab (the HUD).
    const [bringing, setBringing] = useState(!!bring);
    const canBring = target.mode === "new" && !!services().bringHere;
    const ref = useRef<HTMLTextAreaElement>(null);
    // Focus after a frame so the container's morph (and the shell's frame.focus) has landed.
    useEffect(() => { const id = requestAnimationFrame(() => ref.current?.focus()); return () => cancelAnimationFrame(id); }, []);
    const el = composerElement.value;   // right-click "ask about this" context, if any
    const appendRun = target.mode === "append" ? sessionMap.get(target.hash) : undefined;
    const close = () => { composerOpen.value = false; composerElement.value = null; composerTarget.value = { mode: "new" }; };
    const send = () => {
        const t = text.trim();
        const files = att.sendable, asIs = scan.asIs();
        if (!t && !att.imgs.length && !files.length && !el) return;   // allow an image-only, file-only OR element-only task
        if (imagesRefusal(att.imgs.length)) return;   // the strip says why
        // APPEND mode ("add to current run"): route to the open session — the page steers a running loop
        // (say) or starts a follow-up turn (run), and folds any element context into the message. No model
        // pre-flight (the run already resolved one). Optimistically flip it to working so the card morphs now.
        if (target.mode === "append") {
            toHost({ __mlSidebarApp: "sessionSend", hash: target.hash, text: t, images: att.imgs, ...(files.length ? { files } : {}), ...(asIs ? { asIs } : {}), elementContext: el || undefined });
            const s = sessionMap.get(target.hash);
            if (s) { s.status = "pending"; s.ended = false; s.lastTs = Date.now(); rev.value++; }
            close();
            return;
        }
        // Pre-flight: a HUD run with no model at all would flash the orb, then fail at the background's
        // prepareRequest with "No model configured". Catch it HERE instead — an inline nudge, so a fresh
        // install that hasn't picked a model gets an actionable message, not a cryptic failure. A per-call
        // pick counts, so this only fires when there's neither an override nor a configured default.
        // Backend down: block a NEW run — it would only fail (or retry fruitlessly). The health probe clears
        // `backendError` the instant the box answers again, re-enabling submission. (Steering/appending an
        // EXISTING run above is allowed — its next model call rides out the outage via the background's
        // network retry, so an ongoing run recovers.)
        if (backendError.value) { setErr("Backend unreachable — can't start a new run until the server is back (it re-enables automatically)."); return; }
        const model = composerModel.value.trim();   // "" = follow the configured default
        const resolved = composerResolvedModel();
        if (!resolved) { setErr("No model set. Pick one from the model menu above, or set a default in the extension settings."); return; }
        // Native-vision override only rides along for a non-Ollama pick with the eye toggled on (Ollama
        // vision is auto-detected, so we never send it there — the background resolves it). undefined ⇒
        // omitted ⇒ ml.agent's default routing (delegate to the reader model if one sees).
        const vision = (isCloudModel(resolved) && visionFor(visionChoices.value, COMMANDER_SCOPE, resolved).on) ? true : undefined;
        // Bridge the round-trip: show a "Starting…" pill until the run's first event arrives (the composer
        // flies back to the corner and is instantly working). Safety-cleared if the run never surfaces.
        const t0 = Date.now();
        composerStarting.value = t0;
        setTimeout(() => { if (composerStarting.value === t0) composerStarting.value = 0; }, 10000);
        // Kept until the worker takes the run: a refusal (`__mlStartRefused`) reopens the composer with all of it.
        composerDraft.value = { text, imgs: att.imgs, files, element: el };
        toHost({ __mlSidebarApp: "startRun", task: t, maxSteps: composerMaxSteps.value, model: model || undefined, vision, stream: composerStream.value || undefined, images: att.imgs, ...(files.length ? { files } : {}), ...(asIs ? { asIs } : {}), elementContext: el || undefined });
        close();
    };
    return (
        <div class="card-app" data-rev={rev.value}>
            <div class="card-head">
                <span class="card-bot" aria-hidden="true">🤖</span>
                {canBring || bringing ? (
                    // What the card is for, as two tabs: the header names the mode it is in, and is where it is switched.
                    <div class="card-mode" role="tablist" aria-label="What to do on this page">
                        <button type="button" role="tab" class={`card-mode-tab${bringing ? "" : " on"}`} aria-selected={!bringing}
                            onClick={() => setBringing(false)}>New task</button>
                        <button type="button" role="tab" class={`card-mode-tab card-mode-bring${bringing ? " on" : ""}`} aria-selected={bringing}
                            onClick={() => setBringing(true)}>Move session</button>
                    </div>
                ) : (
                    <span class="card-head-txt" title={appendRun ? (appendRun.title || promptLine(appendRun.task || "", appendRun.taskDisplay)) : undefined}>
                        {target.mode === "append" ? (appendRun?.status === "pending" ? "Steer this run" : "Add to run") : "New task"}
                    </span>
                )}
                <span class="sp" />
                {target.mode === "append" || bringing ? null : <ComposerModelBar />}
                <button class="card-x" aria-label="Cancel" title="Cancel" onClick={close}>✕</button>
            </div>
            {bringing ? <div class="card-body card-body-bring"><BringHereList onDone={close} rows={bring?.rows} now={bring?.now} query={bring?.query} /></div> : <>
            <div class="card-body">
                {el ? <ElementPill ctx={el} onRemove={() => (composerElement.value = null)} /> : null}
                <ThumbStrip imgs={att.imgs} loading={att.loading} onRemove={att.remove} />
                <FileStrip docs={att.docs} reasons={att.reasons} onRemove={att.removeDoc} scans={att.docs.map((_, i) => scan.file(i))} />
                <TurnChips chips={scan.chips} onToggle={scan.toggle} unreadable={scan.unreadable} />
                <textarea ref={ref} class="card-cmp-input" rows={3}
                    placeholder={el ? "Ask about the selected element…" : "Ask window.ml to do something on this page…"}
                    value={text}
                    onInput={e => { setText((e.target as HTMLTextAreaElement).value); if (err) setErr(""); }}
                    onPaste={att.onPaste} onDragOver={att.onDragOver} onDrop={att.onDrop}
                    onKeyDown={e => {
                        if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
                        else if (e.key === "Escape") { e.preventDefault(); close(); }
                    }} />
                {err ? <div class="card-cmp-err">{err}</div>
                    : (backendError.value && target.mode !== "append") ? <div class="card-cmp-err">⚠ Backend unreachable — new runs are paused until the server is back.</div>
                        : null}
            </div>
            <div class="card-foot card-cmp-foot">
                <input ref={att.fileRef} type="file" accept={att.fileAccept} multiple style="display:none"
                    onChange={e => { att.addFiles((e.target as HTMLInputElement).files); (e.target as HTMLInputElement).value = ""; }} />
                <button class="tt cbtn" onClick={() => att.fileRef.current?.click()} aria-label={att.canFiles ? "Attach a file" : "Attach an image"}>＋<span class="tt-pop left above" role="tooltip">{att.canFiles ? "Attach an image or a text file (or paste or drop one)" : "Attach an image (or paste one)"}</span></button>
                <span class="card-cmp-hint"><kbd class="kb">↵</kbd> send · <kbd class="kb">esc</kbd> cancel</span>
                <span class="sp" />
                {/* No `live` toggle. Streaming is what the Commander IS — a run you watch — so it was a
                    control whose only useful setting was the one it already had, sitting in a bar that has
                    too many. The signal stays (it is what the run is started with, and it is the seam a
                    control would return through); the button is gone. */}
                {/* Step budget — a pretty segmented control (not a bare <select>); caps the agent loop. */}
                <div class="card-cmp-budget" title="How many tool steps the agent may take">
                    <span class="card-cmp-budget-label">Steps</span>
                    <div class="seg" role="group" aria-label="Step budget">
                        {STEP_BUDGETS.map(n => (
                            <button key={n} class={`seg-opt${budget === n ? " on" : ""}`}
                                aria-pressed={budget === n} onClick={() => (composerMaxSteps.value = n)}>{n}</button>
                        ))}
                    </div>
                </div>
                <button class="appr-btn yes" onClick={send} disabled={(!text.trim() && !att.imgs.length && !att.sendable.length && !el) || !!imagesRefusal(att.imgs.length)}>Send</button>
            </div>
            </>}
        </div>
    );
}
