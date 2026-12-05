// local-address.ts — whether a URL names this machine or a local network rather than a public address: the image
// read's refusal (sw-image-fetch.ts) and the approval card's line for a fetch of such a URL (summaries.tsx).

// Name suffixes that only ever resolve on a local network: mDNS, the reserved home and internal zones, and loopback.
const LOCAL_SUFFIXES = ["localhost", "local", "internal", "lan", "home.arpa"];

/** Is this IPv4 address one a public image is never served from: unspecified, private, loopback, CGNAT (a Tailscale
 *  tailnet is 100.64/10), link-local (the cloud metadata address), benchmarking, multicast or reserved? */
function isPrivateV4([a, b]: number[]): boolean {
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
        || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}

/** The same for IPv6, as the URL parser canonicalises it (lower case, compressed, an embedded IPv4 in hex). */
function isPrivateV6(h: string): boolean {
    if (h === "::" || h === "::1") return true;
    // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d) and NAT64 (64:ff9b::a.b.c.d): judge the IPv4 inside.
    const embedded = h.match(/^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (embedded) {
        const hi = parseInt(embedded[1], 16), lo = parseInt(embedded[2], 16);
        return isPrivateV4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
    }
    const first = parseInt(h.split(":")[0] || "0", 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0 || (first & 0xff00) === 0xff00;
}

/** Does this URL name a host an image read must never contact: a non-http(s) scheme, an unparseable URL, a loopback,
 *  private, link-local, CGNAT or multicast address, or a name that resolves only locally (single-label, `.local`,
 *  `.internal`, `.lan`, `.home.arpa`, `localhost`)? Judged on the NAME: a public name that resolves to a private address
 *  is not caught, since a worker cannot resolve DNS. */
export function isBlockedFetchTarget(rawUrl: string): boolean {
    let u: URL;
    try { u = new URL(rawUrl); } catch { return true; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return true;
    const h = u.hostname.toLowerCase();
    if (h.startsWith("[")) return isPrivateV6(h.slice(1, -1));
    const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (v4) return isPrivateV4(v4.slice(1).map(Number));
    const name = h.replace(/\.$/, "");
    if (!name.includes(".")) return true;   // a single label: a LAN, docker or tailnet (MagicDNS) name
    return LOCAL_SUFFIXES.some((s) => name === s || name.endsWith("." + s));
}

/**
 * The host to name on the approval card when a fetch's URL is an http(s) URL whose host is not a public address
 * ({@link isBlockedFetchTarget}): loopback, private, link-local, CGNAT, multicast or reserved, or a name that resolves
 * only locally. Judged on the URL alone, as the URL parser reads it, so `http://example.com@127.0.0.1/` names
 * `127.0.0.1` and `http://2130706433/` names `127.0.0.1`.
 * @param rawUrl the URL the call fetches
 * @returns the host with its port as the URL parser writes it, or null for a public host or a URL that is not http(s)
 */
export function localHostOf(rawUrl: string): string | null {
    let u: URL;
    try { u = new URL(rawUrl); } catch { return null; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return isBlockedFetchTarget(u.href) ? u.host : null;
}
