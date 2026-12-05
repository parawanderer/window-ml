// Outbound-fetch layer for the service worker — the credentialed/uncredentialed GETs behind ml.fetch, the
// rendered (JS-executing) fetch, and the Google Sheets CSV pull for python_exec. Extracted from background.ts
// verbatim. This is where the security-sensitive fetch guards live co-located: SHEET_URL_OK hard-locks the
// CREDENTIALED sheet fetch to the docs.google.com export endpoint (the raw FETCH_SHEET message is page-
// reachable, so without it it's a cookie-authenticated read-any-URL exfil primitive), and only a safelisted,
// non-auth subset of response headers is ever surfaced. Callers gate approval upstream (injected.ts); these
// functions assume the decision was already made.
import type { FetchResult, FetchFormat, FetchAttempt } from "../contract/contract-fetch";
import { acceptLanguageFrom } from "../contract/contract-fetch";
import { classifyContent, jsonShape, markdownAlternateHref, resolveMarkdownAlternate, markdownSiblingUrl, isMarkdownResponse, typeFromExtension, typeFromHeader } from "../dom/dom";
import { looksParquet, tableFromParquet, looksArrowFile, tableFromArrow, MAX_TABLE_ROWS } from "../table/table-data";
import type { ValueFormat } from "../pointers/value-store";
import { readCapped, decodeCapped, binaryKind } from "./body-read";
import { ensureDebuggerAttached, releaseDebugger } from "./sw-cdp";
import { incognitoEnableSteps } from "../util";
import { noteAgentTab } from "./sw-start-approval";
import { judgedFetch, prepareRenderGuard, MAX_HOPS, RedirectRefused, type HopJudge, type RenderGuard } from "./sw-redirects";
import { PrivacyRefused, privacyRefusal, sessionCovered } from "./sw-privacy";

// ---- Google Sheets CSV fetch (python_exec `sheet`) ----
// Fetch the sheet's CSV export with the user's own cookies (credentials:"include"), so a
// PRIVATE sheet they can see works — the page DOM can't (Sheets renders to canvas). If they
// aren't signed in / lack access, Google redirects the export to an HTML login page instead
// of CSV; detect that and return an actionable error the model relays to the user.
// Only a Google Sheets CSV-export URL may be fetched here. This is the ONLY defense against a
// hostile page: the approval gate lives client-side (injected.ts), but the raw FETCH_SHEET message
// is reachable by any page via the content-script relay, and this fetch is CREDENTIALED — without
// this check it's a cookie-authenticated "read any URL" (SSRF/exfil) primitive. Confine it to the
// docs.google.com export endpoint; Google's own redirects (login/large-file) are still followed.
export const SHEET_URL_OK = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/[A-Za-z0-9_-]+\/export\?/;

// The sheet's TITLE from the export's Content-Disposition ("Name - Tab.csv" → "Name"). Shared by the
// full CSV fetch and the title-only HEAD (approval chip). A background fetch with host permission reads
// all headers (no CORS limit). null on a missing/garbled header.
export function sheetNameFromDisposition(cd: string | null): string | null {
    try {
        // PREFER filename* (RFC 5987, UTF-8 %-encoded → keeps spaces) over the ASCII `filename=`
        // fallback, which Google SPACE-STRIPS ("quarterly sales" → "quarterlysales"). Google sends both;
        // the plain one appears first, so a naive left-to-right match picks the wrong (stripped) one.
        const star = /filename\*=(?:[^']*'')?([^;]+)/i.exec(cd || "");
        const plain = /filename="?([^";]+)"?/i.exec(cd || "");
        const enc = star ? star[1].trim() : (plain ? plain[1].trim() : "");
        if (!enc) return null;
        const fn = star ? decodeURIComponent(enc) : enc;   // only filename* is %-encoded
        // "<Spreadsheet> - <Tab>.csv" → the SPREADSHEET name. Strip the LAST "-<tab>" segment (spaces
        // around the dash optional — Google's filename separator varies), keeping earlier dashes.
        return fn.replace(/\.csv$/i, "").replace(/\s*-\s*[^-]*$/, "").trim() || null;
    } catch { return null; }
}

// The largest body ml.fetch keeps. `ml.fetch()` is meant to feed CODE (parse a whole JSON/CSV/source file
// in `exec`/`python_exec`), so it must NOT truncate at a small context-sized cap — the model-facing DISPLAY
// is clipped separately (the fetch_url tool's clipOut, and exec/python's own output clip), so this bound is
// only a memory/message-channel safety net for a pathologically huge response, set well above realistic files.
const FETCH_URL_MAX = 8_000_000;
/** Browser-IDENTITY request headers for ml.fetch, so a fetch acts like the user's own browser rather than a
 *  bare programmatic request — many sites (GitHub's "Whoa there!" abuse page) block the latter's tell-tale
 *  missing headers. This sends the browser's PUBLIC identity (its real User-Agent + Accept-Language), NOT the
 *  user's private data: no cookies here (those ride only the gated `credentials:"include"` path). We set only
 *  headers `fetch` actually lets us override — `Sec-Fetch-*`/`Origin`/`Referer`/`Cookie` are browser-controlled
 *  (forbidden header names) and left untouched; `Accept`/`Accept-Language` are CORS-safelisted, and modern
 *  Chrome allows overriding `User-Agent`. */
function browserFetchHeaders(accept?: string): Record<string, string> {
    // HTML/XML first like a browser, but welcome JSON/anything — ml.fetch reads APIs too. `accept` overrides it
    // for the Markdown ladder's first rung (see MD_ACCEPT).
    const h: Record<string, string> = { "Accept": accept || "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8" };
    try { if (typeof navigator !== "undefined" && navigator.userAgent) h["User-Agent"] = navigator.userAgent; } catch { /* no navigator → skip */ }
    try {
        const langs = typeof navigator !== "undefined"
            ? (navigator.languages && navigator.languages.length ? [...navigator.languages] : [navigator.language])
            : [];
        const al = acceptLanguageFrom(langs.filter(Boolean) as string[]);
        if (al) h["Accept-Language"] = al;
    } catch { /* skip */ }
    return h;
}
/** Perform the actual GET for ml.fetch (host permissions bypass CORS). Uncredentialed (no cookies) unless
 *  `credentials` is set — then it sends the user's cookies (the gated as-you path). Classifies the body by
 *  header AND content (a server can mislabel), pre-parses JSON, and caps the size. Throws on a
 *  network/permission failure (the handler turns that into an actionable message). */
