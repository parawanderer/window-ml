// secret-scrub.ts — takes the configured server URLs, the API key, the model filter and anything shaped like a GitHub token out of text bound for a page or the model.

import type { MlConfig } from "./contract/contract-config";

/** One secret and what stands in for it. `ci`: matched in any letter case (a host name is case-insensitive). */
export interface SecretSub { find: string; put: string; ci?: boolean; }

/** What a configured server URL is written as in an error: the place, never where it is. */
const SERVER = "[server]";
/** The same for the price service's URL. */
const PRICES = "[price service]";
/** What the saved API key is written as. */
const API_KEY_PUT = "[API key]";
/** What the model filter is written as (also inside its error form, `([model filter])`). */
const MODEL_FILTER_PUT = "[model filter]";

/** Regex metacharacters bar `.`: a filter with none of them reads as a model name ("qwen3.5"), which is also in text
 *  that names that model, so only its error form is scrubbed. */
const REGEX_META = /[\\^$|?*+()[\]{}]/;

/** Names that say nothing about where a server is, and are ordinary words in text: never scrubbed bare. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "::1"]);

/** The GitHub token's two documented shapes (`ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_` and a fine-grained `github_pat_`): a
 *  prefix (one character class a place), the characters of its body, and the body's least and most lengths. ONE source for the match
 *  ({@link githubTokenSpans}) and the front a cut head holds back (`tokenTail`), so the two cannot disagree. */
export const GITHUB_TOKEN_SHAPES: readonly { prefix: readonly string[]; body: string; min: number; max: number }[] = [
    { prefix: ["g", "h", "[pousr]", "_"], body: "[A-Za-z0-9]", min: 36, max: 255 },
    { prefix: [..."github_pat_"], body: "[A-Za-z0-9_]", min: 22, max: 255 },
];

/** Per shape, which ASCII code units its body takes (every body class is ASCII), and its prefix matched where put. */
const TOKEN_PARTS = GITHUB_TOKEN_SHAPES.map((t) => {
    const one = new RegExp(`^${t.body}$`);
    const body = new Uint8Array(128);
    for (let c = 0; c < 128; c++) body[c] = one.test(String.fromCharCode(c)) ? 1 : 0;
    return { ...t, body, at: new RegExp(t.prefix.join(""), "y"), length: t.prefix.length };
});

/**
 * Where GitHub tokens are in a text, by their shape ({@link GITHUB_TOKEN_SHAPES}): the credential the process host
 * injects into a credentialed `gh` call, whose value the worker never holds, so it is matched by shape wherever a
 * program printed it (`gh auth token`, `gh auth status -t`). A match is a prefix and its body's run of characters, up
 * to the most, starting at ANY offset, and the result is the union of every one (touching spans joined). No word
 * boundary on either side: a letter, digit or `_` glued before the prefix (or a registered value replaced there) or
 * after the body would otherwise let the token through.
 *
 * Every offset, because a body can hold another prefix: `github_pat_` takes `_`, so its body may hold `github_pat_` or
 * `ghp_`, and two `gh?_` tokens glued read as one body up to the second's `_`. A scan from the left matches the first
 * and resumes after it, so where it starts changes what it masks (reviews-1, #2249). The union does not: a character is
 * masked when a match starting in the 265 characters before it reaches it, which the 39 after it decide (a `gh?_`
 * prefix starting at it and its body's least, 4 + 36 - 1), so any scan that sees that much on each side masks it alike
 * (`margin`).
 *
 * Linear: each shape's body run, read from the right, is counted at most once per character.
 * @param text the text (a byte string is read alike: no byte past 127 is a body's)
 * @returns the masked spans, [start, end), left to right, none touching
 */
