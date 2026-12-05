// local-address.test.mjs — which URLs name this machine or a local network (src/local-address.ts): the image read's
// refusal and the approval card's line for a fetch of such a URL read the same classifier, and the self-approval
// grant's words name what such a site can reach.
import { test } from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";

const { isBlockedFetchTarget, localHostOf } = await import("../src/local-address.ts");

// --- the classifier, over every address class ---

/** Each URL, the host the card names (null: public, no line). Enumerated by class, each class at its edges. */
const TABLE = [
    // loopback
    ["http://127.0.0.1/", "127.0.0.1"],
    ["http://127.255.255.254:8080/x", "127.255.255.254:8080"],
    ["http://[::1]/", "[::1]"],
    ["http://localhost/", "localhost"],
    ["http://localhost:3000/api", "localhost:3000"],
    ["http://localhost./", "localhost."],
    ["http://app.localhost/", "app.localhost"],
    // 10/8
    ["http://10.0.0.1/", "10.0.0.1"],
    ["http://10.255.255.255/", "10.255.255.255"],
    // 172.16/12 at both ends, and the public addresses just outside it
    ["http://172.16.0.1/", "172.16.0.1"],
    ["http://172.31.255.255/", "172.31.255.255"],
    ["http://172.15.255.255/", null],
    ["http://172.32.0.1/", null],
    // 192.168/16
    ["http://192.168.1.1/", "192.168.1.1"],
    // link-local, the cloud metadata address
    ["http://169.254.169.254/latest/meta-data/", "169.254.169.254"],
    // CGNAT, a tailnet
    ["http://100.64.0.1/", "100.64.0.1"],
    ["http://100.127.255.255/", "100.127.255.255"],
    ["http://100.63.255.255/", null],
    // IPv6 unique-local and link-local
    ["http://[fc00::1]/", "[fc00::1]"],
    ["http://[fd12:3456::1]/", "[fd12:3456::1]"],
    ["http://[fe80::1]/", "[fe80::1]"],
    // the unspecified address
    ["http://0.0.0.0/", "0.0.0.0"],
    ["http://[::]/", "[::]"],
    // loopback spelled as a number, as the URL parser reads it
    ["http://2130706433/", "127.0.0.1"],
    ["http://0x7f000001/", "127.0.0.1"],
    ["http://0177.0.0.1/", "127.0.0.1"],
    // IPv4-mapped IPv6
    ["http://[::ffff:127.0.0.1]/", "[::ffff:7f00:1]"],
    ["http://[::ffff:192.168.0.1]/", "[::ffff:c0a8:1]"],
    // names that resolve only locally
    ["http://printer/", "printer"],
    ["http://nas.local/", "nas.local"],
    ["http://db.internal/", "db.internal"],
    ["http://router.lan/", "router.lan"],
    ["http://hub.home.arpa/", "hub.home.arpa"],
    // userinfo: the host is what follows the @, and the mirror is public
    ["http://example.com@127.0.0.1/", "127.0.0.1"],
    ["http://127.0.0.1@example.com/", null],
    // https takes the same rule
    ["https://192.168.0.10:8443/", "192.168.0.10:8443"],
    // public
    ["https://example.com/", null],
    ["http://8.8.8.8/", null],
    ["http://[2606:4700::1111]/", null],
    ["https://localhost.example.com/", null],
];

test("localHostOf names the host of every non-public address class, and nothing for a public one", () => {
    for (const [url, host] of TABLE) assert.equal(localHostOf(url), host, url);
});

test("isBlockedFetchTarget agrees with localHostOf on every http(s) URL in the table", () => {
    for (const [url, host] of TABLE) assert.equal(isBlockedFetchTarget(url), host !== null, url);
});

test("a URL that is not http(s), or does not parse, gets no line, and the image read still refuses it", () => {
    for (const url of ["file:///etc/passwd", "ftp://127.0.0.1/", "not a url", ""]) {
        assert.equal(localHostOf(url), null, url);
        assert.equal(isBlockedFetchTarget(url), true, url);
    }
});

// --- the self-approval grant's words ---

test("every copy of the self-approval words names the person's machine and local network", () => {
    const copies = [
        ["src/sidebar/settings/requests-section.tsx", "fetch pages using your logins, and reach addresses on your machine and local network, without asking you each time"],
        ["src/popup.html", "fetch pages using your logins, and reach addresses on your machine and local network, without asking you each time"],
        ["src/sidebar/settings/settings.tsx", "fetch pages with your logins, and reach addresses on your machine and local network, without asking you each time"],
    ];
    for (const [file, words] of copies) {
        const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
        assert.ok(text.includes(words), `${file} carries the words`);
        assert.ok(!/and fetch pages (using|with) your logins, without/.test(text), `${file} has no copy of the old words`);
    }
});
