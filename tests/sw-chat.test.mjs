// Chats the worker hosts with no page behind them (src/sw-chat.ts): the events one turn emits, what a failed or
// cancelled turn leaves in the history, what survives an eviction through storage, and the memory cap.
import test from "node:test";
import assert from "node:assert/strict";
import {
    backgroundChats, cancelBackgroundChat, configureBackgroundChats, forgetBackgroundChat, isBackgroundChat,
    releaseEvictedChatFiles, sendBackgroundChat, startBackgroundChat, MAX_BG_CHATS, MAX_TURN_IMAGES, READER_PAGE_MAX, CHAT_PAGE_RECOVERY,
    pdfTextBudget, CHARS_PER_TOKEN, PDF_CONTEXT_SHARE, PDF_TEXT_FLOOR,
} from "../src/sw/sw-chat.ts";
import { FilesRefused, FILE_INLINE_MAX } from "../src/attached-files.ts";
import { ImagesRefused } from "../src/image-gate.ts";

// A hung turn would otherwise hang the runner rather than fail the test.
const T = { timeout: 5000 };

/** A worker whose model call, storage and clock are scriptable. `answer` may resolve, reject, or wait. `stream`, when
 *  given, is the worker's streamed call (a turn then takes it instead of `call`), and `clock` the worker's clock. */
function world({ answer, stream, clock, plan, read, pdf, ctx, hold } = {}) {
    const events = [];
    const stored = new Map();
    let pending = null;
    const deps = {
        emit: (e) => events.push(e),
        call: (req, signal) => {
            if (answer) return answer(req, signal);
            return Promise.resolve({ content: `re: ${req.messages.at(-1).content}`, model: "m1" });
        },
        ...(stream ? { stream } : {}),
        load: async (hash) => stored.get(hash) ?? null,
        save: async (hash, session) => { stored.set(hash, session); },
        now: clock ?? (() => 1000),
        // Where images go: to the model unless a test says otherwise; `asked` records each question.
        images: async (model, forced) => { asked.push({ model, forced }); return plan ? plan(model, forced) : { route: "model" }; },
        read: read ?? (async (image, reader) => `${reader} read ${image.length} chars`),
        // What the person sends, as the worker scrubs it: nothing registered here (tests/turn-scrub-paths.test.mjs has the scrub).
        scrub: async () => ({ text: (s) => s, again: (s) => s, prior: (s) => s, deep: (v) => v, note: () => "", sentAsIs: () => [], cutsOf: () => [] }),
        ...(pdf ? { pdf } : {}),
        // The context the model is loaded with: a number, a function of the model, or absent (not known).
        ...(ctx !== undefined ? { contextTokens: async (model) => { ctxAsked.push(model); return typeof ctx === "function" ? ctx(model) : ctx; } } : {}),
        // The value store's held rows: `hold` decides each one (a key, or a throw); every row asked for is in `held`.
        hold: async (blob, format, source, session) => {
            const key = hold ? await hold(blob, format, source, session) : `row-${held.length + 1}`;
            held.push({ key, format, source, session, size: blob.size });
            return { key };
        },
        release: (session) => { released.push(session); },
    };
    const asked = [], ctxAsked = [], held = [], released = [];
    configureBackgroundChats(deps);
    for (const hash of backgroundChats()) forgetBackgroundChat(hash);   // the module's map is worker-wide
    released.length = 0;   // what that cleanup released is the previous test's
    return {
        events, stored, deps, asked, ctxAsked, held, released,
        kinds: () => events.map((e) => e.kind),
        of: (kind) => events.filter((e) => e.kind === kind),
        hold: () => new Promise((resolve) => { pending = resolve; }),
        release: (value) => pending(value),
    };
}

/** Wait until `fn()` is true, so a test never races the turn it started. */
async function until(fn, what) {
    for (let i = 0; i < 200; i++) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 5));
    }
    assert.fail(`timed out waiting for ${what}`);
}

test("a started chat emits its turn, keeps the history and saves it", T, async () => {
    const w = world();
    const hash = await startBackgroundChat({ text: "hello", system: "be terse" });

    assert.match(hash, /^[0-9a-f]{32}$/);
    assert.equal(isBackgroundChat(hash), true);
    await until(() => w.of("chat-result").length === 1, "the turn to finish");

    assert.deepEqual(w.kinds(), ["chat", "chat-result"]);
    const [start, result] = w.events;
    // One id across the start and its result: the index closes the open turn by it.
    assert.equal(start.id, result.id);
    assert.equal(start.id, `${hash}-1`);
    assert.equal(start.session.hash, hash);
    assert.equal(start.session.turn, 1);
    assert.equal(start.streaming, false);
    assert.equal(start.config.system, "be terse");
    // The system prompt leads the request, then the person's message.
    assert.deepEqual(start.request.messages.map((m) => m.role), ["system", "user"]);
    assert.equal(result.content, "re: hello");
    assert.equal(result.model, "m1");

    const saved = w.stored.get(hash);
    assert.equal(saved.save, true);
    assert.deepEqual(saved.messages.map((m) => m.role), ["system", "user", "assistant"]);
});

test("an ephemeral chat is never written to storage", T, async () => {
    const w = world();
    const hash = await startBackgroundChat({ text: "hi", ephemeral: true });
    await until(() => w.of("chat-result").length === 1, "the turn to finish");
    assert.equal(w.stored.size, 0);
    assert.equal(w.events[0].save, false);
});

test("a second message is the next turn, and one mid-turn is busy", T, async () => {
    const w = world({ answer: () => w.hold() });
    const hash = await startBackgroundChat({ text: "one" });
    await until(() => w.of("chat").length === 1, "the first turn to start");

    assert.equal(await sendBackgroundChat(hash, "while it thinks"), "busy");

    w.release({ content: "first answer" });
    await until(() => w.of("chat-result").length === 1, "the first turn to finish");

    assert.equal(await sendBackgroundChat(hash, "two"), "turn");
    await until(() => w.of("chat").length === 2, "the second turn to start");
    const second = w.of("chat")[1];
    assert.equal(second.id, `${hash}-2`);
    assert.equal(second.session.turn, 2);
    // The second turn carries the first turn's answer back to the model.
    assert.deepEqual(second.request.messages.map((m) => m.role), ["user", "assistant", "user"]);
    w.release({ content: "second answer" });
});

test("a failed turn reports the error and does not keep the message it could not answer", T, async () => {
    const w = world({ answer: async () => { throw new Error("the backend is down"); } });
    const hash = await startBackgroundChat({ text: "hello" });
    await until(() => w.of("chat-error").length === 1, "the turn to fail");

    assert.deepEqual(w.kinds(), ["chat", "chat-error"]);
    assert.match(w.of("chat-error")[0].error, /backend is down/);
    assert.equal(w.stored.has(hash), false);

    // The next turn starts from an empty history, not from a question the model never answered.
    assert.equal(await sendBackgroundChat(hash, "again"), "turn");
    await until(() => w.of("chat").length === 2, "the retry to start");
    assert.deepEqual(w.of("chat")[1].request.messages.map((m) => m.content), ["again"]);
});

test("a cancelled turn ends as an error and never reports the answer that arrived late", T, async () => {
    const w = world({ answer: () => w.hold() });
    const hash = await startBackgroundChat({ text: "long one" });
    await until(() => w.of("chat").length === 1, "the turn to start");

    assert.equal(cancelBackgroundChat(hash), true);
    assert.equal(cancelBackgroundChat(hash), false, "nothing is running any more");

    // The model answers anyway, as a fetch that was already in flight does.
    w.release({ content: "too late" });
    await until(() => w.of("chat-error").length === 1, "the cancel to land");
    assert.equal(w.of("chat-result").length, 0);
    assert.equal(w.stored.has(hash), false);
});

