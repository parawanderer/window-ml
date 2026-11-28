// table-file-names.test.mjs — an `ml.table` read of a file never prints the file's STORED name: every error names the
// source as the caller wrote it, `@file:<id>` or the /files path (docs/spec/FILE_ATTACHMENTS.md, "Names under
// `/files`", rule 5). The stored name is what a listing masks; a cell that is handed it can open the file by it.
// e3's tests/redteam-table-name-leak.test.mjs holds the two leaks found; these rows hold every code, with a stored name
// that holds a registered value AND a plain one, so a sentence that leaves the name out only by luck does not pass.
import { test } from "node:test";
import assert from "node:assert/strict";

const SECRET = "sekret-two";
globalThis.chrome = {
    runtime: { id: "ext-id", lastError: undefined, onMessage: { addListener() {} }, getURL: (p) => p },
    storage: {
        local: { get: async (d) => ({ ...(d ?? {}) }), set: async () => {}, remove: async () => {} },
        sync: { get: async (d) => ({ ...(d ?? {}), chatUrl: "http://host/api/chat/completions", apiKey: "sk-test-config-key", model: "m" }), set: async () => {}, remove: async () => {} },
        session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        onChanged: { listeners: [], addListener(f) { this.listeners.push(f); } },
    },
};

const { tableAnswerBytes, fileReadSaid } = await import("../src/python/table-answer.ts");
const { workerTableRead } = await import("../src/sw/worker-tools.ts");
const { FileShelf, fileId } = await import("../src/pointers/file-pointer.ts");
const { _setRegistryForTest } = await import("../src/sw/sw-secret-registry.ts");
const { forPage } = await import("../src/sw/sw-scrub.ts");
const { maskName } = await import("../src/secret-mask.ts");

_setRegistryForTest([{ name: "K_TWO", value: SECRET }]);

/** The two stored names every row runs against: one holding a registered value, one plain. */
const NAMES = [`${SECRET}.csv`, "quarterly-plain.csv"];
/** A name as a listing shows it: the registered value replaced by its marker. */
const shown = (name) => maskName(name, [{ find: SECRET, put: "[REDACTED:K_TWO]" }]);
/** The property: an error for an `@file:` source holds no file name at all, neither the stored one nor the shown one. */
const noName = (message, name) => {
    assert.ok(!message.includes(name), `the stored name is in: ${message}`);
    assert.ok(!message.includes(shown(name)), `the shown name is in: ${message}`);
    assert.ok(!message.includes(SECRET), message);
};
const id = fileId("table-file-names", 1);
const REF = `@file:${id}`;
/** An `@file:` answer as workerTableRead builds it: the label is the reference, the path holds the stored name. */
const fileAnswer = (name) => ({ seq: 3, value: { source: { kind: "file", label: REF }, data: { kind: "file", path: `/files/attached/${id}/${name}` } } });
const noStored = async () => { throw new Error("a file answer never asks the value store"); };

/** Each reader error as the real reader writes it: its message names the session-relative path it was handed. */
const READER_ERRORS = {
    ENOENT: (p) => ({ code: "ENOENT", syscall: "open", path: p, message: `ENOENT: open '${p}'` }),
    EISDIR: (p) => ({ code: "EISDIR", syscall: "open", path: p, message: `EISDIR: open '${p}'` }),
    ENOTDIR: (p) => ({ code: "ENOTDIR", syscall: "open", path: p, message: `ENOTDIR: open '${p}'` }),
    hidden: (p) => ({ code: "EACCES", syscall: "open", path: p, message: `EACCES: '${p}' is hidden` }),
    ambiguous: (p) => ({ code: "EACCES", syscall: "open", path: p, message: `EACCES: '${p}' is ambiguous, 2 files` }),
    EFBIG: (p) => ({ code: "EFBIG", syscall: "read", path: p, size: 70000000, max: 67108864, message: `'${p}' is 70000000 bytes, past the 67108864 a table read takes` }),
    ENOFILES: (p) => ({ code: "ENOFILES", syscall: "open", path: p, message: "this sandbox has no /files" }),
    EBADF: (p) => ({ code: "EBADF", syscall: "read", path: p, message: `EBADF: read '${p}'` }),
    // A code no sentence names: it must take the default sentence, never fall through to the reader's message.
    unknown: (p) => ({ code: "EWHATNOW", syscall: "open", path: p, message: `EWHATNOW: open '${p}'` }),
};
/** The sentence each must end with, after `ml.table("<ref>"): `. */
const SAID = {
    ENOENT: "no such file.", EISDIR: "that is a folder, not a file.", ENOTDIR: "a folder on that path is a file.",
    hidden: "that file is hidden.", ambiguous: "that name is shared by 2 files.",
    EFBIG: "the file is 70000000 bytes, past the 67108864 a table read takes.", ENOFILES: "this sandbox has no /files.",
    EBADF: "the file could not be read (EBADF).", unknown: "the file could not be read (EWHATNOW).",
};