// Pull ONLY the safelisted, non-sensitive response headers into FetchResult.headers. A SAFELIST (not a
// denylist) is definitive: an auth-bearing header (Cookie/Set-Cookie/Authorization/WWW-Authenticate/CSRF/API-
// key/…) is simply never read, so a fetch can never surface the user's session. Absent headers are omitted.
function safeResponseHeaders(h: Headers): NonNullable<FetchResult["headers"]> | undefined {
    const map: [keyof NonNullable<FetchResult["headers"]>, string][] = [
        ["link", "link"], ["etag", "etag"], ["lastModified", "last-modified"], ["retryAfter", "retry-after"],
        ["contentLength", "content-length"], ["contentDisposition", "content-disposition"],
        ["cacheControl", "cache-control"], ["date", "date"],
    ];
    const out: NonNullable<FetchResult["headers"]> = {};
    let any = false;
    for (const [field, name] of map) { const v = h.get(name); if (v != null) { out[field] = v; any = true; } }
    return any ? out : undefined;
}
// Markdown ranked first, but everything still welcome — a strict negotiator must never 406 us, and a JSON API
// that ignores Accept keeps answering JSON. Measured: this alone gets the twin from 9 of the 11 docs sites
// that publish one (docs.github.com and Cloudflare answer ONLY this way, never a `.md` URL).
const MD_ACCEPT = "text/markdown, text/x-markdown;q=0.9, text/html;q=0.8, application/json;q=0.8, */*;q=0.7";

// Origins whose derived `.md` sibling missed, for this service-worker's lifetime. Only rung 3 consults it:
// the negotiated GET (rung 1) costs no extra request, so it always runs. Deliberately NOT persisted — a site
// that adds Markdown support tomorrow should not be remembered as lacking it for days.
const noSiblingOrigins = new Set<string>();

/** Might this response be a BINARY table (Parquet) rather than text? Cheap and deliberately loose — it only
 *  decides whether to read the body as BYTES, and the magic-byte check on those bytes is what actually
 *  decides. Generic `application/octet-stream` is included because that is how most static hosts serve a
 *  `.parquet`, and a body that turns out not to be Parquet is decoded as text below with nothing lost. */
function maybeBinaryTable(contentType: string, url: string): boolean {
    const ct = contentType.split(";")[0].trim().toLowerCase();
    const ext = typeFromExtension(url)?.type;
    return ct.includes("parquet") || typeFromHeader(ct) === "arrow" || ct === "application/octet-stream" || ext === "parquet" || ext === "arrow";
}

/** The most bytes a possibly-BINARY body may be read to. Larger than the text cap because a binary table is
 *  denser than text and, unlike text, useless as a prefix — but still a cap, where there used to be none. A
 *  mislabelled text body served as `application/octet-stream` can be read this far before it is recognised as
 *  text; that is bounded, which is the point, where the old `arrayBuffer()` was not. */
const FETCH_BINARY_MAX = 64_000_000;
/** The most bytes a DELIMITED table body (CSV/TSV, by its media type or extension) is read to. The page still gets only
 *  the first `FETCH_URL_MAX` as text; the rest is read so the whole body can go to the value store, where a table past
 *  the text cap is exactly what a pointer read needs. Past this it is a prefix like any other text, and nothing is stored. */
const FETCH_TABLE_MAX = 64_000_000;

/** One GET, returning the pieces every rung needs. Never throws for a non-2xx — only for a network failure.
 *
 *  THE CAP IS APPLIED WHILE READING (`readCapped`). This used to be `res.text()` followed by a slice, which caps
 *  what is kept rather than what is read: a 1 GB body was held whole first. The text cap is now in BYTES, so a
 *  body of multi-byte characters stops a little earlier in characters than it did — the bound that matters is
 *  memory, and memory is bytes.
 *
 *  A response that might be a binary table is read as bytes and, if the magic says it is not one after all,
 *  decoded to text here — so a mislabelled body costs a decode rather than being corrupted by a text read before
 *  anything can look at it. */
async function rawGet(url: string, credentials: boolean, accept?: string, judge?: HopJudge): Promise<{ res: Response; text: string; bytes?: ArrayBuffer; arrow?: ArrayBuffer; whole?: Uint8Array; truncated: boolean; parquetTooLarge?: number; arrowTooLarge?: number; binary?: { kind: string; size: number }; ms: number }> {
    const t0 = Date.now();
    // A judge follows only the hops it allows (sw-redirects.ts); without one, the browser follows every hop.
    const init: RequestInit = { method: "GET", credentials: credentials ? "include" : "omit", headers: browserFetchHeaders(accept) };
    const res = judge ? await judgedFetch(url, init, judge) : await fetch(url, { ...init, redirect: "follow" });
    if (maybeBinaryTable(res.headers?.get?.("content-type") || "", res.url || url)) {
        const { bytes, truncated } = await readCapped(res, FETCH_BINARY_MAX);
        const isParquetStart = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x41 && bytes[2] === 0x52 && bytes[3] === 0x31;
        if (isParquetStart) {
            // A Parquet file's footer — its schema and row-group index — is at the END, so a prefix of one cannot
            // be read at all. Say it is too large rather than decoding a fragment or, worse, falling through to
            // run a text decoder over compressed column data.
            if (truncated) return { res, text: "", truncated: true, parquetTooLarge: FETCH_BINARY_MAX, ms: Date.now() - t0 };
            const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
            if (looksParquet(buf)) return { res, text: "", bytes: buf, truncated: false, ms: Date.now() - t0 };
        }
        // ARROW IPC: the File format by its `ARROW1` magic, whatever it was served as; the Stream format, which has
        // no magic, only when its media type or extension says so — the decode is what then settles it.
        const declaredArrow = typeFromHeader(res.headers?.get?.("content-type") || "") === "arrow" || typeFromExtension(res.url || url)?.type === "arrow";
        const arrowStart = bytes.length >= 6 && bytes[0] === 0x41 && bytes[1] === 0x52 && bytes[2] === 0x52 && bytes[3] === 0x4f && bytes[4] === 0x57 && bytes[5] === 0x31;
        if (arrowStart || declaredArrow) {
            // A File's schema and record-batch index are in its FOOTER, so a prefix is unreadable, as with Parquet.
            if (truncated) return { res, text: "", truncated: true, arrowTooLarge: FETCH_BINARY_MAX, ms: Date.now() - t0 };
            const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
            if (arrowStart ? looksArrowFile(buf) : true) return { res, text: "", arrow: buf, truncated: false, ms: Date.now() - t0 };
        }
        const cut = truncated || bytes.length > FETCH_URL_MAX;
        const kind = binaryKind(bytes);
        if (kind) return { res, text: "", truncated, binary: { kind, size: bytes.length }, ms: Date.now() - t0 };
        return { res, text: decodeCapped(bytes.length > FETCH_URL_MAX ? bytes.subarray(0, FETCH_URL_MAX) : bytes, cut), truncated: cut, ms: Date.now() - t0 };
    }
    // A body that SAYS it is a delimited table is read further than text, so one past the text cap can still be stored
    // whole. The claim only sets how far to read: what the body is, is still decided from its bytes and content.
    const delimited = typeFromHeader(res.headers?.get?.("content-type") || "") === "csv" || typeFromExtension(res.url || url)?.type === "csv";
    const { bytes, truncated } = await readCapped(res, delimited ? FETCH_TABLE_MAX : FETCH_URL_MAX);
    // Checked on the BYTES, before any decode: a body nobody recognised was decoded as UTF-8 and reached the model
    // as control characters and replacement glyphs, labelled as text.
    const kind = binaryKind(bytes);
    if (kind) return { res, text: "", truncated, binary: { kind, size: bytes.length }, ms: Date.now() - t0 };
    if (bytes.length > FETCH_URL_MAX)
        return { res, text: decodeCapped(bytes.subarray(0, FETCH_URL_MAX), true), truncated: true, ...(truncated ? {} : { whole: bytes }), ms: Date.now() - t0 };
    return { res, text: decodeCapped(bytes, truncated), truncated, ms: Date.now() - t0 };
}