test("a saved chat comes back from storage after the worker forgot it", T, async () => {
    const w = world();
    const hash = await startBackgroundChat({ text: "hello" });
    await until(() => w.of("chat-result").length === 1, "the turn to finish");

    forgetBackgroundChat(hash);   // what an eviction leaves behind: storage, and nothing in memory
    assert.equal(isBackgroundChat(hash), false);

    assert.equal(await sendBackgroundChat(hash, "still there?"), "turn");
    await until(() => w.of("chat").length === 2, "the turn after the eviction");
    const revived = w.of("chat")[1];
    // The history is the stored one, and the turn number counts on from the answers in it rather than restarting
    // at 1, which would give two different turns the same id.
    assert.deepEqual(revived.request.messages.map((m) => m.role), ["user", "assistant", "user"]);
    assert.equal(revived.id, `${hash}-2`);
});

test("an ephemeral chat the worker forgot is gone", T, async () => {
    const w = world();
    const hash = await startBackgroundChat({ text: "hi", ephemeral: true });
    await until(() => w.of("chat-result").length === 1, "the turn to finish");
    forgetBackgroundChat(hash);
    assert.equal(await sendBackgroundChat(hash, "hello?"), "not-found");
});

test("the map stays under its cap, dropping the chat idle longest", T, async () => {
    const w = world();
    const first = await startBackgroundChat({ text: "one", ephemeral: true });
    await until(() => w.of("chat-result").length === 1, "the first chat to answer");
    for (let i = 0; i < MAX_BG_CHATS; i++) await startBackgroundChat({ text: `n${i}`, ephemeral: true });
    assert.ok(backgroundChats().length <= MAX_BG_CHATS, `${backgroundChats().length} chats held`);
    assert.equal(isBackgroundChat(first), false, "the oldest idle chat is the one dropped");
});

// --- a streamed turn: live chat-stream previews, superseded by the result ---

test("a streamed turn previews its reply as it is written, throttled, and the result follows", T, async () => {
    let t = 1000;
    const w = world({
        clock: () => t,
        stream: async (_req, onDelta) => {
            onDelta({ reasoning: "hmm " });
            t += 100; onDelta({ content: "Hel" });
            t += 10; onDelta({ content: "lo" });          // inside the window: held, and folded into the next preview
            t += 100; onDelta({ content: " there" });
            return { content: "Hello there", reasoning: "hmm ", model: "m1" };
        },
    });
    const hash = await startBackgroundChat({ text: "hi" });
    await until(() => w.of("chat-result").length === 1, "the turn to finish");

    assert.deepEqual(w.kinds(), ["chat", "chat-stream", "chat-stream", "chat-stream", "chat-result"]);
    const [start] = w.events;
    assert.equal(start.streaming, true, "the turn says it streams");
    const previews = w.of("chat-stream");
    // Every preview is the turn's (one id, so the index can supersede them) and transient.
    for (const p of previews) { assert.equal(p.id, start.id); assert.equal(p.save, false); assert.equal(p.session.hash, hash); }
    // ACCUMULATED, not deltas: each carries everything so far, so a reader that missed one is not behind.
    assert.deepEqual(previews.map((p) => [p.reasoning ?? null, p.content ?? null]), [["hmm ", null], ["hmm ", "Hel"], ["hmm ", "Hello there"]]);
    assert.equal(w.of("chat-result")[0].content, "Hello there");
    assert.deepEqual(w.stored.get(hash).messages.map((m) => m.content), ["hi", "Hello there"]);
});

test("a turn with no streamed call falls back to the one-shot call and says it does not stream", T, async () => {
    const w = world();
    await startBackgroundChat({ text: "hi" });
    await until(() => w.of("chat-result").length === 1, "the turn to finish");
    assert.equal(w.of("chat")[0].streaming, false);
    assert.equal(w.of("chat-stream").length, 0);
});

test("cancelling mid-stream aborts the call, stops the previews and ends the turn as an error", T, async () => {
    let t = 1000, push = null, aborted = null;
    const w = world({
        clock: () => t,
        stream: (_req, onDelta, signal) => {
            push = onDelta; aborted = signal;
            onDelta({ content: "partial" });
            return w.hold();
        },
    });
    const hash = await startBackgroundChat({ text: "long one" });
    await until(() => w.of("chat-stream").length === 1, "the first preview");

    assert.equal(cancelBackgroundChat(hash), true);
    assert.equal(aborted.aborted, true, "the streamed fetch's signal is aborted");
    // Pieces already in flight still arrive; none of them may reach the transcript of a turn the person stopped.
    t += 1000; push({ content: " and more" });
    w.release({ content: "partial and more" });
    await until(() => w.of("chat-error").length === 1, "the cancel to land");
    assert.equal(w.of("chat-stream").length, 1);
    assert.equal(w.of("chat-result").length, 0);
});

// The session hash itself (contract-run.ts). It names a session in the index, keys its stored record, and names it
// in an archive that outlives every index it was ever in — so its width is a property worth pinning, not an
// incidental of how it is generated.
test("a session hash is long enough to stay unique, and short where it is read", async () => {
    const { shortHash, HASH_SHOWN } = await import("../src/contract/contract-run.ts");
    const one = shortHash();
    assert.match(one, /^[0-9a-f]{32}$/, "128 bits of hex");
    // Distinct across a sample that would be a coin flip at the old 32 bits: at 2^32 a collision is about even by
    // ~77k ids, and the archive is a store meant to hold years of them.
    const many = new Set(Array.from({ length: 20000 }, shortHash));
    assert.equal(many.size, 20000, "no collision in a sample the old width would not have survived");
    // Shown short, so it stays a name a person can read out; the whole thing is what resumes it.
    assert.equal(HASH_SHOWN, 8);
    assert.equal(one.slice(0, HASH_SHOWN).length, 8);
});

// --- attached text files (docs/spec/FILE_ATTACHMENTS.md, slice 1) ---

const NOTES = { name: "notes.md", type: "text/markdown", text: "# todo\n- ship\n" };

test("a chat started with files sends the model the typed words and the file's block, and the event keeps the two apart", T, async () => {
    const w = world();
    await startBackgroundChat({ text: "summarise", files: [NOTES] });
    await until(() => w.of("chat-result").length === 1, "the turn to finish");

    const block = '<file name="notes.md" type="text/markdown" bytes="14">\n# todo\n- ship\n</file>';
    const [start] = w.of("chat");
    assert.equal(start.request.messages.at(-1).content, `summarise\n\n${block}`, "what the model got, exactly");
    assert.deepEqual(start.display, { typed: "summarise", context: [{ kind: "file", file: { name: "notes.md", type: "text/markdown", bytes: 14, lines: 2 } }] });
    assert.equal(w.of("chat-result")[0].content, `re: summarise\n\n${block}`, "the fake model echoes what it was sent");
});

test("a later turn sends the files again as part of the history, and a message of only a file is a turn", T, async () => {
    const w = world();
    const hash = await startBackgroundChat({ text: "read this", files: [NOTES] });
    await until(() => w.of("chat-result").length === 1, "turn 1");
    assert.equal(await sendBackgroundChat(hash, "", undefined, [{ name: "b.txt", type: "text/plain", text: "more" }]), "turn");
    await until(() => w.of("chat-result").length === 2, "turn 2");

    const second = w.of("chat")[1];
    assert.equal(second.request.messages[0].content.includes('<file name="notes.md"'), true, "the first turn's file is still in the history the model reads");
    assert.equal(second.request.messages.at(-1).content, '<file name="b.txt" type="text/plain" bytes="4">\nmore\n</file>');
    assert.equal(second.display.typed, "");
    assert.ok(w.stored.get(hash).messages[0].content.includes("<file name=\"notes.md\""), "saved with the files, so a resume has them");
});

test("a turn without files is unchanged: no display on the event, the typed text is the message", T, async () => {
    const w = world();
    await startBackgroundChat({ text: "plain" });
    await until(() => w.of("chat-result").length === 1, "the turn to finish");
    assert.equal("display" in w.of("chat")[0], false);
    assert.equal(w.of("chat")[0].request.messages.at(-1).content, "plain");
});

