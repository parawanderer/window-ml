// secret-fake.ts — the per-session fake that stands in for a secret in `/files` bytes, and the splice that puts the real bytes back when a fake or a marker is written to the file that holds them (rulings 100 and 101, SECRET_HANDLES.md).

import { API_KEY_SLUG, GITHUB_TOKEN, type SecretField } from "./secret-scrub";
import { valueForms } from "./secret-registry";

/** One form of one secret, in the stable order fakes are derived in: the config's fields in a fixed order, then the
 *  registry's entries in their stored order, each name's forms in their own order. `name` is the registry name or the
 *  field's slug (`window-ml-server`); `index` is the form's place among its name's forms; `marker` is the
 *  `[REDACTED:<NAME>]` text a write may carry for it, absent for a name whose marker does not restore; `put` is what a
 *  file NAME shows in its place (secret-mask.ts `maskName`). */
export interface NamedForm { name: string; index: number; find: string; ci?: boolean; marker?: string; put?: string }

/**
 * The session's forms in the stable order: each config field (server, prices, API key, model filter) with the current
 * config's forms first and then each retired config's, then each registry entry in its stored order with its value's
 * forms. A form already listed is not listed again; an index counts every form of its name, so dropping a duplicate
 * moves no other form's fake.
 * @param configs `secretFieldsOf` of the current config, then of each retired one
 * @param entries the registry's entries, in their stored order
 * @returns the named forms
 */
export function namedForms(configs: readonly (readonly SecretField[])[], entries: readonly { name: string; value: string }[]): NamedForm[] {
    const seen = new Set<string>();
    const out: NamedForm[] = [];
    const add = (name: string, forms: readonly { find: string; ci?: boolean; put: string }[], marker?: string): void => {
        forms.forEach((f, index) => {
            if (!f.find || seen.has(f.find)) return;
            seen.add(f.find);
            out.push({ name, index, find: f.find, ...(f.ci ? { ci: true } : {}), ...(marker ? { marker } : {}), put: marker ?? f.put });
        });
    };
    for (const [j, field] of (configs[0] ?? []).entries()) {
        add(field.slug, configs.flatMap((c) => c[j]?.subs ?? []), field.slug === API_KEY_SLUG ? `[REDACTED:${API_KEY_SLUG}]` : undefined);
    }
    for (const e of entries) {
        const marker = `[REDACTED:${e.name}]`;
        add(e.name, valueForms(e.value).map((find) => ({ find, put: marker })), marker);
    }
    return out;
}

/** A named form with its fake, absent when the form reads `*`: under {@link FAKE_MIN} bytes. */
export interface FakedForm extends NamedForm { fake?: string }

/** One replacement in a write: the `drop` bytes at `at` of the written content become the `take` bytes at `from` of
 *  the current file. Raw-byte offsets; the host's `splice` carries the same shape. */
export interface SplicePart { at: number; drop: number; from: number; take: number }

/** Forms shorter than this in UTF-8 bytes get no fake and read `*`: `RDCT` and too few characters to be told apart. */
export const FAKE_MIN = 8;

/** What every fake starts with, so the model can be told what one is. */
export const FAKE_PREFIX = "RDCT";

/** What a fake looks like: the prefix and at least four letters or digits. */
export const FAKE_SHAPE = /^RDCT[A-Za-z0-9]{4,}$/;

/** The characters after the prefix. */
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** A digest byte at or over this is skipped, so the kept bytes fall evenly on the 62 characters (248 = 4 × 62). */
const UNBIASED_BELOW = 248;

/** The byte a match that is not an occurrence reads as: `*`. */
const STAR = 0x2a;

const utf8 = new TextEncoder();

/**
 * Bytes as a string of one character per byte (codes 0 to 255), so a native string search finds byte offsets.
 * @param b the bytes
 * @returns the string, `b.length` long
 */
function byteString(b: Uint8Array): string {
    let s = "";
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return s;
}

/** ASCII letters lowered and nothing else, so a folded string keeps every byte's offset. */
const foldAscii = (s: string): string => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());

/**
 * The session's fake key: HMAC-SHA256 under the master key over the session's hash.
 * @param master the 32-byte master key (`ml_fake_key`)
 * @param session the session's hash
 * @returns the key fakes are derived under
 */
