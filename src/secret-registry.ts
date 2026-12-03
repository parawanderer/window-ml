// secret-registry.ts — the values the person registered as secret (a name and a value each) and the pure matching over them: the forms a value is written in, the scrub of a text, of bytes and of a read range, and how much of a cut text's end to hold back.

import { foldCase, githubTokenSpans, GITHUB_TOKEN_FRONT, GITHUB_TOKEN_MAX, GITHUB_TOKEN_PUT, SHOWN_MARKERS, type SecretSub } from "./secret-scrub";

/** One registered secret: the NAME written into model-facing text in its place, and the value that is never shown. */
export interface RegistryEntry { name: string; value: string }

/** One substitution of the registry: a form of a value, the marker that replaces it, and whose it is. */
export type RegistrySub = SecretSub & { name: string };

/** The most entries the registry holds. */
export const REGISTRY_MAX_ENTRIES = 64;

/** The fewest characters a value may have: a shorter one would match ordinary text. */
export const REGISTRY_MIN_VALUE = 8;

/** The most characters a value may have: the margins and the base64 forms grow with it. */
export const REGISTRY_MAX_VALUE = 512;

/** What a name looks like: it is written into model-facing text, so it is held to a plain slug. */
export const REGISTRY_NAME = /^[A-Z0-9_]{1,40}$/;

/** The shortest base64 form worth matching; a shorter run is ordinary text. */
const MIN_B64 = 8;

/** An existing marker, which is never matched again. */
const MARKER = /\[REDACTED:[A-Z0-9_]{1,40}\]/y;

/** The marker's opening, for the byte scan. */
const MARKER_OPEN = "[REDACTED:";

/**
 * Why an entry may not be added, or null when it may. An entry with the SAME NAME replaces the old one, so it is never
 * refused for its name and does not count against the cap.
 * @param existing the entries already registered
 * @param e the entry to add
 * @returns a short sentence naming the bound it breaks, or null
 */
export function entryRefusal(existing: readonly RegistryEntry[], e: RegistryEntry): string | null {
    if (!REGISTRY_NAME.test(e.name)) return "The name must be 1 to 40 characters of A-Z, 0-9 and _.";
    const n = [...e.value].length;
    if (n < REGISTRY_MIN_VALUE || n > REGISTRY_MAX_VALUE) return `The value must be ${REGISTRY_MIN_VALUE} to ${REGISTRY_MAX_VALUE} characters.`;
    if (!existing.some((x) => x.name === e.name) && existing.length >= REGISTRY_MAX_ENTRIES) return `At most ${REGISTRY_MAX_ENTRIES} secrets can be registered.`;
    return null;
}

/**
 * The URL-safe spelling of a standard base64 string.
 * @param s standard base64
 * @returns the same with `-` and `_` for `+` and `/`
 */