// --- images: to the model, to a reader, named, or refused before anything is sent (src/image-gate.ts) ---

const PNG = "data:image/png;base64,AAAA";

test("a chat whose images may not be sent is refused before it starts: no chat, no event, no model call", T, async () => {
    let calls = 0;
    const w = world({ plan: () => ({ route: "refused", message: "This model may not see images." }), answer: async () => { calls++; return { content: "x" }; } });
    await assert.rejects(startBackgroundChat({ text: "what is this", images: [PNG], model: "cloud-x" }), { name: "ImagesRefused", message: "This model may not see images." });
    assert.deepEqual(backgroundChats(), []);
    assert.deepEqual(w.events, []);
    assert.equal(calls, 0);
    assert.deepEqual(w.asked, [{ model: "cloud-x", forced: false }]);
});

test("a later message refused for its images leaves the chat idle and its history untouched", T, async () => {
    let refuse = false;
    const w = world({ plan: () => (refuse ? { route: "refused", message: "no" } : { route: "model" }) });
    const hash = await startBackgroundChat({ text: "hi" });
    await until(() => w.of("chat-result").length === 1, "turn 1");
    refuse = true;
    await assert.rejects(sendBackgroundChat(hash, "and this?", [PNG]), { name: "ImagesRefused" });
    assert.equal(w.of("chat").length, 1, "no second turn was started");
    refuse = false;
    assert.equal(await sendBackgroundChat(hash, "plain words"), "turn", "the chat is not left busy");
});

test("past the cap a chat's message is refused, never cut: nine images on start or on send send nothing", T, async () => {
    let calls = 0;
    const w = world({ answer: async () => { calls++; return { content: "x" }; } });
    const nine = Array.from({ length: 9 }, () => PNG);
    await assert.rejects(startBackgroundChat({ text: "look", images: nine }), { name: "ImagesRefused", message: "a message takes up to 8 images; remove 1" });
    assert.deepEqual(backgroundChats(), []);
    const hash = await startBackgroundChat({ text: "hi", images: nine.slice(1) });
    await until(() => w.of("chat-result").length === 1, "turn 1");
    await assert.rejects(sendBackgroundChat(hash, "and these?", nine), { name: "ImagesRefused", message: "a message takes up to 8 images; remove 1" });
    assert.equal(w.of("chat").length, 1, "no second turn was started");
    assert.equal(calls, 1, "eight on start went out; nine on send did not");
    assert.deepEqual(w.asked.length, 1, "the refusal comes before the vision question");
});

test("vision: true is passed to the question as the person's word, on start and on send", T, async () => {
    const w = world();
    const hash = await startBackgroundChat({ text: "look", images: [PNG], vision: true });
    await until(() => w.of("chat-result").length === 1, "turn 1");
    assert.equal(await sendBackgroundChat(hash, "again", [PNG], undefined, true), "turn");
    await until(() => w.of("chat-result").length === 2, "turn 2");
    assert.deepEqual(w.asked.map((a) => a.forced), [true, true]);
});

test("a message without images asks nothing", T, async () => {
    const w = world({ plan: () => ({ route: "refused", message: "no" }) });
    await startBackgroundChat({ text: "words only" });
    await until(() => w.of("chat-result").length === 1, "the turn");
    assert.deepEqual(w.asked, []);
});