// --- a failed read names the source as written, by code ---

for (const [kind, make] of Object.entries(READER_ERRORS)) {
    for (const name of NAMES) {
        test(`an @file: read failing ${kind} names the reference, and not the stored name ${JSON.stringify(name)}`, async () => {
            const { answer } = await tableAnswerBytes(fileAnswer(name), { stored: noStored, file: async (p) => { throw make(p); } });
            assert.equal(answer.error.code, make("x").code, "the reader's code passes through, so a cell can branch on it");
            assert.equal(answer.error.message, `ml.table(${JSON.stringify(REF)}): ${SAID[kind]}`);
            noName(answer.error.message, name);
        });
    }
}

test("a read that throws a plain Error is Failed, and its message is not passed on", async () => {
    for (const name of NAMES) {
        const { answer } = await tableAnswerBytes(fileAnswer(name), { stored: noStored, file: async (p) => { throw new Error(`could not open ${p}`); } });
        assert.equal(answer.error.code, "Failed");
        assert.equal(answer.error.message, `ml.table(${JSON.stringify(REF)}): the file could not be read (Failed).`);
        noName(answer.error.message, name);
    }
});

test("EFBIG without its numbers still names no path", () => {
    assert.equal(fileReadSaid("EFBIG", { message: "'attached/x/sekret' is big" }), "the file is past the size a table read takes.");
    assert.equal(fileReadSaid("EACCES", { message: "EACCES: 'attached/x/sekret' is something else" }), "the file could not be read (EACCES).");
});

// --- a file that is not a table ---

test("an @file: read of a file that is not a table names the reference, never the stored name", async () => {
    for (const name of NAMES) {
        const { answer } = await tableAnswerBytes(fileAnswer(name), { stored: noStored, file: async () => new Uint8Array([0, 0, 0, 0]).buffer });
        assert.equal(answer.error.code, "NotATable");
        assert.ok(answer.error.message.startsWith(`ml.table(${JSON.stringify(REF)}): this file is not delimited text`), answer.error.message);
        noName(answer.error.message, name);
    }
});

test("control: a /files path as written is the source its errors name", async () => {
    const written = "/files/attached/h1/[REDACTED:K_TWO].csv";
    const a = { seq: 5, value: { source: { kind: "file", label: written }, data: { kind: "file", path: written } } };
    const { answer } = await tableAnswerBytes(a, { stored: noStored, file: async (p) => { throw READER_ERRORS.ENOENT(p); } });
    assert.equal(answer.error.message, `ml.table(${JSON.stringify(written)}): no such file.`);
});

// --- a stored name the path cannot be built from ---

/** A shelf holding one file under `name`, and the deps workerTableRead reads it through. */
function shelfWith(name) {
    const shelf = new FileShelf();
    shelf.note({ id, name, type: "text/csv", bytes: 4, pages: 0, read: 0, turn: 1, doc: "d", data: "b", sha256: "sha-1", chars: 0, figures: [], scans: [] });
    return { file: (ref) => shelf.resolve(ref), holds: async () => false };
}
const ctx = () => ({ tabId: 1, tabUrl: () => "http://site.test/p", cache: new Map() });

for (const name of [`../../${SECRET}`, `../../../${SECRET}.csv`, "../../plain", "../../../plain.csv"]) {
    test(`a stored name that climbs (${JSON.stringify(name)}) is refused naming the reference, not the built path`, async () => {
        await assert.rejects(workerTableRead(ctx(), REF, {}, shelfWith(name)), (e) => {
            assert.equal(e.message, `ml.table(${JSON.stringify(REF)}): that file's name is not one it can be read under; read it at its /files/ path.`);
            assert.ok(!e.message.includes(name.split("/").pop()), e.message);
            return true;
        });
    });
}

test("control: an @file: id that names no file is refused, and the wire's scrub keeps a registered value out of the list it prints", async () => {
    const deps = shelfWith(`${SECRET}.csv`);
    const err = await workerTableRead(ctx(), "@file:nosuchfile", {}, deps).then(() => null, (e) => e);
    assert.ok(err, "the read is refused");
    // The refusal lists the attached files; it crosses the wire's error scrub (sw-ml-wire.ts `scrub`, forPage).
    const crossed = (await forPage({ error: err.message })).error;
    assert.ok(!crossed.includes(SECRET), crossed);
});