function urlSafe(s: string): string {
    return s.replace(/\+/g, "-").replace(/\//g, "_");
}

/**
 * The base64 forms a value takes inside a longer run, at each of the three byte alignments: only the characters whose
 * six bits all come from the value's bytes, since the neighbours decide the rest.
 * @param value the secret
 * @returns standard and URL-safe forms, without padding, those of at least 8 characters
 */
function base64Forms(value: string): string[] {
    const bytes = new TextEncoder().encode(value);
    const out: string[] = [];
    for (let k = 0; k < 3; k++) {
        const bin = String.fromCharCode(...new Array<number>(k).fill(0), ...bytes);
        const b64 = btoa(bin).replace(/=+$/, "");
        const core = b64.slice(Math.ceil((8 * k) / 6), Math.floor((8 * (k + bytes.length)) / 6));
        if (core.length >= MIN_B64) out.push(core);
        const safe = urlSafe(core);
        if (safe.length >= MIN_B64) out.push(safe);
    }
    return out;
}

/**
 * Every form a value is matched in: as written, JSON-escaped (with and without `\/`), percent-encoded, base64 (both
 * alphabets, three alignments) and shell-escaped (single-quoted and backslash style).
 * @param value the secret
 * @returns the distinct forms, the value itself first
 */
export function valueForms(value: string): string[] {
    const json = JSON.stringify(value).slice(1, -1);
    const forms = [value, json, json.replace(/\//g, "\\/"), encodeURIComponent(value), ...base64Forms(value)];
    forms.push(value.replace(/'/g, "'\\''"), value.replace(/[^A-Za-z0-9_./:@%+,=-]/gu, "\\$&"));
    return [...new Set(forms)].filter((f) => f.length > 0);
}

/**
 * The substitutions for a registry: one per form per entry, each form once (the first entry wins), longest first.
 * @param entries the registered secrets
 * @returns the substitutions, `put` being `[REDACTED:<NAME>]`
 */
export function registrySubs(entries: readonly RegistryEntry[]): RegistrySub[] {
    const seen = new Set<string>();
    const subs: RegistrySub[] = [];
    for (const e of entries) {
        for (const find of valueForms(e.value)) {
            if (seen.has(find)) continue;
            seen.add(find);
            subs.push({ find, put: `[REDACTED:${e.name}]`, name: e.name });
        }
    }
    return subs.sort((a, b) => b.find.length - a.find.length);
}

/** One match of a form in a text: where, and whose. */
interface Hit { start: number; end: number; put: string; name: string }

/**
 * The matches in a text: left to right, none overlapping, the longest form where several start at one place, and an
 * existing marker stepped over whole.
 * @param text the text
 * @param subs from `registrySubs`
 * @returns the matches in order
 */
function findHits(text: string, subs: readonly RegistrySub[]): Hit[] {
    const hits: Hit[] = [];
    if (!subs.length) return hits;
    const byFirst = new Map<string, RegistrySub[]>();
    for (const s of [...subs].sort((a, b) => b.find.length - a.find.length)) {
        const list = byFirst.get(s.find[0]);
        if (list) list.push(s); else byFirst.set(s.find[0], [s]);
    }
    let i = 0;
    while (i < text.length) {
        const c = text[i];
        if (c === "[") {
            MARKER.lastIndex = i;
            const m = MARKER.exec(text);
            if (m) { i += m[0].length; continue; }
        }
        const hit = byFirst.get(c)?.find((s) => text.startsWith(s.find, i));
        if (hit) { hits.push({ start: i, end: i + hit.find.length, put: hit.put, name: hit.name }); i += hit.find.length; } else i++;
    }
    return hits;
}

/** One match a composer is told of: where in its own text, and whose. Never the value, which the text already holds. */
export interface SpanHit { start: number; end: number; name: string }

/**
 * The matches in a text, as {@link scrubRegistry} would replace them: offsets and names only.
 * @param text the text
 * @param subs from `registrySubs`
 * @returns the matches in order, each with the form it matched (`find`), for the worker's own use
 */
export function findSpans(text: string, subs: readonly RegistrySub[]): (SpanHit & { find: string })[] {
    return findHits(text, subs).map((h) => ({ start: h.start, end: h.end, name: h.name, find: text.slice(h.start, h.end) }));
}

/** One cut a scrub made, as the views draw it (SECRET_HANDLES.md, "Where the scrub cut"): the offset of its
 *  `[REDACTED:<name>]` in the text the scrub RETURNED, in UTF-16 code units, and the name. Never the value, and never the
 *  length of what was cut, which differs with the form matched. */
export type RedactionCut = [start: number, name: string];

/** One hit of any shape on the RAW text: where, its marker, the registered name ("" for a token or a config field), and
 *  its rank when two hits cover the same span (0 a GitHub token, 1 a config field, 2 a registered form: the order the
 *  scrub once ran them in, so an equal span reads as it always did). */
interface ShapeHit { start: number; end: number; put: string; name: string; rank: number }

/** A marker an earlier scrub wrote, as a hit must not start inside one: a registry marker, bare or named, and each fixed put. */
const WRITTEN = new RegExp([/\[REDACTED(?::[A-Z0-9_]{1,40})?\]/.source, ...SHOWN_MARKERS.filter((m) => m !== "[REDACTED").map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))].join("|"), "g");

/**
 * Every hit of every shape in a text, found on the text as given (never on another shape's output), overlapping hits
 * included: each GitHub token by its shape, each config field's form, each registered form at every place it occurs. A
 * hit that starts inside a marker already written is not one, so a second scrub adds nothing.
 * @param text the raw text
 * @param secrets the config fields' forms (`secretsOf`), or none
 * @param subs the registered forms (`registrySubs`)
 * @param tokens whether to match the GitHub token's shape
 * @returns the hits, unordered
 */
function shapeHits(text: string, secrets: readonly SecretSub[], subs: readonly RegistrySub[], tokens: boolean): ShapeHit[] {
    const written: [number, number][] = [...text.matchAll(WRITTEN)].map((m) => [m.index, m.index + m[0].length]);
    // The markers are found left to right and never overlap: the last one starting before `i` is the only one that can hold it.
    const inMarker = (i: number): boolean => {
        let lo = 0, hi = written.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (written[mid][0] < i) lo = mid + 1; else hi = mid; }
        return lo > 0 && i < written[lo - 1][1];
    };
    const hits: ShapeHit[] = [];
    // One hit per run of token characters, matched at every offset: where a scan starts cannot change it (githubTokenSpans).
    if (tokens) for (const [start, end] of githubTokenSpans(text)) hits.push({ start, end, put: GITHUB_TOKEN_PUT, name: "", rank: 0 });
    let folded: string | undefined;
    const every = (find: string, ci: boolean | undefined, push: (i: number) => void): void => {
        if (!find) return;
        // Folded with every offset kept (`toLowerCase` alone makes "İ" two code units and moves every later hit).
        const hay = ci ? (folded ??= foldCase(text)) : text, needle = ci ? foldCase(find) : find;
        for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) if (!inMarker(i)) push(i);
    };
    for (const c of secrets) every(c.find, c.ci, (i) => hits.push({ start: i, end: i + c.find.length, put: c.put, name: "", rank: 1 }));
    for (const r of subs) every(r.find, false, (i) => hits.push({ start: i, end: i + r.find.length, put: r.put, name: r.name, rank: 2 }));
    return hits;
}

/** A run of overlapping hits, merged: its span, and the markers it writes in span order. */
interface Merged { start: number; end: number; writes: ShapeHit[] }

/**
 * Hits merged where they overlap. A merged span writes the marker of each hit no other hit in it wholly covers (of
 * hits with one span, the lowest rank's), each marker once, in span order: no character of any hit is left, and a
 * value inside another is not named apart from it.
 * @param hits from {@link shapeHits}
 * @returns the merged spans, left to right
 */
function mergeHits(hits: ShapeHit[]): Merged[] {
    // One pass, sorted by start, the longer first, the lower rank first: a hit is covered exactly when a hit before it in
    // its run ends at or after its end (that hit starts no later, so it holds it; with one span, it ranks first).
    const sorted = [...hits].sort((a, b) => a.start - b.start || b.end - a.end || a.rank - b.rank);
    const out: Merged[] = [];
    let cur: Merged | null = null;
    let puts = new Set<string>();
    for (const h of sorted) {
        if (!cur || h.start >= cur.end) {
            cur = { start: h.start, end: h.end, writes: [h] };
            puts = new Set([h.put]);
            out.push(cur);
            continue;
        }
        if (h.end > cur.end) {
            if (!puts.has(h.put)) { cur.writes.push(h); puts.add(h.put); }
            cur.end = h.end;
        }
    }
    return out;
}

/**
 * A text with every hit of every shape replaced, found on the RAW text and merged where hits overlap (SECRET_HANDLES.md,
 * "One scan"): each registered form, each config field's form, and the GitHub token by its shape. No character inside
 * any hit reaches the result.
 * @param text the text
 * @param secrets the config fields' forms (`secretsOf`), or none
 * @param subs from `registrySubs`
 * @param tokens whether to match the GitHub token's shape (default yes)
 * @returns the text, how many merged spans named each registered name, how many wrote the token's marker, and where
 *  each named marker landed in the returned text
 */
export function scrubAll(text: string, secrets: readonly SecretSub[], subs: readonly RegistrySub[], tokens = true): { text: string; counts: Record<string, number>; tokens: number; cuts: RedactionCut[] } {
    const counts: Record<string, number> = {};
    const cuts: RedactionCut[] = [];
    const merged = mergeHits(shapeHits(text, secrets, subs, tokens));
    if (!merged.length) return { text, counts, tokens: 0, cuts };
    let out = "", pos = 0, tokenCount = 0;
    for (const g of merged) {
        out += text.slice(pos, g.start);
        for (const w of g.writes) {
            if (w.name && w.put === `[REDACTED:${w.name}]`) cuts.push([out.length, w.name]);
            out += w.put;
            if (w.name) counts[w.name] = (counts[w.name] ?? 0) + 1; else if (w.rank === 0) tokenCount++;
        }
        pos = g.end;
    }
    return { text: out + text.slice(pos), counts, tokens: tokenCount, cuts };
}

/**
 * A text with every registered form replaced by its marker: {@link scrubAll} with the registry alone, so registered
 * forms that overlap merge as every shape does.
 * @param text the text
 * @param subs from `registrySubs`
 * @returns the text, how many matches each name had, and where each marker landed in the returned text (named
 *  markers only: a bare `[REDACTED]` names nothing to draw)
 */
export function scrubRegistry(text: string, subs: readonly RegistrySub[]): { text: string; counts: Record<string, number>; cuts: RedactionCut[] } {
    const r = scrubAll(text, [], subs, false);
    return { text: r.text, counts: r.counts, cuts: r.cuts };
}

/**
 * Cuts a scrub INSIDE a tool recorded, moved into the text a second scrub (the loop's) returned, and merged with that
 * scrub's own. The second scrub steps over every marker already written (`findHits`) and adds none that is not its own
 * cut, so the markers of `before`, in order, are the markers of `after` less its own cuts. An inner cut is carried as
 * its marker's place in that order; one that does not sit at its own `[REDACTED:<name>]` in `before` is dropped, and
 * when the two orders do not line up (a config secret's placeholder took a marker), every inner cut is.
 * @param inner the tool's cuts, offsets in `before`
 * @param before the text the second scrub read
 * @param after the text it returned
 * @param own its cuts, offsets in `after`
 * @returns every cut, offsets in `after`, in order
 */
export function carryCuts(inner: readonly RedactionCut[] | undefined, before: string, after: string, own: readonly RedactionCut[]): RedactionCut[] {
    if (!inner?.length) return [...own];
    const markers = (s: string): number[] => [...s.matchAll(new RegExp(MARKER.source, "g"))].map((m) => m.index!);
    const was = markers(before);
    const mine = new Set(own.map((c) => c[0]));
    const now = markers(after).filter((p) => !mine.has(p));
    if (now.length !== was.length) return [...own];
    const at = new Map(was.map((p, k) => [p, k]));
    const moved: RedactionCut[] = [];
    for (const [start, name] of inner) {
        const k = at.get(start);
        const put = `[REDACTED:${name}]`;
        if (k === undefined || !before.startsWith(put, start) || !after.startsWith(put, now[k])) continue;
        moved.push([now[k], name]);
    }
    return [...own, ...moved].sort((a, b) => a[0] - b[0]);
}

/**
 * Cuts recorded in a string, as they land in that string's `JSON.stringify`: a marker holds no character JSON escapes,
 * so each moves by what escaping did to the text before it.
 * @param text the string
 * @param cuts its cuts
 * @param keep how much of `text` is stringified (a clip keeps its start); a cut whose marker runs past it is dropped
 * @returns the cuts, offsets in `JSON.stringify(text.slice(0, keep))`
 */
export function cutsInJson(text: string, cuts: readonly RedactionCut[], keep = text.length): RedactionCut[] {
    return cuts.filter(([s, n]) => s + `[REDACTED:${n}]`.length <= keep).map(([s, n]) => [JSON.stringify(text.slice(0, s)).length - 1, n]);
}

/**
 * Cuts moved by `by` characters: where a scrubbed text lands inside a longer one.
 * @param cuts the cuts
 * @param by the offset of the scrubbed text in the longer one
 * @returns the moved cuts
 */
export function shiftCuts(cuts: readonly RedactionCut[] | undefined, by: number): RedactionCut[] {
    return (cuts ?? []).map(([s, n]) => [s + by, n]);
}

/**
 * The line a scrub adds to a result: how many secrets were redacted and whose, never a value.
 * @param counts from a scrub
 * @returns `1 secret redacted (NAME)` or `3 secrets redacted (A, B)`, empty when nothing matched
 */
export function redactedLine(counts: Record<string, number>): string {
    const names = Object.keys(counts).filter((n) => counts[n] > 0).sort();
    const total = names.reduce((a, n) => a + counts[n], 0);
    if (!total) return "";
    return `${total} ${total === 1 ? "secret" : "secrets"} redacted (${names.join(", ")})`;
}

/**
 * How many characters at the end of a text to hold back because they begin some form: a cut there would show a prefix
 * of a secret. A whole form at the end is a match, not a prefix, and is not held.
 * @param text the text so far
 * @param subs from `registrySubs`
 * @returns the length of the longest suffix that is a proper prefix of a form, 0 when none
 */
export function heldTail(text: string, subs: readonly RegistrySub[]): number {
    const longest = margin(subs);
    for (let m = Math.min(longest - 1, text.length); m > 0; m--) {
        const tail = text.slice(text.length - m);
        if (subs.some((s) => s.find.length > m && s.find.startsWith(tail))) return m;
    }
    return 0;
}

/**
 * Where a cut head's RAW text stops: before a suffix that begins a registered form, a config field's form or a GitHub
 * token (`heldTail`, `tokenTail`, read on the raw text, where no marker hides a prefix), before a GitHub token that
 * reaches the end (it may go on), and before any hit of any shape the cut would split. The head is then scrubbed whole,
 * and a read from the cut finds every hit it starts. With nothing held the cut is the text's end.
 * @param raw the head's text, decoded, as the program printed it
 * @param secrets the config fields' forms (`secretsOf`)
 * @param subs from `registrySubs`
 * @returns the cut, in UTF-16 code units of `raw`
 */
export function heldCut(raw: string, secrets: readonly SecretSub[], subs: readonly RegistrySub[]): number {
    // A config field's form is held as a registered one is (its case-insensitive forms compared lower-cased).
    const lower = foldCase(raw);
    const config = (m: number): boolean => secrets.some((c) => c.find.length > m && (c.ci ? foldCase(c.find).startsWith(lower.slice(lower.length - m)) : c.find.startsWith(raw.slice(raw.length - m))));
    let configHeld = 0;
    for (let m = Math.min(secrets.reduce((n, c) => Math.max(n, c.find.length), 0) - 1, raw.length); m > 0; m--) if (config(m)) { configHeld = m; break; }
    let cut = raw.length - Math.max(heldTail(raw, subs), tokenTail(raw), configHeld);
    const hits = shapeHits(raw, secrets, subs, true);
    // A token that reaches the end may go on past it (its body is greedy up to 255): held whole, it is matched once, in
    // the read, as the whole output matches it.
    for (const h of hits) if (h.rank === 0 && h.end === raw.length) cut = Math.min(cut, h.start);
    return cutPastHits(cut, hits);
}

/**
 * A cut moved back until no hit straddles it: the least point at or before `cut` that no hit has strictly inside. One
 * pass from the right: a hit the cut moved past starts later than every hit not yet seen, so no hit already seen can
 * straddle the new cut. A text that is one merged span from its start comes back 0, in linear time after the sort.
 * @param cut where the cut stands
 * @param hits the hits, in any order (not changed)
 * @returns the cut
 */
export function cutPastHits(cut: number, hits: readonly { start: number; end: number }[]): number {
    for (const h of [...hits].sort((a, b) => b.start - a.start)) if (h.start < cut && cut < h.end) cut = h.start;
    return cut;
}

/**
 * How many characters at the end of a text to hold back because they begin a GitHub token's body: a match
 * (`githubTokenSpans`) needs 36 characters after `gh?_` (22 after `github_pat_`), so a cut inside a token's body leaves a front the shape
 * never matches. A body already that long is a match, not a front; the most held is `ghp_` and 35 characters (39).
 * @param text the text so far: the raw text for a cut head (`heldCut`)
 * @returns the length of the token front at the end, 0 when none
 */
export function tokenTail(text: string): number {
    return GITHUB_TOKEN_FRONT.exec(text)?.[0].length ?? 0;
}

/**
 * How far a read range must be widened on each side to see every match that overlaps it: a registered form, a config
 * field's form, or a GitHub token, which `scrubRange` matches by shape.
 * @param subs from `registrySubs`
 * @param secrets the config fields' forms (`secretsOf`), or none
 * @returns the longest form's length, and never less than the longest GitHub token
 */
export function margin(subs: readonly RegistrySub[], secrets: readonly SecretSub[] = []): number {
    return [...subs, ...secrets].reduce((n, s) => Math.max(n, s.find.length), GITHUB_TOKEN_MAX);
}

/**
 * Whether the bytes at a position are an existing marker, and how long it is.
 * @param bytes the bytes
 * @param i the position
 * @returns the marker's length, 0 when there is none
 */
function markerBytesAt(bytes: Uint8Array, i: number): number {
    for (let j = 0; j < MARKER_OPEN.length; j++) if (bytes[i + j] !== MARKER_OPEN.charCodeAt(j)) return 0;
    let p = i + MARKER_OPEN.length;
    const start = p;
    while (p < bytes.length && p - start <= 40 && /[A-Z0-9_]/.test(String.fromCharCode(bytes[p]))) p++;
    return p > start && bytes[p] === 0x5d ? p + 1 - i : 0;
}

/**
 * Raw bytes with every registered form replaced, each form matched as its UTF-8 encoding.
 * @param bytes the bytes
 * @param subs from `registrySubs`
 * @returns the bytes (the same array when nothing matched) and the number of matches
 */
export function scrubBytes(bytes: Uint8Array, subs: readonly RegistrySub[]): { bytes: Uint8Array; scrubbed: number } {
    const enc = new TextEncoder();
    const forms = [...subs].sort((a, b) => b.find.length - a.find.length).map((s) => ({ find: enc.encode(s.find), put: enc.encode(s.put) }));
    const parts: Uint8Array[] = [];
    let pos = 0;
    let scrubbed = 0;
    let i = 0;
    while (i < bytes.length) {
        if (bytes[i] === 0x5b) {
            const m = markerBytesAt(bytes, i);
            if (m) { i += m; continue; }
        }
        const f = forms.find((x) => x.find.length <= bytes.length - i && x.find.every((b, j) => bytes[i + j] === b));
        if (!f) { i++; continue; }
        parts.push(bytes.subarray(pos, i), f.put);
        i += f.find.length;
        pos = i;
        scrubbed++;
    }
    if (!scrubbed) return { bytes, scrubbed };
    parts.push(bytes.subarray(pos));
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return { bytes: out, scrubbed };
}

/**
 * The slice [from, to) of a text fetched with a margin on both sides, scrubbed: every hit is found in the whole window
 * and merged where hits overlap, as {@link scrubAll} does, and a merged span that overlaps the slice writes the markers
 * of its hits that overlap the slice (once each, its outside part dropped), so a cut never shows a prefix. A GitHub token is matched by its shape the same way
 * and counted apart, in `tokens`: it has no registered name. The window must be widened by `margin`, so a hit the slice
 * cuts is still whole in it.
 * @param window the fetched text
 * @param from the start of the wanted slice, in the window
 * @param to the end of the wanted slice, exclusive
 * @param subs from `registrySubs`
 * @param secrets the config fields' forms (`secretsOf`), or none: matched in the same scan, so a token that takes a
 *  config form's first characters never leaves the rest of it to a later scrub that no longer sees it whole
 * @returns the slice, how many merged spans overlapping it named each registered name, and how many wrote the token's
 */
export function scrubRange(window: string, from: number, to: number, subs: readonly RegistrySub[], secrets: readonly SecretSub[] = []): { text: string; counts: Record<string, number>; tokens: number } {
    const lo = Math.max(0, from);
    const hi = Math.min(window.length, to);
    const counts: Record<string, number> = {};
    let out = "";
    let pos = lo;
    let tokenCount = 0;
    for (const g of mergeHits(shapeHits(window, secrets, subs, true))) {
        if (g.end <= lo) continue;
        if (g.start >= hi) break;
        if (g.start > pos) out += window.slice(pos, g.start);
        // Only the markers of hits that overlap the slice: one wholly before it was written by whatever showed that part, and
        // the span's characters in the slice all lie in a written hit (a covered hit lies inside the hit that covers it).
        for (const w of g.writes) {
            if (w.end <= lo || w.start >= hi) continue;
            out += w.put;
            if (w.name) counts[w.name] = (counts[w.name] ?? 0) + 1; else tokenCount++;
        }
        pos = Math.max(pos, g.end);
    }
    if (pos < hi) out += window.slice(pos, hi);
    return { text: out, counts, tokens: tokenCount };
}

/**
 * A person's or a page's turn held because the registered secrets it is checked against could not be read (ruling 44,
 * SECRET_HANDLES.md): a store that cannot be read is not an empty one, so the turn is not sent. The message is the
 * one the sender reads. A person is told how to send it as it is; a page is not, since its `scrubInput: false` never
 * turns off the scrub by value.
 */
export class TurnUnreadable extends Error {
    /** @param person whether the turn is the person's (an extension sender), rather than a page's */
    constructor(person: boolean) {
        super(person
            ? "The message was not sent: the secret store could not be read to check it. Try again, or send it with scrubInput: false to send it as it is."
            : "The message was not sent: the secret store could not be read to check it. Try again once it can be read.");
        this.name = "TurnUnreadable";
    }
}