/** A fetched body kept for the value store: the bytes as they arrived (text for a delimited table) and what they are. */
export interface FetchedBody { bytes: ArrayBuffer | string; format: ValueFormat }
/** Receives the whole body of a fetched table whose `table` is only a PREVIEW of it (sw-values stores it). */
export type KeepBody = (body: FetchedBody) => void;

/** Would the page's parse of this delimited text stop short of its last row? Counted by line ends, which over-counts a
 *  quoted field holding a newline: that errs toward keeping a body whose table turns out whole, which costs disk until the
 *  idle sweep, never toward losing rows. */
function pastParseCap(text: string): boolean {
    let lines = text.length && !text.endsWith("\n") ? 1 : 0;
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) if (++lines > MAX_TABLE_ROWS + 1) return true;
    return false;
}

/** Hand a delimited body to `keep` when the page will only parse a prefix of it: text past the parse cap, or a body past
 *  the TEXT cap that was read whole (`whole`), which also tells the page its real length (`bodyLines`). A body clipped at
 *  the read cap is not kept: it is not the whole file either, and a stored prefix would be read later as though it were. */
function keepDelimited(out: FetchResult, keep: KeepBody | undefined, whole?: Uint8Array): FetchResult {
    if (out.type !== "csv" || !out.ok) return out;
    const format = /tab-separated/i.test(out.contentType) || /\.tsv(?:$|[?#])/i.test(out.url) ? "tsv" : "csv";
    if (whole) {
        out.bodyLines = lineCount(whole);
        keep?.({ bytes: whole.buffer.slice(whole.byteOffset, whole.byteOffset + whole.byteLength) as ArrayBuffer, format });
    } else if (keep && !out.truncated && pastParseCap(out.text)) keep({ bytes: out.text, format });
    return out;
}

/** Lines in a body, by line ends (a last line without one still counts). Over-counts a quoted field holding a newline. */
function lineCount(bytes: Uint8Array): number {
    let n = 0;
    for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0x0a) n++;
    return bytes.length && bytes[bytes.length - 1] !== 0x0a ? n + 1 : n;
}

/** Assemble the FetchResult from whichever response the ladder settled on. */
function buildResult(requested: string, r: { res: Response; text: string; truncated: boolean }): FetchResult {
    const contentType = r.res.headers.get("content-type") || "";
    const { type, language, byHeader, byContent, byExtension } = classifyContent(contentType, r.text, r.res.url || requested);
    const out: FetchResult = {
        url: r.res.url || requested, status: r.res.status, ok: r.res.ok, type, language,
        typeByHeader: byHeader, typeByContent: byContent, typeByExtension: byExtension, contentType, text: r.text,
        truncated: r.truncated || undefined, redirected: r.res.redirected || undefined,
        headers: safeResponseHeaders(r.res.headers),
    };
    // Pre-parse JSON only when it's whole — a truncated body can't parse. (type stays "json" so the agent knows.)
    // A parsed value also gets a compact TS-like `schema` (jsonShape) so the model can see the structure
    // without the whole payload — on the return object, and the tool can prefer it.
    if (type === "json" && !r.truncated) {
        try { out.json = JSON.parse(r.text); out.schema = jsonShape(out.json); } catch { /* mislabelled → leave as text */ }
    }
    return out;
}

/** A BINARY body that is not a table we decode. Its `text` DESCRIBES it, as a Parquet result's does, because
 *  every reader of `.text` expects something printable — and the answer to "what did this URL return" is the
 *  format and size, not its bytes. No negotiation note, no preview: there is nothing to read. */
function binaryResult(requested: string, r: { res: Response; truncated: boolean; binary: { kind: string; size: number } }): FetchResult {
    const contentType = r.res.headers?.get?.("content-type") || "";
    const size = `${r.binary.size.toLocaleString("en-US")}${r.truncated ? "+" : ""} bytes`;
    return {
        url: r.res.url || requested, status: r.res.status, ok: r.res.ok, type: "binary",
        typeByHeader: typeFromHeader(contentType), typeByContent: "binary", typeByExtension: typeFromExtension(r.res.url || requested),
        contentType,
        text: `(binary data, not text: ${r.binary.kind}${contentType ? `, served as ${contentType.split(";")[0].trim()}` : ""}, ${size}. Not shown. fetch_url reads text, HTML, JSON, XML, CSV/TSV and Parquet.)`,
        truncated: r.truncated || undefined, redirected: r.res.redirected || undefined,
        headers: safeResponseHeaders(r.res.headers),
    };
}

/** An Arrow IPC body past the binary cap: reported, not decoded, for Parquet's reason — a File's schema is at
 *  the end. */
function arrowTooLargeResult(requested: string, res: Response, cap: number): FetchResult {
    return {
        url: res.url || requested, status: res.status, ok: res.ok, type: "arrow",
        typeByHeader: typeFromHeader(res.headers?.get?.("content-type") || ""), typeByContent: "arrow",
        typeByExtension: typeFromExtension(res.url || requested),
        contentType: res.headers?.get?.("content-type") || "",
        text: `(an Arrow IPC file larger than ${Math.round(cap / 1e6)} MB — not read. Arrow keeps its schema and batch index at the END of the file, so a prefix cannot be decoded.)`,
        truncated: true, redirected: res.redirected || undefined,
    };
}

/** An Arrow IPC response → a FetchResult carrying the decoded table, exactly as `parquetResult` does it. A body
 *  that CLAIMED to be Arrow (a stream's media type) but does not decode is described as binary instead: the
 *  claim was the only evidence, and the bytes disagree. */
async function arrowResult(requested: string, r: { res: Response; arrow: ArrayBuffer }, keep?: KeepBody): Promise<FetchResult> {
    const contentType = r.res.headers.get("content-type") || "";
    const out: FetchResult = {
        url: r.res.url || requested, status: r.res.status, ok: r.res.ok, type: "arrow",
        typeByHeader: typeFromHeader(contentType), typeByContent: "arrow",
        typeByExtension: typeFromExtension(r.res.url || requested),
        contentType,
        text: `(an Arrow IPC table, ${r.arrow.byteLength.toLocaleString("en-US")} bytes — binary, so there is no text body; read \`table\`)`,
        redirected: r.res.redirected || undefined,
        headers: safeResponseHeaders(r.res.headers),
    };
    try { out.table = await tableFromArrow(r.arrow); }
    catch (e) {
        const kind = binaryKind(new Uint8Array(r.arrow)) ?? "data that did not decode as Arrow";
        return binaryResult(requested, { res: r.res, truncated: false, binary: { kind, size: r.arrow.byteLength } });
    }
    if (keep && out.table?.truncated) keep({ bytes: r.arrow, format: looksArrowFile(r.arrow) ? "arrow-file" : "arrow-stream" });
    return out;
}

/** A Parquet body past the binary cap. Reported, not decoded: its footer is at the end, so the part that was
 *  read is not a smaller table, it is unreadable — and `truncated` alone would suggest a usable prefix. */
function parquetTooLargeResult(requested: string, res: Response, cap: number): FetchResult {
    return {
        url: res.url || requested, status: res.status, ok: res.ok, type: "parquet",
        typeByHeader: typeFromHeader(res.headers?.get?.("content-type") || ""), typeByContent: "parquet",
        typeByExtension: typeFromExtension(res.url || requested),
        contentType: res.headers?.get?.("content-type") || "",
        text: `(a Parquet file larger than ${Math.round(cap / 1e6)} MB — not read. Parquet keeps its schema and row index at the END of the file, so a prefix cannot be decoded.)`,
        truncated: true, redirected: res.redirected || undefined,
    };
}

/** A Parquet response → a FetchResult carrying the decoded table. `text` holds a one-line DESCRIPTION rather
 *  than the bytes: every reader of `.text` expects something printable, and a caller that fell through to it
 *  should be told what this is instead of being handed mojibake. A decode failure is reported the same way —
 *  the fetch itself succeeded, so it is not an error, it is a body we could not read. */
async function parquetResult(requested: string, r: { res: Response; bytes: ArrayBuffer }, keep?: KeepBody): Promise<FetchResult> {
    const out: FetchResult = {
        url: r.res.url || requested, status: r.res.status, ok: r.res.ok, type: "parquet",
        typeByHeader: typeFromHeader(r.res.headers.get("content-type") || ""), typeByContent: "parquet",
        typeByExtension: typeFromExtension(r.res.url || requested),
        contentType: r.res.headers.get("content-type") || "",
        text: `(a Parquet file, ${r.bytes.byteLength.toLocaleString("en-US")} bytes — binary, so there is no text body; read \`table\`)`,
        redirected: r.res.redirected || undefined,
        headers: safeResponseHeaders(r.res.headers),
    };
    try { out.table = await tableFromParquet(r.bytes); }
    catch (e) { out.text = `(a Parquet file, ${r.bytes.byteLength.toLocaleString("en-US")} bytes, which could not be decoded: ${e instanceof Error ? e.message : String(e)})`; }
    if (keep && out.table?.truncated) keep({ bytes: r.bytes, format: "parquet" });
    return out;
}

/** Perform the GET for ml.fetch (host permissions bypass CORS). Uncredentialed (no cookies) unless
 *  `credentials` is set — then it sends the user's cookies (the gated as-you path).
 *
 *  With `format: "markdown"` (the default) this runs the NEGOTIATION LADDER for the site's own Markdown, which
 *  is authored rather than derived and typically an order of magnitude smaller than the page it mirrors:
 *
 *    1. `accept`   — the SAME request, asking for Markdown. Costs nothing extra, and its miss IS the HTML
 *                    fallback we need anyway, so this rung is never a HEAD and never wasted.
 *    2. `declared` — the `<link rel="alternate" type="text/markdown">` in that HTML. Free to evaluate (we hold
 *                    the body) and AUTHORITATIVE where derivation cannot be: docs.github.com publishes its twin
 *                    at `/api/article/body?pathname=…`, which no guess would ever find.
 *    3. `sibling`  — the derived `.md`/`index.md`. The guess, so it goes last and is skipped for an origin
 *                    already known not to serve one.
 *    4. `convert`  — our own HTML→Markdown, applied page-side. The status quo.
 *
 *  Rungs 2-4 run only when rung 1 came back HTML: a JSON API answers at rung 1 and the ladder stops there, so
 *  a data fetch pays exactly one request, as before. Throws on a network/permission failure (the handler turns
 *  that into an actionable message).
 *
 *  `keep` receives the whole body of a table the result only PREVIEWS (past the parse cap), for the value store. It is a
 *  callback rather than a store call because the caller may still withhold the result (a redirect off the approved
 *  origin), and a body nobody was given must not be stored.
 *
 *  `judge`, when given, decides every redirect hop of every rung before its target is requested (sw-redirects.ts). */
export async function fetchUrlContent(url: string, credentials = false, format: FetchFormat = "markdown", keep?: KeepBody, judge?: HopJudge): Promise<FetchResult> {
    // A URL whose extension already names a data/code file never negotiates: there is no prose twin, and
    // sending a Markdown-first Accept to an API that honours it could change what comes back.
    const dataShape = ["json", "csv", "parquet", "arrow", "code"].includes(typeFromExtension(url)?.type || "");
    const negotiating = format === "markdown" && !dataShape;
    const first = await rawGet(url, credentials, negotiating ? MD_ACCEPT : undefined, judge);
    // A BINARY table short-circuits everything: there is no Markdown twin of a Parquet file, and no text body
    // to classify. It is decoded HERE, in the worker, rather than shipped to the page as bytes — the page
    // wants the table, and a TableLike crosses the message channel far more cheaply than the file does.
    if (first.bytes) return await parquetResult(url, first as { res: Response; bytes: ArrayBuffer }, keep);
    if (first.parquetTooLarge) return parquetTooLargeResult(url, first.res, first.parquetTooLarge);
    if (first.arrow) return await arrowResult(url, first as typeof first & { arrow: ArrayBuffer }, keep);
    if (first.arrowTooLarge) return arrowTooLargeResult(url, first.res, first.arrowTooLarge);
    if (first.binary) return binaryResult(url, first as typeof first & { binary: { kind: string; size: number } });
    if (!negotiating) return keepDelimited(buildResult(url, first), keep, first.whole);

    const attempts: FetchAttempt[] = [];
    const record = (a: FetchAttempt): FetchAttempt => { attempts.push(a); return a; };
    const ctOf = (r: { res: Response }): string => r.res.headers.get("content-type") || "";
    const done = (r: typeof first, requested: string, by: FetchAttempt["strategy"]): FetchResult => {
        const out = buildResult(requested, r);
        out.negotiation = { wanted: format, attempts, resolvedBy: by };
        return out;
    };

    // ---- rung 1: content negotiation on the original URL ----
    const firstIsMd = isMarkdownResponse(first.res.ok, ctOf(first), first.text);
    record({ strategy: "accept", url, status: first.res.status, contentType: ctOf(first), bytes: first.text.length, ms: first.ms,
             outcome: firstIsMd ? "hit" : "not-markdown" });
    if (firstIsMd) {
        record({ strategy: "declared", url: "", outcome: "skipped", note: "not attempted — already resolved" });
        record({ strategy: "sibling", url: "", outcome: "skipped", note: "not attempted — already resolved" });
        record({ strategy: "convert", url: "", outcome: "skipped", note: "not used" });
        return done(first, url, "accept");
    }
    // Anything that isn't HTML is the resource itself (a JSON API, a CSV, a source file) — there is no twin to
    // look for and the ladder stops. The remaining rungs only make sense for a rendered document.
    const firstResult = buildResult(url, first);
    if (firstResult.type !== "html") {
        record({ strategy: "declared", url: "", outcome: "skipped", note: `not attempted — the body is ${firstResult.type}, not a document` });
        record({ strategy: "sibling", url: "", outcome: "skipped", note: "not attempted" });
        record({ strategy: "convert", url: "", outcome: "skipped", note: "not needed" });
        firstResult.negotiation = { wanted: format, attempts, resolvedBy: "accept" };
        return keepDelimited(firstResult, keep, first.whole);
    }
    // Every later rung derives from the FINAL url, not the requested one: a redirect is how `…/guide` becomes
    // `…/guide/`, which is exactly what flips the sibling from `.md` to `index.md`.
    const landed = first.res.url || url;

    // ---- rung 2: the twin the page DECLARES ----
    const declaredHref = markdownAlternateHref(first.text);
    const declared = resolveMarkdownAlternate(declaredHref, landed);
    if (!declared) {
        record({ strategy: "declared", url: declaredHref || "", outcome: "skipped",
                 note: declaredHref ? "declared, but cross-origin — a page-supplied URL doesn't ride this page's grant" : "the page declares none" });
    } else {
        try {
            const r = await rawGet(declared, credentials, undefined, judge);
            const hit = isMarkdownResponse(r.res.ok, ctOf(r), r.text);
            record({ strategy: "declared", url: declared, status: r.res.status, contentType: ctOf(r), bytes: r.text.length, ms: r.ms,
                     outcome: hit ? "hit" : "not-markdown" });
            if (hit) {
                record({ strategy: "sibling", url: "", outcome: "skipped", note: "not attempted — the site named its own" });
                record({ strategy: "convert", url: "", outcome: "skipped", note: "not used" });
                return done(r, declared, "declared");
            }
        } catch (e) {
            record({ strategy: "declared", url: declared, outcome: "error", note: (e as Error)?.message || String(e) });
        }
    }

    // ---- rung 3: the derived sibling (the guess) ----
    const sibling = markdownSiblingUrl(landed);
    let origin = ""; try { origin = new URL(landed).origin; } catch { /* keep "" */ }
    if (!sibling) {
        record({ strategy: "sibling", url: "", outcome: "skipped", note: "nothing to derive from this URL" });
    } else if (origin && noSiblingOrigins.has(origin)) {
        record({ strategy: "sibling", url: sibling, outcome: "skipped", note: "skipped — this origin has no .md siblings (seen earlier)" });
    } else {
        try {
            const r = await rawGet(sibling, credentials, undefined, judge);
            const hit = isMarkdownResponse(r.res.ok, ctOf(r), r.text);
            record({ strategy: "sibling", url: sibling, status: r.res.status, contentType: ctOf(r), bytes: r.text.length, ms: r.ms,
                     outcome: hit ? "hit" : "not-markdown" });
            if (hit) {
                record({ strategy: "convert", url: "", outcome: "skipped", note: "not used" });
                return done(r, sibling, "sibling");
            }
            if (origin) noSiblingOrigins.add(origin);   // don't pay this request again for this origin
        } catch (e) {
            record({ strategy: "sibling", url: sibling, outcome: "error", note: (e as Error)?.message || String(e) });
        }
    }

    // ---- rung 4: our own conversion (done page-side, which has a DOM) ----
    // The rung's note stays short; RESOLVED_LABEL is what says whose Markdown this is, so saying it twice in
    // one tree just makes the row wrap.
    record({ strategy: "convert", url: landed, outcome: "hit", note: "nav/header/footer/aside stripped" });
    firstResult.negotiation = { wanted: format, attempts, resolvedBy: "convert" };
    return firstResult;
}

const RENDER_LOAD_TIMEOUT_MS = 15_000;   // max wait for the background tab to reach "complete" before snapshotting anyway
const RENDER_QUIET_MS = 700;             // the DOM must be UNCHANGED this long to count as "settled" (network-idle proxy)
const RENDER_SETTLE_MAX_MS = 7_000;      // …but never wait longer than this for quiet (a page that never stops mutating)
const RENDER_POLL_MS = 250;              // how often to re-measure the DOM while waiting for quiet
/** Poll the rendered page until its DOM stops growing (a network-idle proxy: deferred fetches / lazy widgets
 *  land, THEN the size holds), bounded by `RENDER_SETTLE_MAX_MS`. First scrolls to the bottom to trip
 *  viewport-lazy loads (IntersectionObserver `<include-fragment loading="lazy">` etc.), then back to the top so
 *  the snapshot reads naturally. Best-effort; a broken poll just ends the wait. Beats a fixed delay for a slow
 *  SPA (waits as long as it needs) AND a fast page (stops early once quiet). */
async function settleRender(tabId: number): Promise<void> {
    const measure = async (): Promise<number> => {
        try { const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: () => document.body?.innerHTML.length || 0 }); return (r?.result as number) || 0; }
        catch { return -1; }   // page gone / not scriptable → signal "stop"
    };
    // Scroll pass — trip anything that lazy-loads on entering the viewport, then return to the top.
    try { await chrome.scripting.executeScript({ target: { tabId }, func: () => { try { window.scrollTo(0, document.body?.scrollHeight || 0); } catch { /* ignore */ } } }); } catch { /* ignore */ }
    const start = Date.now();
    let last = -1, quietSince = 0;
    while (Date.now() - start < RENDER_SETTLE_MAX_MS) {
        await new Promise((r) => setTimeout(r, RENDER_POLL_MS));
        const len = await measure();
        if (len < 0) break;                                   // page unscriptable → snapshot whatever's there
        if (len === last) { if (!quietSince) quietSince = Date.now(); if (Date.now() - quietSince >= RENDER_QUIET_MS) break; }
        else { last = len; quietSince = 0; }
    }
    try { await chrome.scripting.executeScript({ target: { tabId }, func: () => { try { window.scrollTo(0, 0); } catch { /* ignore */ } } }); } catch { /* ignore */ }
}
/** Make a backgrounded/minimized render tab BELIEVE it's foregrounded, via CDP — so focus/visibility-gated
 *  deferred loads (a background tab reports `document.hidden`, `hasFocus()===false`, and throttles timers;
 *  GitHub's release widgets and many SPAs skip work then) still fire, WITHOUT stealing the user's real focus.
 *  Gated on the `cdp` setting + the debugger permission; best-effort (any failure leaves the render as-is).
 *  Returns whether the debugger was attached, so the caller detaches it. */
