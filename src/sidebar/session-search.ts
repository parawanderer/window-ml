// session-search.ts — filtering a list of sessions by what a person types: by title and site, this site's sessions first.

/** Past this many sessions a session list gets a search box: up to five rows are read at a glance. */
export const SESSION_SEARCH_FROM = 5;

/** The host of a session's page; a URL that does not parse is its own host, so it can still be matched. */
export function sessionHost(url: string): string {
    try { return new URL(url).host; } catch { return url; }
}

/** The query's terms: lowercased, split on whitespace, empty ones dropped. */
function terms(query: string): string[] {
    return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * The sessions a query matches, split into those on `site` (a host) and the rest, each in the order given. A session
 * matches when every whitespace-separated term of the query occurs, case-insensitively, in its title or its page's
 * host. An empty query matches every session. With no `site`, every match is in `rest`.
 * @param rows the sessions, in the order to show them
 * @param query what the person typed
 * @param site the host of the page the list is shown on, if known
 */
export function searchSessions<T extends { title: string; url: string }>(rows: readonly T[], query: string, site?: string): { here: T[]; rest: T[] } {
    const want = terms(query);
    const here: T[] = [], rest: T[] = [];
    for (const s of rows) {
        const host = sessionHost(s.url);
        const hay = `${s.title} ${host}`.toLowerCase();
        if (!want.every((t) => hay.includes(t))) continue;
        (site && host === site ? here : rest).push(s);
    }
    return { here, rest };
}

/**
 * `text` cut into pieces, each marked when it is an occurrence of one of the query's terms (case-insensitive), so a
 * list can bold what matched. Overlapping occurrences merge into one marked piece; an empty query gives one unmarked
 * piece, and so does a text whose lowercase form has a different length. The pieces join back to `text` exactly.
 */
export function markMatches(text: string, query: string): { text: string; hit: boolean }[] {
    const want = terms(query);
    if (!want.length || !text) return [{ text, hit: false }];
    const low = text.toLowerCase();
    // A few characters lowercase to a different length ("İ" to two units); offsets would then point elsewhere, so mark nothing.
    if (low.length !== text.length) return [{ text, hit: false }];
    const on = new Uint8Array(text.length);
    for (const t of want) {
        for (let i = low.indexOf(t); i !== -1; i = low.indexOf(t, i + 1)) on.fill(1, i, i + t.length);
    }
    const out: { text: string; hit: boolean }[] = [];
    let start = 0;
    for (let i = 1; i <= text.length; i++) {
        if (i === text.length || on[i] !== on[start]) { out.push({ text: text.slice(start, i), hit: on[start] === 1 }); start = i; }
    }
    return out;
}