test("to the model: the images ride on the message and on the event", T, async () => {
    const w = world();
    await startBackgroundChat({ text: "see", images: [PNG] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    const [start] = w.of("chat");
    assert.deepEqual(start.request.messages.at(-1).images, [PNG]);
    assert.deepEqual(start.request.images, [PNG]);
});

test("to a reader: the model gets each reading, credited to the reader, and no pixels", T, async () => {
    const w = world({ plan: () => ({ route: "reader", reader: "llava" }), read: async (image, reader) => `text of ${image === PNG ? "png" : "?"} by ${reader}` });
    await startBackgroundChat({ text: "what does it say", images: [PNG, PNG] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    const [start] = w.of("chat");
    const msg = start.request.messages.at(-1);
    assert.equal(msg.images, undefined);
    assert.equal(start.request.images, null);
    assert.equal(msg.content, "what does it say\n\n[Pasted image 1: you can't see images, so llava transcribed its text:]\ntext of png by llava\n\n[Pasted image 2: you can't see images, so llava transcribed its text:]\ntext of png by llava");
});

test("to a reader that fails: the note says the image could not be read, and the turn still runs", T, async () => {
    const w = world({ plan: () => ({ route: "reader", reader: "llava" }), read: async () => { throw new Error("down"); } });
    await startBackgroundChat({ text: "", images: [PNG] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    assert.equal(w.of("chat")[0].request.messages.at(-1).content, "[Pasted image: you can't see images, so llava transcribed its text:]\n(could not read the image)");
});

test("named: a model known not to see, with no reader, is told each image was not sent", T, async () => {
    const w = world({ plan: () => ({ route: "named" }) });
    await startBackgroundChat({ text: "here", images: [PNG] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    const msg = w.of("chat")[0].request.messages.at(-1);
    assert.equal(msg.images, undefined);
    assert.equal(msg.content, "here\n\n[Pasted image was not sent: you can't see images, and no reader model is set to read it.]");
});

// --- PDFs: read before the turn, pages drawn in it (docs/spec/FILE_ATTACHMENTS.md, "Wiring a PDF") ---

/** A read document: one page per kind given, page n's text "text of n" (a scan's is empty). */
const docOf = (...kinds) => ({ pageCount: kinds.length, pages: kinds.map((kind, i) => ({ n: i + 1, kind, text: kind === "scanned" || kind === "blank" ? "" : `text of ${i + 1}`, measure: {} })) });
/** The offscreen reader, scripted: `read` answers with `doc` (or a refusal), `render` draws page n as "png-n". */
function reader(doc, { renderFails = [] } = {}) {
    const calls = { read: 0, render: [] };
    return {
        calls,
        read: async () => { calls.read++; return doc.ok === false ? doc : { ok: true, doc }; },
        render: async (_b64, n, scale) => {
            calls.render.push({ n, scale });
            return renderFails.includes(n) ? { ok: false, code: "unreadable", refusal: "This PDF could not be read." } : { ok: true, pngB64: `png-${n}`, width: 1, height: 1, scale };
        },
    };
}
const PDF = { name: "paper.pdf", type: "application/pdf", data: "JVBERi0xLjQK" };   // "%PDF-1.4\n"
const userOf = (w) => w.of("chat")[0].request.messages.at(-1);

test("a text PDF: one <file> block of <page> sections, no vision asked, no page drawn, the chip counts pages", T, async () => {
    const r = reader(docOf("text", "blank", "ocr-scan"));
    const w = world({ pdf: r });
    await startBackgroundChat({ text: "summarise", files: [PDF] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    const u = userOf(w);
    assert.equal(u.content, 'summarise\n\n<file name="paper.pdf" type="application/pdf" bytes="9" pages="3">\n<page n="1">\ntext of 1\n</page>\n<page n="3">\ntext of 3\n</page>\n</file>');
    assert.equal(u.images, undefined);
    assert.deepEqual(w.asked, [], "nothing would send an image, so vision is not asked");
    assert.deepEqual(r.calls.render, []);
    assert.deepEqual(w.of("chat")[0].display.context, [{ kind: "file", file: { name: "paper.pdf", type: "application/pdf", bytes: 9, lines: 0, pages: 3 } }]);
});

test("to the model: a scan is drawn and numbered after the pasted images, and the event carries every image", T, async () => {
    const r = reader(docOf("scanned", "text", "mixed"));
    const w = world({ pdf: r });
    await startBackgroundChat({ text: "", images: ["data:image/png;base64,pasted"], files: [PDF] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    const u = userOf(w);
    assert.match(u.content, /<page n="1" image="2">\n<\/page>/);
    assert.match(u.content, /<page n="3" image="3">\ntext of 3\n<\/page>/);
    assert.deepEqual(u.images, ["data:image/png;base64,pasted", "data:image/png;base64,png-1", "data:image/png;base64,png-3"]);
    assert.deepEqual(w.of("chat")[0].request.images, u.images);
    assert.deepEqual(r.calls.render.map((c) => c.n), [1, 3]);
});

test("past the image cap: the reader reads the scans past it, and with no reader they are named with the recovery", T, async () => {
    const kinds = Array.from({ length: MAX_TURN_IMAGES + 2 }, () => "scanned");
    for (const withReader of [true, false]) {
        const w = world({ pdf: reader(docOf(...kinds)), plan: () => (withReader ? { route: "model", reader: "ocr" } : { route: "model" }) });
        await startBackgroundChat({ text: "", files: [PDF] });
        await until(() => w.of("chat-result").length === 1, "the turn");
        const u = userOf(w);
        assert.equal(u.images.length, MAX_TURN_IMAGES);
        if (withReader) {
            assert.match(u.content, /<page n="9" read-by="ocr">\nocr read \d+ chars\n<\/page>/);
            assert.doesNotMatch(u.content, /not sent/);
        } else {
            assert.ok(u.content.includes(`pages 9-10 are scans not sent as images. ${CHAT_PAGE_RECOVERY}`), u.content);
        }
    }
});

test("to a reader: each scan is read in place of its text, a figure is named, and the reader's pages are capped", T, async () => {
    const kinds = ["mixed", ...Array.from({ length: READER_PAGE_MAX + 1 }, () => "scanned")];
    const w = world({ pdf: reader(docOf(...kinds)), plan: () => ({ route: "reader", reader: "ocr" }) });
    await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    const u = userOf(w);
    assert.equal(u.images, undefined);
    assert.match(u.content, /<page n="1">\ntext of 1\n\(page 1 has a figure you cannot see\)\n<\/page>/);
    assert.equal((u.content.match(/read-by="ocr"/g) ?? []).length, READER_PAGE_MAX);
    assert.ok(u.content.includes(`page ${READER_PAGE_MAX + 2} is a scan not sent as an image. ${CHAT_PAGE_RECOVERY}`), u.content);
});

test("named: a model known not to see gets each scan named with what would read it", T, async () => {
    const w = world({ pdf: reader(docOf("scanned")), plan: () => ({ route: "named" }) });
    await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    assert.match(userOf(w).content, /<page n="1">\n\(page 1 is a scan this model cannot see; set a reader model in Settings to have it read\)\n<\/page>/);
});

test("unknown vision, no reader: a scan refuses the message before it starts; a figure alone does not", T, async () => {
    const refused = () => ({ route: "refused", message: "may not see" });
    const w = world({ pdf: reader(docOf("scanned")), plan: refused });
    await assert.rejects(startBackgroundChat({ text: "", files: [PDF] }), (e) => e instanceof ImagesRefused && e.message === "may not see");
    assert.deepEqual(w.events, []);
    assert.deepEqual(backgroundChats(), []);

    const f = world({ pdf: reader(docOf("mixed")), plan: refused });
    await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => f.of("chat-result").length === 1, "the turn");
    assert.match(userOf(f).content, /\(page 1 has a figure you cannot see\)/);
});

test("a page that will not draw says so in its section and takes no image number", T, async () => {
    const w = world({ pdf: reader(docOf("scanned", "scanned"), { renderFails: [1] }) });
    await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    const u = userOf(w);
    assert.match(u.content, /<page n="1">\n\(page 1 could not be drawn as an image: This PDF could not be read\.\)\n<\/page>/);
    assert.match(u.content, /<page n="2" image="1">/);
    assert.equal(u.images.length, 1);
});

test("refused before the turn: a PDF that will not read, or no reader at all", T, async () => {
    const cases = [
        [reader({ ok: false, code: "encrypted", refusal: "This PDF is password protected, so it cannot be read." }), "paper.pdf: This PDF is password protected, so it cannot be read."],
        [undefined, "paper.pdf is a PDF, which this runtime does not read"],
    ];
    for (const [pdf, why] of cases) {
        const w = world({ pdf });
        await assert.rejects(startBackgroundChat({ text: "", files: [PDF] }), (e) => e instanceof FilesRefused && (typeof why === "string" ? e.message === why : why.test(e.message)));
        assert.deepEqual(w.events, []);
    }
});

test("a later message with a PDF is read before its turn, and a refusal leaves the chat idle", T, async () => {
    const r = reader({ ok: false, code: "damaged", refusal: "This PDF is damaged or incomplete, so it cannot be read." });
    const w = world({ pdf: r });
    const hash = await startBackgroundChat({ text: "hi" });
    await until(() => w.of("chat-result").length === 1, "the first turn");
    await assert.rejects(sendBackgroundChat(hash, "", undefined, [PDF]), FilesRefused);
    assert.equal(w.of("chat").length, 1);
    assert.equal(await sendBackgroundChat(hash, "again"), "turn");
});

// --- PDF pages past the text a message takes: sent in order while they fit, the rest named ---

/** A document of text pages, page n's text `len` characters of its digit. */
const textDoc = (...lens) => ({ pageCount: lens.length, pages: lens.map((len, i) => ({ n: i + 1, kind: "text", text: String(i + 1).repeat(len), measure: {} })) });

test("the budget is half the loaded context at 3.5 characters a token, with a floor, and slice 1's cap when not known", () => {
    assert.equal(pdfTextBudget(null), FILE_INLINE_MAX);
    assert.equal(pdfTextBudget(0), FILE_INLINE_MAX);
    assert.equal(pdfTextBudget(32768), Math.floor(32768 * CHARS_PER_TOKEN * PDF_CONTEXT_SHARE));
    assert.equal(pdfTextBudget(32768), 57344);
    assert.equal(pdfTextBudget(1024), PDF_TEXT_FLOOR);
});

test("context not known: pages go while they fit in slice 1's cap, and the rest are named, not refused", T, async () => {
    const half = FILE_INLINE_MAX / 2;
    const w = world({ pdf: reader(textDoc(half, half, 1, 5)) });
    await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    const u = userOf(w).content;
    assert.match(u, /<page n="2">/);
    assert.doesNotMatch(u, /<page n="3">/);
    assert.match(u, /\npages 3-4 were not sent: past the text a message takes\. This chat cannot show them\.\n<\/file>$/);
    assert.match(u, /pages="4"/, "the file still says how many pages it has");
});

test("context known: the loaded model's context sizes the budget, asked for the chat's model", T, async () => {
    const big = 25_000;   // two of these pass slice 1's cap, and fit half of a 32k context (57,344)
    const w = world({ pdf: reader(textDoc(big, big, 20_000)), ctx: (m) => (m === "big" ? 32768 : null) });
    await startBackgroundChat({ text: "", files: [PDF], model: "big" });
    await until(() => w.of("chat-result").length === 1, "the turn");
    assert.deepEqual(w.ctxAsked, ["big"]);
    const u = userOf(w).content;
    assert.match(u, /<page n="2">/);
    assert.match(u, /\npage 3 was not sent: past the text a message takes\./);

    const d = world({ pdf: reader(textDoc(big, big)), ctx: () => null });
    await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => d.of("chat-result").length === 1, "the default's turn");
    assert.deepEqual(d.ctxAsked, [null], "no model: the default is asked for");
    assert.match(userOf(d).content, /\npage 2 was not sent/, "not loaded: slice 1's cap");
});

test("text files take their share first and are still refused whole past the cap; a PDF fits in what is left", T, async () => {
    const note = { name: "notes.txt", type: "text/plain", text: "n".repeat(FILE_INLINE_MAX - 10) };
    const w = world({ pdf: reader(textDoc(10, 1)) });
    await startBackgroundChat({ text: "", files: [note, PDF] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    const u = userOf(w).content;
    assert.match(u, /<page n="1">/);
    assert.match(u, /\npage 2 was not sent: past the text a message takes\./);

    world({ pdf: reader(textDoc(1)) });
    const huge = { name: "server.log", type: "text/plain", text: "x".repeat(FILE_INLINE_MAX + 1) };
    await assert.rejects(startBackgroundChat({ text: "", files: [huge, PDF] }), (e) => e instanceof FilesRefused && /^server\.log is too large to send whole/.test(e.message));
});

test("a scan past the cut asks no vision, draws nothing and refuses nothing", T, async () => {
    const doc = { pageCount: 2, pages: [{ n: 1, kind: "text", text: "x".repeat(FILE_INLINE_MAX + 1), measure: {} }, { n: 2, kind: "scanned", text: "", measure: {} }] };
    const r = reader(doc);
    const w = world({ pdf: r, plan: () => ({ route: "refused", message: "may not see" }) });
    await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    assert.deepEqual(w.asked, []);
    assert.deepEqual(r.calls.render, []);
    assert.equal(userOf(w).images, undefined);
    assert.match(userOf(w).content, /\npages 1-2 were not sent: past the text a message takes\./);
});

// --- a chat's PDFs held for its session, so read_pages can reach them after the message (FILE_ATTACHMENTS.md) ---

/** The chat's saved record, once its turn is answered and written. */
const recordOf = (w, hash) => w.stored.get(hash);

test("an answered PDF is held for the chat's session as two rows, and its record lists keys and counts, never bytes", T, async () => {
    const half = FILE_INLINE_MAX / 2;
    const w = world({ pdf: reader(textDoc(half, half, 1, 5)) });
    const hash = await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1 && recordOf(w, hash), "the turn and its record");
    assert.deepEqual(w.held.map((h) => [h.format, h.source, h.session]), [["bytes", "paper.pdf", hash], ["paged", "paper.pdf", hash]]);
    assert.equal(w.held[0].size, 9, "the PDF's decoded bytes, not its base64");
    assert.deepEqual(recordOf(w, hash).files, [{ name: "paper.pdf", pages: 4, sent: 2, data: "row-1", doc: "row-2" }]);
    const json = JSON.stringify(recordOf(w, hash).files);
    assert.ok(!json.includes(PDF.data) && !json.includes("text of"), "no bytes and no page text in the record");
});

test("a store that will not keep the PDF never fails the turn: the file is listed with no rows", T, async () => {
    const w = world({ pdf: reader(textDoc(10)), hold: async (_b, format) => { if (format === "paged") throw Object.assign(new Error("does not fit"), { name: "ValueTooLarge" }); return "row-bytes"; } });
    const hash = await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1 && recordOf(w, hash), "the turn and its record");
    assert.equal(w.of("chat-error").length, 0);
    assert.deepEqual(recordOf(w, hash).files, [{ name: "paper.pdf", pages: 1, sent: 1 }]);
});

test("a failed turn holds nothing, and a text file or a chat with no files is never held", T, async () => {
    let w = world({ pdf: reader(textDoc(10)), answer: () => Promise.reject(new Error("model down")) });
    await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-error").length === 1, "the failed turn");
    assert.deepEqual(w.held, []);

    w = world();
    const hash = await startBackgroundChat({ text: "", files: [{ name: "a.txt", type: "text/plain", text: "hi" }] });
    await until(() => recordOf(w, hash), "the record");
    assert.deepEqual(w.held, []);
    assert.equal("files" in recordOf(w, hash), false, "no files key on a chat that holds none");
});

test("a saved chat keeps its held list across an eviction, and a later PDF is added after it", T, async () => {
    const w = world({ pdf: reader(textDoc(10)) });
    const hash = await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => recordOf(w, hash)?.files, "the record");
    for (const h of backgroundChats()) forgetBackgroundChat(h);   // the worker forgot it (and releases are recorded)
    w.released.length = 0;
    w.stored.set(hash, { ...recordOf(w, hash) });   // the forget above stands for an eviction; the record is still on disk
    assert.equal(await sendBackgroundChat(hash, "again", undefined, [{ ...PDF, name: "second.pdf" }]), "turn");
    await until(() => w.of("chat-result").length === 2 && recordOf(w, hash).files.length === 2, "the second turn");
    assert.deepEqual(recordOf(w, hash).files.map((f) => f.name), ["paper.pdf", "second.pdf"]);
});

// The upgrade: a record written before chats held their files has no `files`, and must still resume.
test("a record written before this change rehydrates with an empty held list, and its held-back note is today's", T, async () => {
    const half = FILE_INLINE_MAX / 2;
    const w = world({ pdf: reader(textDoc(half, half, 1)) });
    const old = { hash: "oldchat1", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }], model: null, extend: null, numCtx: null, numGpu: null, think: null, schema: null, toolIds: null, maxTokens: null, save: true };
    w.stored.set("oldchat1", old);
    assert.equal(await sendBackgroundChat("oldchat1", "", undefined, [PDF]), "turn");
    await until(() => w.of("chat-result").length === 1, "the turn");
    assert.match(userOf(w).content, /page 3 was not sent: past the text a message takes\. This chat cannot show them\./);
    assert.deepEqual(recordOf(w, "oldchat1").files.map((f) => f.name), ["paper.pdf"], "only the new message's file");
});

test("a stored list that is not one is cleaned: a nameless entry dropped, counts floored, half a pair of rows dropped", T, async () => {
    const w = world();
    w.stored.set("odd1", { hash: "odd1", messages: [], model: null, extend: null, numCtx: null, numGpu: null, think: null, schema: null, toolIds: null, maxTokens: null, save: true,
        files: [{ pages: 3 }, "x", { name: "a.pdf", pages: 3.7, sent: 9, doc: "d1" }, { name: "b.pdf", pages: -1, sent: 0, doc: "d2", data: "b2" }] });
    assert.equal(await sendBackgroundChat("odd1", "hi"), "turn");
    await until(() => w.of("chat-result").length === 1 && recordOf(w, "odd1").messages.length === 2, "the turn");
    assert.deepEqual(recordOf(w, "odd1").files, [{ name: "a.pdf", pages: 3, sent: 3 }, { name: "b.pdf", pages: 0, sent: 0, doc: "d2", data: "b2" }]);
});

test("deleting a chat releases its session's rows, whether or not the worker still had it in memory", T, async () => {
    const w = world({ pdf: reader(textDoc(10)) });
    const hash = await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => recordOf(w, hash), "the record");
    forgetBackgroundChat(hash);
    forgetBackgroundChat("notinmemory");
    assert.deepEqual(w.released, [hash, "notinmemory"]);
});

test("a session leaving the live store releases a chat's rows only when its record lists files", T, async () => {
    const w = world({ pdf: reader(textDoc(10)) });
    const withFiles = await startBackgroundChat({ text: "", files: [PDF] });
    const without = await startBackgroundChat({ text: "plain" });
    await until(() => recordOf(w, withFiles)?.files && recordOf(w, without), "both records");
    await releaseEvictedChatFiles(withFiles);
    await releaseEvictedChatFiles(without);
    await releaseEvictedChatFiles("nochat");
    assert.deepEqual(w.released, [withFiles]);
    for (const h of backgroundChats()) forgetBackgroundChat(h);
    w.released.length = 0;
    await releaseEvictedChatFiles(withFiles);   // read from its record, the chat not in memory
    assert.deepEqual(w.released, [withFiles]);
});

test("an ephemeral chat pushed out of memory releases its rows, since nothing can read them again", T, async () => {
    let t = 0;
    const w = world({ pdf: reader(textDoc(10)), clock: () => ++t });
    const eph = await startBackgroundChat({ text: "", files: [PDF], ephemeral: true });
    await until(() => w.of("chat-result").length === 1, "the turn");
    for (let i = 0; i < MAX_BG_CHATS; i++) await startBackgroundChat({ text: `c${i}` });
    assert.ok(!isBackgroundChat(eph));
    assert.deepEqual(w.released, [eph]);
});

// The held rows nothing can end: an ephemeral chat's, after a worker eviction took the map that would have released them.
// The value sweep's first pass releases them (`releaseOrphanedHeld`), asking what is live only when it releases.

const { createRequire } = await import("node:module");
const { IDBFactory } = createRequire(import.meta.url)("fake-indexeddb");
const { ValueStore } = await import("../src/pointers/value-store.ts");
globalThis.chrome ??= { storage: { sync: { get: async (d) => d } }, alarms: { create() {}, onAlarm: { addListener() {} } } };
const { firstValuePass, releaseOrphanedHeld } = await import("../src/sw/sw-values.ts");

/** Wait until the async `fn()` is true: `until` reads a promise as true at once. */
async function untilAsync(fn, what) {
    for (let i = 0; i < 200; i++) {
        if (await fn()) return;
        await new Promise((r) => setTimeout(r, 5));
    }
    assert.fail(`timed out waiting for ${what}`);
}

/** A real value store on a fresh in-memory IndexedDB, and a chat world that holds its PDFs in it. */
function heldWorld() {
    const values = new ValueStore({ idb: new IDBFactory(), budgetBytes: () => 1e9 });
    const w = world({ pdf: reader(textDoc(10)), hold: async (blob, format, source, session) => (await values.put(blob, { format, source, session, held: true })).key });
    const heldBy = async (session) => (await values.rows()).filter((r) => r.held && r.sessions.includes(session)).length;
    return { w, values, heldBy };
}

test("an ephemeral chat's rows, left behind by a worker eviction, are released by the sweep's first pass", T, async () => {
    const { w, values, heldBy } = heldWorld();
    const hash = await startBackgroundChat({ text: "", files: [PDF], ephemeral: true });
    await until(() => w.of("chat-result").length === 1, "the turn");
    await untilAsync(async () => (await heldBy(hash)) === 2, "both rows held");
    assert.equal(await heldBy(hash), 2);
    // A worker eviction: the map is gone and nothing released (the world's `release` only records).
    for (const h of backgroundChats()) forgetBackgroundChat(h);
    const released = await releaseOrphanedHeld((s) => isBackgroundChat(s), values);
    assert.deepEqual(released, [hash]);
    assert.equal(await heldBy(hash), 0, "no held row is left for the chat");
});

test("the pass keeps what a saved chat, an open tab and a chat in memory hold", T, async () => {
    const { w, values, heldBy } = heldWorld();
    const saved = await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1 && recordOf(w, saved), "the saved chat's turn");
    await untilAsync(async () => (await heldBy(saved)) === 2, "its rows");
    await values.put(new Blob(["%PDF-1.4\n"]), { format: "bytes", source: "tab.pdf", session: "page:5", held: true });
    for (const h of backgroundChats()) forgetBackgroundChat(h);
    const live = await startBackgroundChat({ text: "", files: [PDF], ephemeral: true });
    await untilAsync(async () => (await heldBy(live)) === 2, "the live chat's rows");
    const savedSessions = new Set([saved]), tabs = new Set(["page:5"]);
    assert.deepEqual(await releaseOrphanedHeld((s) => isBackgroundChat(s) || savedSessions.has(s) || tabs.has(s), values), []);
    assert.equal(await heldBy(saved), 2, "the saved chat's");
    assert.equal(await heldBy("page:5"), 1, "the open tab's");
    assert.equal(await heldBy(live), 2, "the chat in memory's");
});

test("a session that becomes live while the pass reads the rows keeps them: live is asked at each release", T, async () => {
    const values = new ValueStore({ idb: new IDBFactory(), budgetBytes: () => 1e9 });
    await values.put(new Blob(["a"]), { format: "bytes", session: "late1", held: true });
    await values.put(new Blob(["b"]), { format: "bytes", session: "dead1", held: true });
    const liveNow = new Set();
    // The rows are read first; the late session starts (as a chat would) before any release is decided.
    const store = { rows: async () => { const r = await values.rows(); liveNow.add("late1"); return r; }, releaseSession: (s) => values.releaseSession(s) };
    assert.deepEqual(await releaseOrphanedHeld((s) => liveNow.has(s), store), ["dead1"]);
    assert.equal((await values.rows()).filter((r) => r.sessions.includes("late1")).length, 1);
    assert.deepEqual(await releaseOrphanedHeld(() => false, null), [], "no store: nothing to do");
});

test("the first pass still sweeps when the live set cannot be read or the release fails, and then releases nothing", T, async () => {
    const values = new ValueStore({ idb: new IDBFactory(), budgetBytes: () => 1e9 });
    await values.put(new Blob(["a"]), { format: "bytes", session: "dead2", held: true });
    let swept = 0;
    const released = [];
    const store = { rows: () => values.rows(), releaseSession: (s) => { released.push(s); return values.releaseSession(s); } };
    // No session store, or one that will not open: liveSessions rejects.
    await firstValuePass(() => Promise.reject(new Error("no session store")), () => { swept++; }, store);
    assert.deepEqual(released, [], "nothing released when what is live cannot be told");
    assert.equal(swept, 1, "the sweep still ran");
    // The release itself failing (the store's read rejects).
    await firstValuePass(async () => () => false, () => { swept++; }, { rows: () => Promise.reject(new Error("idb gone")), releaseSession: store.releaseSession });
    assert.equal(swept, 2);
    // And with a live set and no failure, it releases and sweeps.
    await firstValuePass(async () => () => false, () => { swept++; }, store);
    assert.deepEqual(released, ["dead2"]);
    assert.equal(swept, 3);
});

// --- read_pages in a chat's turn: when it is offered, the loop, its bound, and what it leaves behind (FILE_ATTACHMENTS.md, "Reading the pages held back") ---

/** A four-page document whose message sends pages 1-2 (each half of slice 1's cap): 3 and 4 are held back. Page 3 holds
 *  a word the scrub below replaces. */
const HELD_DOC = () => {
    const half = FILE_INLINE_MAX / 2;
    return { pageCount: 4, pages: [
        { n: 1, kind: "text", text: "1".repeat(half), measure: {} }, { n: 2, kind: "text", text: "2".repeat(half), measure: {} },
        { n: 3, kind: "text", text: "has SECRET inside", measure: {} }, { n: 4, kind: "text", text: "44444", measure: {} },
    ] };
};
/** One model call's answer: its text, and the tool calls it makes. */
const said = (content, ...tool_calls) => ({ content, tool_calls, reasoning: null, usage: null });
/** A `read_pages` call by the model; `args` is an object, or the JSON string the openai format sends. */
const readCall = (args, id = "c1", name = "read_pages") => ({ id, name, arguments: args });

/**
 * A worker that offers `read_pages`: `script` is what each `callTools` answers in turn (an answer, or a function of
 * the request and its position; past its end the model answers "done"). `rows` is the value store the held PDFs go to,
 * read back through `readHeld`; `take` is the model's `tools` capability.
 */
function toolWorld({ script = [], take = async () => true, doc = HELD_DOC(), scrubResult, ...rest } = {}) {
    const rows = new Map();
    const w = world({
        pdf: reader(doc),
        hold: async (blob, format, source) => { const key = `row-${rows.size + 1}`; rows.set(key, format === "paged" ? await blob.text() : ""); return key; },
        ...rest,
    });
    const calls = [], reads = [], takes = [];
    w.deps.takesTools = async (model) => { takes.push(model); return take(model); };
    w.deps.callTools = async (req, onLive, signal) => {
        calls.push(req);
        const next = script[calls.length - 1];
        return typeof next === "function" ? next(req, calls.length, signal) : next ?? said("done");
    };
    w.deps.readHeld = async (key, session) => { reads.push({ key, session }); return rows.get(key); };
    w.deps.scrubResult = scrubResult ?? (async (t) => t);
    return { ...w, calls, reads, takes, rows };
}
/** The tool messages a request carries, in order. */
const toolMsgs = (req) => req.messages.filter((m) => m.role === "tool");

test("ENUMERATED: not offered when the model does not say it takes tools, or the worker cannot run it, or no page is held back", T, async () => {
    const cases = [
        ["takesTools resolves false", (w) => { w.deps.takesTools = async () => false; }],
        ["takesTools rejects", (w) => { w.deps.takesTools = async () => { throw new Error("caps down"); }; }],
        ["takesTools absent", (w) => { delete w.deps.takesTools; }],
        ["callTools absent", (w) => { delete w.deps.callTools; }],
        ["readHeld absent", (w) => { delete w.deps.readHeld; }],
        ["scrubResult absent", (w) => { delete w.deps.scrubResult; }],
    ];
    for (const [what, arrange] of cases) {
        const w = toolWorld();
        arrange(w);
        await startBackgroundChat({ text: "", files: [PDF] });
        await until(() => w.of("chat-result").length === 1, `the turn (${what})`);
        assert.equal(w.calls.length, 0, `${what}: callTools never called`);
        assert.match(userOf(w).content, /pages 3-4 were not sent: past the text a message takes\. This chat cannot show them\.\n<\/file>$/, what);
        assert.doesNotMatch(userOf(w).content, /read_pages/, what);
        assert.equal(w.of("agent-step").length, 0, what);
    }
    // No page held back: nothing to read, so the model is not even asked about tools.
    const w = toolWorld({ doc: textDoc(5, 5) });
    await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1, "the whole-PDF turn");
    assert.equal(w.calls.length, 0);
    assert.deepEqual(w.takes, [], "takesTools is not asked when nothing is held back");
    assert.doesNotMatch(userOf(w).content, /not sent/);
});

test("offered: the note says to read them with read_pages, the model is asked about the chat's model, and one function is offered", T, async () => {
    const w = toolWorld({ script: [said("answer")] });
    await startBackgroundChat({ text: "", files: [PDF], model: "big" });
    await until(() => w.of("chat-result").length === 1, "the turn");
    assert.deepEqual(w.takes, ["big"]);
    assert.match(userOf(w).content, /pages 3-4 were not sent: past the text a message takes\. Read them with read_pages\.\n<\/file>$/);
    assert.equal(w.calls.length, 1);
    assert.equal(w.calls[0].tools.length, 1);
    assert.equal(w.calls[0].tools[0].type, "function");
    assert.equal(w.calls[0].tools[0].function.name, "read_pages");
    assert.equal(w.calls[0].model, "big");
    assert.equal(w.of("chat-result")[0].content, "answer");
    assert.equal(w.of("agent-step").length, 0, "no call made, no step drawn");
});

test("a call reads pages of this message's PDF: the next request ends with the assistant's calls and a tool message of the scrubbed result, and the events are in order with a turn's ids", T, async () => {
    const w = toolWorld({
        script: [said("let me look", readCall({ file: "paper.pdf", pages: "3" }, "c1")), said("the answer")],
        scrubResult: async (t) => t.replaceAll("SECRET", "[hidden]"),
    });
    const hash = await startBackgroundChat({ text: "what is on page 3?", files: [PDF] });
    await until(() => w.of("chat-result").length === 1, "the turn");

    const [first, second] = w.calls;
    assert.equal(first.tools.length, 1);
    const tail = second.messages.slice(first.messages.length);
    assert.deepEqual(tail.map((m) => m.role), ["assistant", "tool"]);
    assert.deepEqual(tail[0].tool_calls, [readCall({ file: "paper.pdf", pages: "3" }, "c1")]);
    assert.equal(tail[0].content, "let me look");
    const want = '<file name="paper.pdf" pages="4">\n<page n="3">\nhas [hidden] inside\n</page>\n</file>';
    assert.equal(tail[1].content, want, "scrubResult applied to what the tool answered");
    assert.equal(tail[1].tool_call_id, "c1");
    assert.deepEqual(second.messages.slice(0, first.messages.length), first.messages, "the request so far is carried unchanged");

    assert.deepEqual(w.kinds(), ["chat", "agent-step", "agent-step", "chat-result"]);
    const id = `${hash}-1`;
    const [, pend, done] = w.events;
    for (const e of [pend, done]) {
        assert.equal(e.id, id);
        assert.equal(e.turn, id);
        assert.equal(e.step, 1);
        assert.equal(e.seq, 1);
        assert.equal(e.tool, "read_pages");
        assert.deepEqual(e.arguments, { file: "paper.pdf", pages: "3" });
        assert.deepEqual(e.session, { hash, turn: 1 });
        assert.equal(e.thought, "let me look", "what the model wrote with its call is on the first call's step, in both events");
    }
    assert.equal(pend.pending, true);
    assert.equal("result" in pend, false);
    assert.equal(done.pending, undefined);
    assert.equal(done.result, want, "the done step carries the scrubbed text the model read");
    assert.equal(typeof done.toolMs, "number");
    assert.equal(w.of("chat-result")[0].content, "the answer");
});

test("arguments as the openai format sends them, a JSON string, are read; a string that is not an object is an empty call", T, async () => {
    const w = toolWorld({ script: [
        said("", readCall(JSON.stringify({ file: "paper.pdf", pages: "4" }), "a"), readCall("not json", "b"), readCall("[1]", "c")),
        said("ok"),
    ] });
    await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    const [a, b, c] = toolMsgs(w.calls[1]).map((m) => m.content);
    assert.match(a, /<page n="4">\n44444\n<\/page>/);
    assert.match(b, /^read_pages needs `file`/);
    assert.match(c, /^read_pages needs `file`/);
    assert.deepEqual(w.of("agent-step").filter((e) => !e.pending).map((e) => e.arguments), [{ file: "paper.pdf", pages: "4" }, {}, {}]);
});

test("a PDF held from an EARLIER turn is read through readHeld(key, the chat's hash), and the message carries no new file", T, async () => {
    const w = toolWorld({ script: [said("first answer"), said("", readCall({ file: "paper.pdf", pages: "3-4" })), said("second answer")] });
    const hash = await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1 && recordOf(w, hash), "the first turn and its record");
    assert.deepEqual(w.reads, [], "the first turn's own PDF is not read back");
    const { doc } = recordOf(w, hash).files[0];

    assert.equal(await sendBackgroundChat(hash, "and page 3?"), "turn");
    await until(() => w.of("chat-result").length === 2, "the second turn");
    assert.deepEqual(w.reads, [{ key: doc, session: hash }]);
    assert.equal(w.calls[1].tools.length, 1, "offered on a turn that sends no file: a page is still held back");
    assert.equal(toolMsgs(w.calls[2])[0].content, '<file name="paper.pdf" pages="4">\n<page n="3">\nhas SECRET inside\n</page>\n<page n="4">\n44444\n</page>\n</file>');
    assert.equal(w.of("agent-step")[0].turn, `${hash}-2`);
});

test("a held PDF whose rows are gone answers that it is no longer held, and the turn goes on", T, async () => {
    const w = toolWorld({ script: [said("first"), said("", readCall({ file: "paper.pdf", pages: "3" })), said("second")] });
    const hash = await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1 && recordOf(w, hash), "the first turn");
    w.rows.clear();   // readHeld now answers undefined, as a released row does
    w.deps.readHeld = async () => { throw new Error("no such row"); };
    await sendBackgroundChat(hash, "again");
    await until(() => w.of("chat-result").length === 2, "the second turn");
    assert.equal(toolMsgs(w.calls[2])[0].content, "paper.pdf is no longer held by this chat. The person can attach it again.");
    assert.equal(w.of("chat-error").length, 0);
});

test("the bound: four calls across iterations, then the model is called with no tools, and the fourth result carries the last-call line", T, async () => {
    const again = (i) => said("", readCall({ file: "paper.pdf", pages: "4" }, `c${i}`));
    const w = toolWorld({ script: [again(1), again(2), again(3), again(4), again(5)] });
    await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    assert.equal(w.calls.length, 5);
    assert.deepEqual(w.calls.map((c) => c.tools === null), [false, false, false, false, true], "the fifth model call offers nothing");
    const results = toolMsgs(w.calls[4]).map((m) => m.content);
    assert.equal(results.length, 4);
    for (const r of results.slice(0, 3)) assert.doesNotMatch(r, /last read_pages call/);
    assert.match(results[3], /\n\n\(That was this turn's last read_pages call: answer from the pages read so far\.\)$/);
    assert.equal(w.of("agent-step").length, 8, "four calls, two events each: a fifth call made past `tools: null` is not run");
    assert.deepEqual([...new Set(w.of("agent-step").map((e) => e.seq))], [1, 2, 3, 4]);
    assert.equal(w.of("chat-result").length, 1);
});

test("six calls in ONE batch: the fifth and sixth are answered 'Not read', the fourth carries the last-call line, and the next call has no tools", T, async () => {
    const batch = Array.from({ length: 6 }, (_, i) => readCall({ file: "paper.pdf", pages: "4" }, `c${i + 1}`));
    const w = toolWorld({ script: [said("", ...batch), said("final")] });
    await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    const out = toolMsgs(w.calls[1]);
    assert.deepEqual(out.map((m) => m.tool_call_id), ["c1", "c2", "c3", "c4", "c5", "c6"], "every call is answered, in order");
    assert.match(out[3].content, /last read_pages call/);
    const refusal = "Not read: a turn makes at most 4 read_pages calls. Answer from the pages read so far.";
    assert.equal(out[4].content, refusal);
    assert.equal(out[5].content, refusal);
    assert.equal(w.calls[1].tools, null);
    assert.deepEqual(w.of("agent-step").filter((e) => !e.pending).map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
    assert.equal(w.of("chat-result")[0].content, "final");
});

test("an unknown tool name is answered that the chat has no such tool, and the turn goes on", T, async () => {
    const w = toolWorld({ script: [said("", readCall({}, "x", "exec")), said("fine")] });
    await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1, "the turn");
    assert.equal(toolMsgs(w.calls[1])[0].content, 'This chat has no tool named "exec": read_pages is its only one.');
    assert.equal(w.of("agent-step")[1].tool, "exec");
});

test("a cancel mid-loop ends the turn as an error, with no result and nothing saved", T, async () => {
    let release;
    const w = toolWorld({ script: [said("", readCall({ file: "paper.pdf", pages: "3" })), () => new Promise((r) => { release = r; })] });
    const hash = await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.calls.length === 2, "the second model call to be waiting");
    assert.equal(cancelBackgroundChat(hash), true);
    release(said("too late"));
    await until(() => w.of("chat-error").length === 1, "the cancel to land");
    assert.equal(w.of("chat-result").length, 0);
    assert.match(w.of("chat-error")[0].error, /cancelled/);
    assert.equal(w.stored.has(hash), true, "a failed turn that made a call persists its count (below), and only that");
    assert.deepEqual(recordOf(w, hash).messages, []);
});

test("only the person's message and the final answer stay in the history: no tool call, no tool message", T, async () => {
    const w = toolWorld({ script: [said("looking", readCall({ file: "paper.pdf", pages: "3" })), said("answer one"), said("answer two")] });
    const hash = await startBackgroundChat({ text: "q1", files: [PDF] });
    await until(() => w.of("chat-result").length === 1 && recordOf(w, hash), "the turn");
    assert.deepEqual(recordOf(w, hash).messages.map((m) => m.role), ["user", "assistant"]);
    assert.equal(recordOf(w, hash).messages[1].content, "answer one");
    assert.equal("tool_calls" in recordOf(w, hash).messages[1], false);
    await sendBackgroundChat(hash, "q2");
    await until(() => w.of("chat-result").length === 2, "the second turn");
    const req = w.calls[2];   // the second turn's first model call: the history, then the new question
    assert.deepEqual(req.messages.map((m) => m.role), ["user", "assistant", "user"]);
});

test("toolSeq: a step's number continues across turns and across an eviction, is saved only when a call was made, and a record without it starts at 1", T, async () => {
    const call = (id) => said("", readCall({ file: "paper.pdf", pages: "4" }, id));
    const w = toolWorld({ script: [call("a"), call("b"), said("one"), call("c"), said("two"), call("d"), said("three")] });
    const hash = await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-result").length === 1 && recordOf(w, hash), "turn 1");
    assert.deepEqual(w.of("agent-step").filter((e) => !e.pending).map((e) => e.seq), [1, 2]);
    assert.equal(recordOf(w, hash).toolSeq, 2);

    await sendBackgroundChat(hash, "next");
    await until(() => w.of("chat-result").length === 2, "turn 2");
    assert.equal(w.of("agent-step").at(-1).seq, 3, "in memory: on from the last");
    assert.equal(recordOf(w, hash).toolSeq, 3);

    forgetBackgroundChat(hash);   // an eviction: the record is all that is left
    assert.equal(isBackgroundChat(hash), false);
    await sendBackgroundChat(hash, "after the eviction");
    await until(() => w.of("chat-result").length === 3, "turn 3");
    assert.equal(w.of("agent-step").at(-1).seq, 4, "from the record: no step number reused");
    assert.equal(w.of("agent-step").at(-1).step, 4);
    assert.equal(recordOf(w, hash).toolSeq, 4);

    // A chat that never called the tool writes no key; a record from before the key began its count at 1.
    const quiet = toolWorld({ script: [said("no calls")] });
    const q = await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => recordOf(quiet, q), "the quiet record");
    assert.equal("toolSeq" in recordOf(quiet, q), false);
    const old = toolWorld({ script: [call("z"), said("ok")] });
    old.stored.set("oldseq1", { hash: "oldseq1", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }], model: null, extend: null, numCtx: null, numGpu: null, think: null, schema: null, toolIds: null, maxTokens: null, save: true });
    await sendBackgroundChat("oldseq1", "", undefined, [PDF]);
    await until(() => old.of("chat-result").length === 1, "the old record's turn");
    assert.equal(old.of("agent-step")[0].seq, 1);
});