async function emulateForeground(tabId: number): Promise<boolean> {
    const at = await ensureDebuggerAttached(tabId);
    if (!("ok" in at)) return false;
    try {
        await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true });   // hasFocus()=true, focus events fire
        try { await chrome.debugger.sendCommand({ tabId }, "Page.setWebLifecycleState", { state: "active" }); } catch { /* not on every build */ }   // visibilityState=visible, not throttled
    } catch { /* best-effort */ }
    return true;
}
/** Resolve when tab `tabId` finishes loading (status "complete"), or after `timeoutMs` — whichever first, so a
 *  page that never fully settles still gets snapshotted. Best-effort; never rejects. */
function waitForTabComplete(tabId: number, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
        let done = false;
        const finish = (): void => { if (done) return; done = true; try { chrome.tabs.onUpdated.removeListener(onUpd); } catch { /* ignore */ } clearTimeout(timer); resolve(); };
        const onUpd = (id: number, info: { status?: string }): void => { if (id === tabId && info.status === "complete") finish(); };
        chrome.tabs.onUpdated.addListener(onUpd);
        const timer = setTimeout(finish, timeoutMs);
        chrome.tabs.get(tabId).then((t) => { if (t.status === "complete") finish(); }).catch(() => finish());
    });
}
/** Runs IN the rendered page (serialized by executeScript — MUST be self-contained, no outer refs). Strips the
 *  junk overlays a live SPA renders — cookie/consent banners, ad interstitials, newsletter/paywall modals —
 *  BEFORE snapshotting, so the returned DOM (→ Markdown) is the real content, not the popup slop. Conservative:
 *  only removes fixed/sticky/absolute-positioned nodes that either match a cookie/ad keyword or are a
 *  high-z-index viewport-covering backdrop, and NEVER a node that holds the bulk of the page's text (so it
 *  can't nuke a full-screen app shell). Best-effort; a failure just leaves the DOM untouched. */