export function githubTokenSpans(text: string): [number, number][] {
    const out: [number, number][] = [];
    let i = text.indexOf("g");
    if (i < 0) return out;
    const runs: (Uint16Array | undefined)[] = [];
    const runOf = (k: number): Uint16Array => {
        let run = runs[k];
        if (run) return run;
        const { body, max } = TOKEN_PARTS[k];
        run = runs[k] = new Uint16Array(text.length + 1);
        for (let j = text.length - 1; j >= 0; j--) { const c = text.charCodeAt(j); run[j] = c < 128 && body[c] ? Math.min(run[j + 1] + 1, max + 1) : 0; }
        return run;
    };
    for (; i >= 0; i = text.indexOf("g", i + 1)) {
        for (let k = 0; k < TOKEN_PARTS.length; k++) {
            const t = TOKEN_PARTS[k];
            t.at.lastIndex = i;
            if (!t.at.test(text)) continue;
            const r = runOf(k)[i + t.length];
            if (r < t.min) continue;
            const end = i + t.length + Math.min(r, t.max);
            const last = out[out.length - 1];
            if (last && i <= last[1]) last[1] = Math.max(last[1], end); else out.push([i, end]);
        }
    }
    return out;
}

/**
 * A text with each GitHub token span ({@link githubTokenSpans}) replaced by `put`.
 * @param text the text
 * @param put what stands in for each span
 * @returns the text, and how many spans were replaced
 */
export function replaceGithubTokens(text: string, put: string): { text: string; count: number } {
    const spans = githubTokenSpans(text);
    if (!spans.length) return { text, count: 0 };
    let out = "", pos = 0;
    for (const [a, b] of spans) { out += text.slice(pos, a) + put; pos = b; }
    return { text: out + text.slice(pos), count: spans.length };
}

/** The front of a GitHub token at the end of a text ({@link GITHUB_TOKEN_SHAPES}): any part of a prefix (`g`, `gh`,
 *  `ghp`, `git` … `github_pat`), or a whole prefix and a body short of the shape's least. */
export const GITHUB_TOKEN_FRONT = new RegExp(`(?:${GITHUB_TOKEN_SHAPES.flatMap((t) => [
    ...t.prefix.slice(0, -1).map((_, k) => t.prefix.slice(0, k + 1).join("")),
    `${t.prefix.join("")}${t.body}{0,${t.min - 1}}`,
]).join("|")})$`);

/** What stands in for one. */
export const GITHUB_TOKEN_PUT = "[a GitHub token]";

/**
 * Every marker the runtime can write into a shown name in place of a masked value: the registry's `[REDACTED` (bare
 * and `[REDACTED:<NAME>]`), the GitHub token's, and each config field's put. STATIC, whether or not that secret is set:
 * a refusal that held only while a secret is set would tell whoever is refused which secrets are set (ruling 131).
 */
export const SHOWN_MARKERS: readonly string[] = ["[REDACTED", GITHUB_TOKEN_PUT, SERVER, PRICES, API_KEY_PUT, MODEL_FILTER_PUT];

/**
 * Whether text holds a marker a masked name is shown with ({@link SHOWN_MARKERS}), anywhere in it.
 * @param text a name, a path or a glob
 * @returns true when one is present
 */
export function holdsShownMarker(text: string): boolean {
    return SHOWN_MARKERS.some((m) => text.includes(m));
}

/** The longest token match ({@link githubTokenSpans}) starting at one offset: `github_pat_` and 255 characters. */
export const GITHUB_TOKEN_MAX = 266;

/** Shorter than this, an API key is a placeholder (`ollama`, `EMPTY`, `sk-1234`) and also an ordinary word. */
const MIN_KEY = 12;

/**
 * A host name to scrub on its own, without its port: one with a dot or a colon (a domain, an IP address), never a
 * dotless docker name ("ollama") or a loopback name, which are ordinary words in a page or a model's text.
 * @param name a host name, bracketed when IPv6
 * @returns the forms to scrub, empty when it is not to be scrubbed bare
 */
