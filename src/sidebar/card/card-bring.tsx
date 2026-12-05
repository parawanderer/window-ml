// card-bring.tsx — the HUD composer's "bring a session here": this browser's settled sessions, and moving one to this tab.
import { useEffect, useRef, useState } from "preact/hooks";
import { services } from "../services";
import { fmtAge } from "../timestamps";
import { cursorTipPlain } from "../ui-kit";
import { markMatches, searchSessions, sessionHost, SESSION_SEARCH_FROM } from "../session-search";

/** One session the HUD can bring to this tab. */
export type Bringable = { hash: string; title: string; url: string; lastTs: number; held: boolean; running?: true };

/** `text` with what `query` matched in bold, as text nodes only. */
function Marked({ text, query }: { text: string; query: string }) {
    return <>{markMatches(text, query).map((p, i) => p.hit ? <b key={i}>{p.text}</b> : p.text)}</>;
}

/**
 * The sessions this browser can bring to the HUD's tab (MOVE_RUN.md, shape (a)), this tab's site first as the worker
 * orders them. Past `SESSION_SEARCH_FROM` sessions a search box filters them by title and site, bolding what matched;
 * Enter brings the first match. Choosing one moves it here (resumes it here when the runtime no longer holds it in memory); the card
 * then shows it, from its history.
 * @gallery four sessions {"now": 1800000000000, "rows": [
 *   {"hash": "a1", "title": "Summarise the pricing table", "url": "https://shop.example.com/pricing", "lastTs": 1799999400000, "held": true},
 *   {"hash": "b2", "title": "Find the cheapest flight to Lisbon in March and compare the layovers across every airline listed on the results page", "url": "https://flights.example.org/search?q=lis", "lastTs": 1799996400000, "held": false},
 *   {"hash": "c3", "title": "Extract the changelog entries", "url": "https://docs.example.net/changelog", "lastTs": 1799900000000, "held": false},
 *   {"hash": "d4", "title": "Fill in the expense form", "url": "https://shop.example.com/expenses", "lastTs": 1799500000000, "held": false},
 *   {"hash": "e5", "title": "Watch the build log", "url": "https://ci.example.com/builds/42", "lastTs": 1799999900000, "held": true, "running": true}]}
 * @gallery searched {"now": 1800000000000, "query": "shop", "rows": [
 *   {"hash": "a1", "title": "Summarise the pricing table", "url": "https://shop.example.com/pricing", "lastTs": 1799999400000, "held": true},
 *   {"hash": "b2", "title": "Compare shipping costs", "url": "https://flights.example.org/search?q=lis", "lastTs": 1799996400000, "held": false},
 *   {"hash": "c3", "title": "Extract the changelog entries", "url": "https://docs.example.net/changelog", "lastTs": 1799900000000, "held": false},
 *   {"hash": "d4", "title": "Fill in the expense form", "url": "https://shop.example.com/expenses", "lastTs": 1799500000000, "held": false},
 *   {"hash": "e5", "title": "Watch the build log", "url": "https://ci.example.com/builds/42", "lastTs": 1799999900000, "held": true, "running": true},
 *   {"hash": "f6", "title": "Read the release notes", "url": "https://docs.example.net/releases", "lastTs": 1799400000000, "held": false}]}
 * @gallery no match {"now": 1800000000000, "query": "zzz", "rows": [
 *   {"hash": "a1", "title": "Summarise the pricing table", "url": "https://shop.example.com/pricing", "lastTs": 1799999400000, "held": true},
 *   {"hash": "b2", "title": "Compare shipping costs", "url": "https://flights.example.org/search?q=lis", "lastTs": 1799996400000, "held": false},
 *   {"hash": "c3", "title": "Extract the changelog entries", "url": "https://docs.example.net/changelog", "lastTs": 1799900000000, "held": false},
 *   {"hash": "d4", "title": "Fill in the expense form", "url": "https://shop.example.com/expenses", "lastTs": 1799500000000, "held": false},
 *   {"hash": "e5", "title": "Watch the build log", "url": "https://ci.example.com/builds/42", "lastTs": 1799999900000, "held": true, "running": true},
 *   {"hash": "f6", "title": "Read the release notes", "url": "https://docs.example.net/releases", "lastTs": 1799400000000, "held": false}]}
 * @gallery empty {"now": 1800000000000, "rows": []}
 * @group card
 * @param props.rows the list, for the gallery; omitted, it is fetched from the worker
 * @param props.now the clock the ages are read against, for the gallery
 * @param props.query the search box's starting text, for the gallery
 * @param props.onDone called once a session was brought here, or, for a running one, about 2.5 s after the worker queued its move
 * @param props.onBack back to the task input; omitted where something else switches back (the composer's header tabs), and then no Back link
 */