function renderSnapshot(): { html: string; href: string } {
    try {
        // STRONG cues → remove on sight; WEAK cues (broader, more false-positive-prone) → only when the node is
        // small (a banner/modal, not a content region). Matched against id/class/aria/data of positioned nodes.
        const STRONG = /cookie|consent|gdpr|ccpa|onetrust|cookiebot|truste|didomi|usercentric|paywall|newsletter|subscribe|interstitial|advert|sponsor|\bad[-_]/i;
        const WEAK = /modal|popup|pop-up|overlay|backdrop|banner|lightbox|dialog|notice|gate|promo/i;
        const vw = window.innerWidth || 1024, vh = window.innerHeight || 768, area = vw * vh || 1;
        const bodyLen = ((document.body && document.body.textContent) || "").trim().length || 1;
        const kill: Element[] = [];
        const all = document.body ? document.body.getElementsByTagName("*") : ([] as unknown as HTMLCollectionOf<Element>);
        for (const el of Array.from(all)) {
            let cs: CSSStyleDeclaration;
            try { cs = getComputedStyle(el); } catch { continue; }
            const pos = cs.position;
            if (pos !== "fixed" && pos !== "sticky" && pos !== "absolute") continue;
            if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
            const cnRaw = (el as HTMLElement).className;
            const cn = typeof cnRaw === "string" ? cnRaw : ((cnRaw as unknown as { baseVal?: string })?.baseVal || "");
            const tag = `${el.id} ${cn} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("data-testid") || ""}`.toLowerCase();
            const txtLen = (el.textContent || "").trim().length;
            if (txtLen > bodyLen * 0.6) continue;   // this node IS most of the page → it's content, never an overlay
            const r = el.getBoundingClientRect();
            const covers = r.width * r.height > area * 0.5;
            const z = parseInt(cs.zIndex) || 0;
            const strong = STRONG.test(tag);
            const weakSmall = WEAK.test(tag) && txtLen < 1500;
            const backdrop = pos === "fixed" && covers && z >= 100 && txtLen < 2000;
            if (strong || weakSmall || backdrop) kill.push(el);
        }
        for (const el of kill) { try { el.remove(); } catch { /* already gone */ } }
        // Overlays often lock body scroll — irrelevant to the text grab, but tidy up so nothing looks frozen.
        try { document.documentElement.style.overflow = ""; if (document.body) document.body.style.overflow = ""; } catch { /* ignore */ }
    } catch { /* leave the DOM as-is on any failure */ }
    // Prune NON-VISIBLE elements so the markdown reflects what the page actually SHOWS. Rendered runs in a live
    // tab WITH LAYOUT, so `checkVisibility()` is real here (a raw fetch has no layout). This kills the hidden
    // fallback slots frameworks SSR but never reveal — e.g. GitHub's `<div data-show-on-forbidden-error hidden>`
    // "Uh oh!"/"Sorry, something went wrong" blocks that otherwise pollute the output. Off-screen / below-the-fold
    // content STAYS (checkVisibility is about display/visibility/hidden/content-visibility, not viewport position),
    // so a scrolled-past widget isn't lost. Top-down: a hidden node is removed WITHOUT descending (its subtree is
    // hidden too), which also bounds the cost. Best-effort per node.
    try {
        const isVisible = (el: Element): boolean => {
            try {
                const cv = (el as unknown as { checkVisibility?: (o?: unknown) => boolean }).checkVisibility;
                if (typeof cv === "function") return cv.call(el, { contentVisibilityAuto: true, visibilityProperty: true });
            } catch { /* fall through to the manual check */ }
            try {
                if ((el as HTMLElement).hidden) return false;
                const cs = getComputedStyle(el);
                return cs.display !== "none" && cs.visibility !== "hidden";
            } catch { return true; }   // can't tell → keep it
        };
        const prune = (root: Element): void => {
            for (const el of Array.from(root.children)) {
                if (!isVisible(el)) { try { el.remove(); } catch { /* gone */ } continue; }
                prune(el);
            }
        };
        if (document.body) prune(document.body);
    } catch { /* leave the DOM as-is on any failure */ }
    return { html: (document.documentElement && document.documentElement.outerHTML) || "", href: location.href };
}
/** True iff the extension is allowed to run in Incognito (the user's "Allow in Incognito" toggle). Off by
 *  default — an uncredentialed rendered fetch needs it, so we check and give an actionable error when it's off. */