function bareHost(name: string): string[] {
    if (!/[.:]/.test(name) || LOOPBACK.has(name.toLowerCase())) return [];
    return [name, name.replace(/^\[|\]$/g, "")];
}

/**
 * A URL's host as written, to scrub when it carries a port; a portless one is its host name, which `bareHost` decides.
 * @param host the host with any port
 * @returns the forms to scrub
 */
function withPort(host: string): string[] {
    return /:\d+$/.test(host) ? [host] : bareHost(host);
}

/**
 * Each form a URL takes in an error: the URL as configured, its origin (the worker builds `${origin}/api/models` and
 * the like from it), its host with any port, and the host name alone, each as typed (a Unicode or mixed-case host)
 * and as the URL parser writes it (punycode, lower case).
 * @param url a configured URL, or empty
 * @returns the strings to replace, longest first by the caller
 */
function urlForms(url: string): string[] {
    const u = (url || "").trim();
    if (!u) return [];
    const out = [u, u.replace(/\/+$/, "")];
    const typed = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/?#]*@)?([^/?#]+)/i.exec(u)?.[1];
    if (typed) out.push(...withPort(typed), ...bareHost(typed.replace(/:\d+$/, "")));
    try {
        const p = new URL(u);
        out.push(p.origin, ...withPort(p.host), ...bareHost(p.hostname));
    } catch { /* not a URL: the string as given is all there is */ }
    return out.filter((s) => s.length >= 4);
}

/**
 * A secret and the forms it takes inside other text: JSON-escaped (with and without `\/`) and percent-encoded, which is
 * how a backend's error body or a redirect's query echoes it.
 * @param s the secret
 * @returns the forms, the secret itself first
 */