export async function sessionFakeKey(master: Uint8Array, session: string): Promise<CryptoKey> {
    const mk = await crypto.subtle.importKey("raw", new Uint8Array(master), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const raw = new Uint8Array(await crypto.subtle.sign("HMAC", mk, utf8.encode(session)));
    return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}

/**
 * One candidate fake: `RDCT` and `length - 4` characters drawn from HMAC blocks over (name, index, length, counter,
 * block), each digest byte under 248 taken mod 62.
 * @param key from {@link sessionFakeKey}
 * @param f the form
 * @param length the fake's length, the form's UTF-8 length
 * @param counter 0, raised when a candidate collides
 * @returns the candidate
 */
async function candidate(key: CryptoKey, f: NamedForm, length: number, counter: number): Promise<string> {
    let out = FAKE_PREFIX;
    for (let block = 0; out.length < length; block++) {
        const msg = utf8.encode(JSON.stringify([f.name, f.index, length, counter, block]));
        for (const b of new Uint8Array(await crypto.subtle.sign("HMAC", key, msg))) {
            if (out.length >= length) break;
            if (b < UNBIASED_BELOW) out += ALPHABET[b % ALPHABET.length];
        }
    }
    return out;
}

/**
 * Each form's fake, derived in the order given, so a form added later never moves an earlier one's fake. A candidate
 * equal to, inside or around an earlier fake or any form, letters in any case, is drawn again with the next counter.
 * @param key from {@link sessionFakeKey}
 * @param forms the session's forms, in the stable order
 * @returns the forms with their fakes
 */
export async function deriveFakes(key: CryptoKey, forms: readonly NamedForm[]): Promise<FakedForm[]> {
    const taken = forms.map((f) => foldAscii(f.find));
    const clashes = (c: string): boolean => taken.some((t) => t.includes(c) || c.includes(t));
    const out: FakedForm[] = [];
    for (const f of forms) {
        const length = utf8.encode(f.find).length;
        if (length < FAKE_MIN) { out.push({ ...f }); continue; }
        let fake = "";
        for (let counter = 0; !fake || clashes(foldAscii(fake)); counter++) fake = await candidate(key, f, length, counter);
        taken.push(foldAscii(fake));
        out.push({ ...f, fake });
    }
    return out;
}

/** One match of a form in some bytes. `form` is its place in the list; `occurrence` is set by {@link classify}. */
export interface FormMatch { at: number; end: number; form: number; occurrence: boolean }

/**
 * Every match of every form in `bytes`, sorted by start, longer first at one start, earlier form first on one span.
 * @param s the bytes, from `byteString`
 * @param forms the forms
 * @returns the matches, none classified yet
 */
function findMatches(s: string, forms: readonly NamedForm[]): FormMatch[] {
    let folded: string | undefined;
    const out: FormMatch[] = [];
    forms.forEach((f, form) => {
        if (!f.find) return;
        const needle = byteString(utf8.encode(f.find));
        const hay = f.ci ? (folded ??= foldAscii(s)) : s;
        const n = f.ci ? foldAscii(needle) : needle;
        for (let i = hay.indexOf(n); i >= 0; i = hay.indexOf(n, i + 1)) out.push({ at: i, end: i + n.length, form, occurrence: false });
    });
    return out.sort((a, b) => a.at - b.at || b.end - a.end || a.form - b.form);
}

/**
 * The occurrence rule, which is local, so a read of any window agrees with a read of the whole file once the window is
 * widened by {@link fakeOverlap}: (a) a match wholly inside another (a longer one, or the earlier form's on the same
 * span) is dropped; (b) a remaining match that partly overlaps another remaining match is not an occurrence; (c) every
 * other remaining match is.
 * @param sorted the matches, from `findMatches`
 * @returns the remaining matches, in order, each with `occurrence` set
 */
function classify(sorted: readonly FormMatch[]): FormMatch[] {
    const kept: FormMatch[] = [];
    let reach = -1;
    for (const m of sorted) {
        if (m.end <= reach) continue;
        reach = m.end;
        kept.push({ ...m, occurrence: true });
    }
    for (let i = 0; i + 1 < kept.length; i++) {
        if (kept[i + 1].at < kept[i].end) kept[i].occurrence = kept[i + 1].occurrence = false;
    }
    return kept;
}

/**
 * The occurrences and other matches of the forms in `bytes`, by the occurrence rule.
 * @param bytes the bytes
 * @param forms the forms
 * @returns the matches that remain after (a), in order
 */
export function formMatches(bytes: Uint8Array, forms: readonly NamedForm[]): FormMatch[] {
    return classify(findMatches(byteString(bytes), forms));
}

/**
 * How far a range must be widened on each side so the occurrence rule reads it as it reads the whole file: twice the
 * longest form's UTF-8 length less one byte (a match's status depends on the matches that overlap it and on theirs).
 * The GitHub token pattern's own reach is the caller's.
 * @param forms the forms
 * @returns the overlap in bytes
 */
export function fakeOverlap(forms: readonly NamedForm[]): number {
    let longest = 1;
    for (const f of forms) longest = Math.max(longest, utf8.encode(f.find).length);
    return 2 * (longest - 1);
}

/**
 * Masks `bytes` in place: each occurrence of a form with a fake becomes that fake, every other match and every GitHub
 * token becomes as many `*` bytes. The length never changes.
 * @param bytes the window, changed in place
 * @param forms the session's forms with their fakes
 * @returns how many matches were masked
 */
export function fakeSecretBytes(bytes: Uint8Array, forms: readonly FakedForm[]): number {
    const s = byteString(bytes);
    const matches = classify(findMatches(s, forms));
    for (const m of matches) {
        const fake = m.occurrence ? forms[m.form].fake : undefined;
        if (fake?.length === m.end - m.at) bytes.set(utf8.encode(fake), m.at); else bytes.fill(STAR, m.at, m.end);
    }
    const tokens = [...s.matchAll(new RegExp(GITHUB_TOKEN))];
    for (const t of tokens) bytes.fill(STAR, t.index, t.index + t[0].length);
    return matches.length + tokens.length;
}

/**
 * A text masked as {@link fakeSecretBytes} masks its UTF-8 bytes: for a worker-served input to a cell (a table's cells, a
 * stored whole, ruling 133), with the forms of `sessionFakeForms(session)`. A match is a whole form's bytes, so the
 * result is still valid UTF-8 and keeps the text's byte length.
 * @param text the text
 * @param forms the session's forms with their fakes
 * @returns the text, unchanged when nothing matched
 */
export function fakeSecretText(text: string, forms: readonly FakedForm[]): string {
    const bytes = utf8.encode(text);
    return fakeSecretBytes(bytes, forms) ? new TextDecoder().decode(bytes) : text;
}

/** One slot in a written content: a fake (its form's place) or a marker (its text). */
export interface Slot { at: number; end: number; form?: number; marker?: string }

/**
 * The slots in a written content: each fake of the session, and each marker that restores. Leftmost first, longer
 * first at one start, none overlapping. Empty means the write is stored as it is and the current file is not read.
 * @param written the content written
 * @param forms the session's forms with their fakes
 * @returns the slots, in order
 */
export function findSlots(written: Uint8Array, forms: readonly FakedForm[]): Slot[] {
    const s = byteString(written);
    const found: Slot[] = [];
    forms.forEach((f, form) => {
        if (!f.fake) return;
        for (let i = s.indexOf(f.fake); i >= 0; i = s.indexOf(f.fake, i + 1)) found.push({ at: i, end: i + f.fake.length, form });
    });
    for (const marker of new Set(forms.flatMap((f) => (f.marker ? [f.marker] : [])))) {
        const m = byteString(utf8.encode(marker));
        for (let i = s.indexOf(m); i >= 0; i = s.indexOf(m, i + 1)) found.push({ at: i, end: i + m.length, marker });
    }
    found.sort((a, b) => a.at - b.at || b.end - a.end);
    const out: Slot[] = [];
    for (const slot of found) if (!out.length || slot.at >= out[out.length - 1].end) out.push(slot);
    return out;
}

/** What a write's slots came to against the current file. */
export interface SpliceResult { parts: SplicePart[]; restored: Map<string, number>; literal: number }

/**
 * Each slot against the current file P: the k-th slot of a fake takes the k-th occurrence of its form in P, the k-th
 * marker the k-th occurrence of any form of its name, by offset. A slot past the last occurrence takes the first
 * occurrence's bytes (ruling 100's open point, the written default). A slot whose form or name has no occurrence in P
 * stays literal: P does not hold the value.
 * @param slots from {@link findSlots}
 * @param current P's stored bytes, or null when P does not exist
 * @param forms the session's forms with their fakes
 * @returns the parts, the count restored per name, and how many slots stay literal
 */
export function resolveSlots(slots: readonly Slot[], current: Uint8Array | null, forms: readonly FakedForm[]): SpliceResult {
    const byForm = new Map<number, FormMatch[]>();
    const byMarker = new Map<string, FormMatch[]>();
    for (const m of current ? formMatches(current, forms) : []) {
        if (!m.occurrence) continue;
        byForm.set(m.form, [...(byForm.get(m.form) ?? []), m]);
        const marker = forms[m.form].marker;
        if (marker) byMarker.set(marker, [...(byMarker.get(marker) ?? []), m]);
    }
    const seen = new Map<string, number>();
    const result: SpliceResult = { parts: [], restored: new Map(), literal: 0 };
    for (const slot of slots) {
        const key = slot.marker ?? `#${slot.form}`;
        const k = seen.get(key) ?? 0;
        seen.set(key, k + 1);
        const occ = slot.marker !== undefined ? byMarker.get(slot.marker) : byForm.get(slot.form!);
        if (!occ?.length) { result.literal++; continue; }
        const src = occ[k] ?? occ[0];
        result.parts.push({ at: slot.at, drop: slot.end - slot.at, from: src.at, take: src.end - src.at });
        const name = forms[src.form].name;
        result.restored.set(name, (result.restored.get(name) ?? 0) + 1);
    }
    return result;
}

/**
 * The content a write lands as: the written bytes with each part's range replaced from the current file.
 * @param written the content written
 * @param current P's stored bytes
 * @param parts from {@link resolveSlots}, in order, none overlapping
 * @returns the new content
 */
export function applySplice(written: Uint8Array, current: Uint8Array, parts: readonly SplicePart[]): Uint8Array {
    const size = parts.reduce((n, p) => n - p.drop + p.take, written.length);
    const out = new Uint8Array(size);
    let src = 0;
    let dst = 0;
    for (const p of parts) {
        out.set(written.subarray(src, p.at), dst);
        dst += p.at - src;
        out.set(current.subarray(p.from, p.from + p.take), dst);
        dst += p.take;
        src = p.at + p.drop;
    }
    out.set(written.subarray(src), dst);
    return out;
}