function isIncognitoAllowed(): Promise<boolean> {
    return new Promise((res) => { try { chrome.extension.isAllowedIncognitoAccess((a) => res(!!a)); } catch { res(false); } });
}
/** RENDERED fetch: open the URL in a background tab/window so the page's JavaScript runs (client-rendered / SPA
 *  content a raw GET can't see), let it settle, snapshot the LIVE DOM (overlays stripped — see renderSnapshot),
 *  then ALWAYS close it. Two modes, chosen upstream by whether the caller asked for the user's session:
 *   · incognito=TRUE  → an INCOGNITO window: NO session (fresh, cookie-less). Less risky (no reused auth) → the
 *                       gate is the rememberable uncredentialed consent. Needs "Allow in Incognito".
 *   · incognito=FALSE → a normal background tab: carries the user's session (cookies). Credentialed-weight
 *                       (one-time grant, always-prompt). The snapshot HTML flows through the same
 *                       classify + HTML→Markdown path as a raw fetch either way. */
export async function fetchRenderedContent(url: string, incognito: boolean, cdp: boolean, judge?: HopJudge): Promise<FetchResult> {
    if (incognito && !(await isIncognitoAllowed())) {
        throw new Error(`A private (no-session) rendered fetch needs the extension allowed in Incognito, which is off. Retry with credentials:true to render in the user's own session instead (it asks them once). If they would rather keep it private, tell them how to allow it: ${incognitoEnableSteps(undefined, chrome.runtime.id)}`);
    }
    // With a judge, the tab is held to the judged set from its first request: the rule goes in before the tab exists.
    const pending = judge ? await prepareRenderGuard(url) : undefined;
    let guard: RenderGuard | undefined;
    let tabId: number | undefined;
    let windowId: number | undefined;   // set on the incognito path — we remove the whole (minimized) window
    let emulated = false;               // did we attach the debugger for focus/visibility emulation?
    if (incognito) {
        let win: chrome.windows.Window | undefined;
        try { win = await chrome.windows.create({ url, incognito: true, focused: false, state: "minimized" }); }
        catch (e) { await pending?.dispose(); throw new Error(`Couldn't open a private window to render "${url}" (${(e as Error)?.message || e}). Incognito may be disabled by policy.`); }
        windowId = win?.id;
        tabId = win?.tabs?.[0]?.id;
    } else {
        let tab: chrome.tabs.Tab;
        try { tab = await chrome.tabs.create({ url, active: false }); }
        catch (e) { await pending?.dispose(); throw new Error(`Couldn't open a background tab to render "${url}" (${(e as Error)?.message || e}).`); }
        tabId = tab.id;
    }
    if (tabId == null) { await pending?.dispose(); throw new Error(`Couldn't open a ${incognito ? "private " : ""}tab to render "${url}".`); }
    try {
        // A tab the extension opened to read a page: nothing in it starts an agent (SITE_ACCESS_SLICE3.md, Q17). Inside the
        // try, so a throw here still closes the tab and releases the guard's lock.
        noteAgentTab(tabId, "");
        guard = await pending?.bind(tabId);
        // Before the deferred/lazy widgets fire, make the (backgrounded/minimized) tab believe it's foregrounded
        // so focus/visibility-gated loads run — only when the user enabled CDP (it attaches the debugger).
        if (cdp) { try { emulated = await emulateForeground(tabId); } catch { /* best-effort */ } }
        for (let hops = 0; ; hops++) {
            await waitForTabComplete(tabId, RENDER_LOAD_TIMEOUT_MS);
            await settleRender(tabId);   // scroll pass + wait for the DOM to go quiet (network-idle proxy)
            const hit = guard?.blocked();
            if (!hit) break;
            // A navigation the rule stopped, its request never sent: judged like a fetch's hop. A followed one widens the
            // rule and loads the URL again from the start, so every hop before it runs as a person's browser would.
            if (!judge!(hit)) throw new RedirectRefused(hit);
            if (hops >= MAX_HOPS) throw new Error("too many redirects");
            await guard!.widen(hit.to);
            guard!.clear();
            await chrome.tabs.update(tabId, { url });
        }
        let injected: chrome.scripting.InjectionResult[] | undefined;
        try {
            injected = await chrome.scripting.executeScript({ target: { tabId }, func: renderSnapshot });
        } catch (e) {
            throw new Error(`Rendered fetch couldn't read "${url}" (${(e as Error)?.message || e}). The extension may lack access to this site (grant "On all sites" in site access), or the page blocked extension scripting.`);
        }
        const r = injected?.[0]?.result as { html?: string; href?: string } | undefined;
        let text = r?.html || "";
        const finalUrl = r?.href || url;
        const truncated = text.length > FETCH_URL_MAX;
        if (truncated) text = text.slice(0, FETCH_URL_MAX);
        const { type, language, byHeader, byContent, byExtension } = classifyContent("text/html", text, finalUrl);
        return {
            url: finalUrl, status: 200, ok: true, type, language,
            typeByHeader: byHeader, typeByContent: byContent, typeByExtension: byExtension,
            contentType: "text/html", text,
            truncated: truncated || undefined, redirected: (finalUrl !== url) || undefined, rendered: true,
        };
    } finally {
        if (emulated && tabId != null) releaseDebugger(tabId);   // detach the render-tab debugger before we close it
        await (guard ?? pending)?.dispose();
        if (windowId != null) { try { await chrome.windows.remove(windowId); } catch { /* already closed */ } }
        else if (tabId != null) { try { await chrome.tabs.remove(tabId); } catch { /* already closed */ } }
    }
}