function encodedForms(s: string): string[] {
    const json = JSON.stringify(s).slice(1, -1);
    return [s, json, json.replace(/\//g, "\\/"), encodeURIComponent(s)];
}

/** One config field's secrets: the slug its fakes are derived under (SECRET_HANDLES.md, rulings 100 and 101) and its
 *  substitutions, in the order `secretsOf` builds them. */
export interface SecretField { slug: string; subs: SecretSub[] }

/** The API key's slug, also its `[REDACTED:<NAME>]` name. */
export const API_KEY_SLUG = "window-ml-api-key";

/**
 * A config's secrets by field, in a fixed order (the server, the prices, the API key, the model filter), each with
 * the forms `secretsOf` scrubs: the order a fake is derived in, so a field's fakes never move when another changes.
 * @param config the stored config, or the part of it that is known
 * @returns every field, those with no secret holding no substitutions
 */
export function secretFieldsOf(config: Partial<Pick<MlConfig, "chatUrl" | "apiKey" | "modelFilter" | "priceSnapshotUrl">>): SecretField[] {
    const key = (config.apiKey ?? "").trim();
    const filter = (config.modelFilter ?? "").trim();
    const filterSubs: SecretSub[] = [];
    if (filter) {
        // The form the worker's errors write it in ("blocked by the model filter (/re/)"), parenthesised so a short
        // filter does not take `/a/` out of every path; the bare pattern only when it cannot be a model's name.
        filterSubs.push({ find: `(/${filter}/)`, put: `(${MODEL_FILTER_PUT})` });
        if (REGEX_META.test(filter) && filter.length >= 4) filterSubs.push(...encodedForms(filter).map((find) => ({ find, put: MODEL_FILTER_PUT })));
    }
    return [
        { slug: "window-ml-server", subs: urlForms(config.chatUrl ?? "").flatMap(encodedForms).map((find) => ({ find, put: SERVER, ci: true })) },
        { slug: "window-ml-prices", subs: urlForms(config.priceSnapshotUrl ?? "").flatMap(encodedForms).map((find) => ({ find, put: PRICES, ci: true })) },
        { slug: API_KEY_SLUG, subs: key.length >= MIN_KEY ? encodedForms(key).map((find) => ({ find, put: API_KEY_PUT })) : [] },
        { slug: "window-ml-model-filter", subs: filterSubs },
    ];
}

/**
 * The secrets in a config, as the substitutions `scrubSecrets` applies: the chat server's URL in each form, the
 * price service's, the API key, and the model filter. Longest first, so a URL is replaced before its own host.
 * @param config the stored config, or the part of it that is known
 * @returns the substitutions
 */
export function secretsOf(config: Partial<Pick<MlConfig, "chatUrl" | "apiKey" | "modelFilter" | "priceSnapshotUrl">>): SecretSub[] {
    return mergeSecrets([secretFieldsOf(config).flatMap((f) => f.subs)]);
}

/**
 * Several configs' substitutions as one list: each `find` once, longest first.
 * @param lists from `secretsOf`, one per config
 * @returns the merged substitutions
 */
export function mergeSecrets(lists: readonly (readonly SecretSub[])[]): SecretSub[] {
    const seen = new Set<string>();
    return lists.flat().filter((s) => s.find.length > 0 && !seen.has(s.find) && !!seen.add(s.find)).sort((a, b) => b.find.length - a.find.length);
}

/** Regex-escaped, for a literal search in any letter case. */
const escapeRe = (s: string): string => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/**
 * Text with every secret replaced: the one rule for an error's text that leaves the worker for a page or the model.
 * @param text the text
 * @param secrets from `secretsOf`
 * @returns the text, with each secret's placeholder in its place
 */
export function scrubSecrets(text: string, secrets: readonly SecretSub[]): string {
    let out = replaceGithubTokens(text, GITHUB_TOKEN_PUT).text;
    for (const s of secrets) {
        if (s.ci) out = out.replace(new RegExp(escapeRe(s.find), "gi"), () => s.put);
        else if (out.includes(s.find)) out = out.split(s.find).join(s.put);
    }
    return out;
}

/** A key whose string value is error text. */
const ERROR_KEY = /error$/i;

/**
 * A response with every string under an error key (`error`, `transportError`: any key ending in "error") scrubbed, at
 * any depth: how the worker answers a page. Data fields are the handler's answer and are left as they are; an error is
 * the worker's own text, or a backend's body it quotes.
 * @param value the response
 * @param secrets from `secretsOf`
 * @param depth how deep to look; nothing a handler answers nests further
 * @returns the response, copied where something changed
 */
export function scrubErrors<T>(value: T, secrets: readonly SecretSub[], depth = 6): T {
    if (!secrets.length) return value;
    return mapErrorStrings(value, (s) => scrubSecrets(s, secrets), depth);
}

/**
 * A response with `f` applied to every string under an error key, at any depth: the walk `scrubErrors` does, for a
 * caller that scrubs with more than the config's secrets.
 * @param value the response
 * @param f what each error string becomes
 * @param depth how deep to look
 * @returns the response, copied where something changed
 */
export function mapErrorStrings<T>(value: T, f: (s: string) => string, depth = 6, inside = false): T {
    // `inside`: the walk is under an error key, so every string below it is error text (`{ error: { message } }`,
    // `{ error: [ ... ] }`), not only one whose own key ends in "error".
    if (typeof value === "string") return (inside ? f(value) : value) as T;
    if (depth < 0 || value == null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
        let changed = false;
        const out = value.map((v) => { const s = mapErrorStrings(v, f, depth - 1, inside); if (s !== v) changed = true; return s; });
        return (changed ? out : value) as T;
    }
    let out: Record<string, unknown> | null = null;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const s = mapErrorStrings(v, f, depth - 1, inside || ERROR_KEY.test(k));
        if (s !== v) (out ??= { ...(value as Record<string, unknown>) })[k] = s;
    }
    return (out ?? value) as T;
}

/**
 * The first `n` characters of a backend's body, cut before any secret the cut would land inside: a cut through the key
 * or the URL leaves a prefix no form in `secrets` matches. How the worker quotes a body in an error.
 * @param text the body
 * @param n how many characters to keep at most
 * @param secrets from `secretsOf`
 * @returns the clipped body
 */
export function clipClear(text: string, n: number, secrets: readonly SecretSub[]): string {
    let cut = Math.min(n, text.length);
    for (let moved = true; moved && cut > 0 && cut < text.length;) {
        moved = false;
        for (const s of secrets) {
            const lo = Math.max(0, cut - s.find.length + 1);
            const win = text.slice(lo, cut + s.find.length - 1);
            const at = s.ci ? win.toLowerCase().indexOf(s.find.toLowerCase()) : win.indexOf(s.find);
            if (at >= 0 && lo + at < cut) { cut = lo + at; moved = true; }
        }
    }
    return text.slice(0, cut);
}

/** Each UTF-16 code unit's canonical case, built on first use: the table {@link foldCase} reads. */
let canonical: Uint16Array | undefined; // state: cache

/**
 * The canonical case of every UTF-16 code unit as a regular expression with the `i` flag and no `u` flag compares
 * characters (ECMA-262, Canonicalize): the code unit's `toUpperCase`, kept as it is when that is not one code unit (`ß`,
 * `İ`'s lower case) or when it would map a non-ASCII character to an ASCII one (`ſ`, the Kelvin sign).
 * @returns the table, indexed by code unit
 */
function canonicalTable(): Uint16Array {
    const t = new Uint16Array(65536);
    for (let c = 0; c < 65536; c++) {
        const u = String.fromCharCode(c).toUpperCase();
        t[c] = u.length !== 1 || (c >= 128 && u.charCodeAt(0) < 128) ? c : u.charCodeAt(0);
    }
    return t;
}

/**
 * Text folded for a case-insensitive match the way a `gi` regular expression matches it, one code unit for one, so every
 * UTF-16 offset holds: two texts fold equal exactly when one, as a regex literal with `i`, matches the other (`ς`, `σ`
 * and `Σ` alike, `İ` only itself). The scrub once matched a case-insensitive form with such a regex; lowering the whole
 * text with `toLowerCase` made `İ` two code units and moved every later hit. For text only: bytes read as one character
 * each fold with `foldAscii` (secret-mask.ts).
 * @param s the text
 * @returns the folded text, as long as `s`
 */
export function foldCase(s: string): string {
    const t = (canonical ??= canonicalTable());
    // The native upper case IS the canonical case of every code unit but the exceptions (an upper case of more than one
    // unit, a non-ASCII one mapped to ASCII), and maps each unit alone: a text without them folds in one native call.
    if (!(exceptions ??= exceptionPattern(t)).test(s)) return s.toUpperCase();
    // Otherwise each exception is looked up (a lone surrogate too: the table keeps it, where a decoder reads U+FFFD).
    return s.replace(/[^\0-\x7f]/g, (m) => String.fromCharCode(t[m.charCodeAt(0)])).replace(/[a-z]+/g, (m) => m.toUpperCase());
}

/** The code units whose canonical case is not their `toUpperCase`, as one character class, built on first use. */
let exceptions: RegExp | undefined; // state: cache

/**
 * A pattern matching each code unit whose canonical case differs from its `toUpperCase` (`ß`, `ı`, the Kelvin sign), and
 * each high surrogate.
 * @param t the canonical table
 * @returns the pattern
 */
function exceptionPattern(t: Uint16Array): RegExp {
    const hex = (c: number): string => `\\u${c.toString(16).padStart(4, "0")}`;
    let cls = "";
    for (let c = 0; c < 65536; c++) if (String.fromCharCode(c).toUpperCase() !== String.fromCharCode(t[c])) cls += hex(c);
    // A high surrogate too: a whole text's toUpperCase reads a pair as one character (Deseret "𐐨" to "𐐀"), where the
    // regex compares code units and keeps both.
    return new RegExp(`[${cls}${hex(0xd800)}-${hex(0xdbff)}]`);
}