export function BringHereList({ onDone, onBack, rows: given, now: clock, query: q0 }: { onDone: () => void; onBack?: () => void; rows?: Bringable[]; now?: number; query?: string }) {
    const [rows, setRows] = useState<Bringable[] | null>(given ?? null);
    const [query, setQuery] = useState(q0 ?? "");
    const [err, setErr] = useState("");
    const [busy, setBusy] = useState("");
    const [info, setInfo] = useState("");
    useEffect(() => { if (given) return; void (services().bringable?.() ?? Promise.resolve([])).then(setRows); }, []);
    // A queued move's delayed close: cleared when the list goes (Back, or the card closing), so it never closes a composer
    // the person has gone back to.
    const doneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const clearDone = (): void => { if (doneTimer.current != null) clearTimeout(doneTimer.current); doneTimer.current = null; };
    useEffect(() => clearDone, []);
    const bring = async (hash: string) => {
        setBusy(hash); setErr(""); setInfo("");
        const r = await services().bringHere!(hash);
        if ("error" in r) { setBusy(""); setErr(r.error); }
        else if (r.queued) { setInfo(r.queued); clearDone(); doneTimer.current = setTimeout(() => { doneTimer.current = null; onDone(); }, 2500); }   // the list stays up so the sentence can be read; busy stays so a second click cannot re-queue
        else { setBusy(""); onDone(); }
    };
    const now = clock ?? Date.now();
    const searchable = !!rows && rows.length > SESSION_SEARCH_FROM;
    const q = searchable ? query.trim() : "";
    // The worker already orders this tab's site first, so the list keeps its order and needs no site here.
    const shown = rows ? searchSessions(rows, q).rest : [];
    return (
        <div class="card-bring">
            {searchable ? (
                <input class="cmp-model-filter card-bring-search" type="search" value={query} placeholder="Search sessions…"
                    aria-label="Search sessions to bring here" autoFocus
                    onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
                    onKeyDown={(e) => {
                        if (e.key === "Enter" && shown.length && !busy) { e.preventDefault(); void bring(shown[0].hash); }
                        else if (e.key === "Escape" && query) { e.preventDefault(); e.stopPropagation(); setQuery(""); }
                    }} />
            ) : null}
            {rows === null ? <div class="card-bring-empty">Loading sessions…</div>
                : !rows.length ? <div class="card-bring-empty">No other session to bring here.</div>
                    : !shown.length ? <div class="card-bring-empty">No session matches "{q}".</div>
                    : <div class="card-bring-list" data-fit-scroller role="listbox" aria-label="Sessions to bring here">
                        {shown.map((s) => (
                            <button key={s.hash} type="button" role="option" aria-selected={false} class="cmp-model-row card-bring-row"
                                disabled={!!busy} {...cursorTipPlain(s.running ? `Running: it moves here when its current step ends. ${s.url}` : s.url)} onClick={() => void bring(s.hash)}>
                                <span class="cmp-model-row-name"><Marked text={s.title} query={q} /></span>
                                {s.running ? <span class="dot pending card-bring-dot" role="img" aria-label="Running" /> : null}
                                <span class="card-bring-meta"><Marked text={sessionHost(s.url)} query={q} /> · {fmtAge(Math.max(0, now - s.lastTs))} ago</span>
                            </button>
                        ))}
                    </div>}
            {err ? <div class="card-cmp-err">{err}</div> : null}
            {info ? <div class="card-bring-empty" role="status">{info}</div> : null}
            {onBack ? <button type="button" class="card-bring-back" onClick={() => { clearDone(); onBack(); }}>Back to a new task</button> : null}
        </div>
    );
}