/** The hops a sheet's export may take: within `docs.google.com`, and from it to `*.googleusercontent.com`, where a large
 *  export is served. Named by host, not by site: `accounts.google.com` shares the site, and following the sign-in hop
 *  with cookies fetches a login page, never the sheet. */
export const sheetHop: HopJudge = ({ to }) => {
    try {
        const u = new URL(to);
        return u.protocol === "https:" && (u.hostname === "docs.google.com" || u.hostname.endsWith(".googleusercontent.com"));
    } catch { return false; }
};

export async function fetchSheetCsv(url: string): Promise<{ csv: string; name: string | null }> {
    if (!url) throw new Error("No sheet URL.");
    if (!SHEET_URL_OK.test(url)) throw new Error("Refused: only Google Sheets CSV-export URLs can be fetched here.");
    // Privacy mode, "all tabs" (gate 8): a Sheets read goes with the person's cookies.
    if (await sessionCovered()) { privacyRefusal("session-fetch"); throw new PrivacyRefused("session-fetch"); }
    let res: Response;
    try { res = await judgedFetch(url, { credentials: "include" }, sheetHop); }
    catch (e: any) {
        if (e instanceof RedirectRefused) {
            if (e.hop.to && new URL(e.hop.to).hostname === "accounts.google.com") throw new Error(
                "Not signed in to Google in this browser. Tell the USER to open the sheet's link in this browser and " +
                "sign in, then ask you to try again.");
            throw new Error(`Refused: the sheet's export redirected to ${e.hop.to ?? "a target the extension could not read"}, which is not a Google Sheets host, so it was not followed.`);
        }
        // A network throw here is usually the extension's SERVICE-WORKER host access being WITHHELD:
        // "On click" grants activeTab (content scripts on the tab) but NOT the background fetch's
        // host permission, so the CSV fetch is unauthorized even while you're ON the sheet. And the
        // export can REDIRECT (login → accounts.google.com; big files → *.googleusercontent.com), so
        // whitelisting only docs.google.com can still fail on the hop → recommend "On all sites".
        // The popup's "Enable Google Sheets access" button requests these persistently in one click.
        let granted = true;
        try { granted = await chrome.permissions.contains({ origins: ["https://docs.google.com/*"] }); } catch { /* older Chrome → assume granted, fall through to the generic error */ }
        if (!granted) {
            // Nudge the user straight to the one-click grant: pop the toolbar popup, where the
            // "Permissions → Enable" button lives. Best-effort — openPopup needs a focused window
            // and is Chrome 127+, so tolerate a throw; the message below still guides them.
            try { await (chrome.action as any).openPopup?.(); } catch { /* no gesture / unsupported → rely on the message */ }
            throw new Error(
                "Can't fetch this Google Sheet — the extension has no host access to docs.google.com (\"On click\" " +
                "site access lets it run on the page but NOT make the background request that pulls the CSV). " +
                "Tell the USER: I've opened this extension's toolbar popup — under \"Permissions\", click \"Enable " +
                "Google Sheets access\" (one click). If it didn't open, click the extension's icon in the browser " +
                "toolbar and do the same. (Or: the browser's Extensions manager → this extension → \"Site access\" " +
                "→ \"On all sites\", recommended since the export can redirect across Google domains.) Then have them " +
                "ask me to try again. It's a browser permission, not a Google login."
            );
        }
        throw new Error(`Couldn't reach the sheet (${e?.message || e}).`);
    }
    const body = await res.text();
    const ct = res.headers.get("content-type") || "";
    if (!res.ok || /text\/html/i.test(ct) || /^﻿?\s*<(!doctype|html)\b/i.test(body)) {
        throw new Error(
            "Not signed in to Google, or no access to this sheet. Tell the USER to open the " +
            "sheet's link in this browser, sign in (or request access), then ask you to try again."
        );
    }
    return { csv: body, name: sheetNameFromDisposition(res.headers.get("content-disposition")) };
}