test("a FAILED turn that made a call still saves toolSeq, and the next turn's steps go on from it", T, async () => {
    const boom = () => { throw new Error("the backend went down"); };
    const w = toolWorld({ script: [said("", readCall({ file: "paper.pdf", pages: "3" })), boom, said("", readCall({ file: "paper.pdf", pages: "4" })), said("recovered")] });
    const hash = await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-error").length === 1, "the failed turn");
    assert.equal(recordOf(w, hash).toolSeq, 1);
    assert.deepEqual(recordOf(w, hash).messages, [], "the failed message is not kept");
    assert.deepEqual(w.held, [], "and its PDF is not held");

    // The failed turn's PDF was never held, so the retry sends it again; its steps go on from the saved count.
    assert.equal(await sendBackgroundChat(hash, "retry", undefined, [PDF]), "turn");
    await until(() => w.of("chat-result").length === 1, "the retry");
    assert.equal(w.of("agent-step").at(-1).seq, 2);
    assert.equal(recordOf(w, hash).toolSeq, 2);
});

test("a failed turn that made no call saves nothing, as before", T, async () => {
    const w = toolWorld({ script: [() => { throw new Error("down"); }] });
    const hash = await startBackgroundChat({ text: "", files: [PDF] });
    await until(() => w.of("chat-error").length === 1, "the failed turn");
    assert.equal(w.stored.has(hash), false);
});
