// archive-db.ts — the long-term session archive's database: the schema, writing a session into it, listing, reading
// back and searching. Pure over a sqlite-wasm `Database`, so the SQL is tested in Node against an in-memory database
// and runs unchanged in the archive worker over OPFS (archive-worker.ts).
//
// What is kept is the session's DEBUG EVENTS, as the live store keeps them, because that is what every surface already
// renders: an archived session reads back into the same events a stored one replays. Two things are changed on the way
// in, and changed back on the way out:
// - an image (`data:image/*` anywhere in an event) is stored ONCE, decoded, keyed by the SHA-256 of its data URL, and
//   the event holds a marker in its place. The same screenshot in a hundred steps costs one blob;
// - each event's text is copied into an FTS5 table, so a search over years of history is one query.
import type { Database, Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import type { MlDebugEvent } from "../contract/contract-debug";
import type { SessionSummary } from "../session/session-host";
import type { SessionHistory } from "../session/session-store";
import type { SessionBytes } from "../session/session-storage-stats";
import { folderRecordFits, type SessionFolder } from "../shell/session-folder";

/** A value SQLite will store or hand back. */
export type SqlValue = string | number | null | Uint8Array;

/**
 * THE SMALL SQLITE SURFACE THIS MODULE NEEDS, so one set of SQL serves two drivers.
 *
 * Each driver is wrapped to meet it — `wasmDb` in the archive worker, the phone's in its own store. Neither is made
 * to satisfy it structurally: sqlite-wasm's `exec` is a pile of overloads and `expo-sqlite` is a different shape
 * again, so a surface that happened to fit one of them would be that driver's API wearing a neutral name.
 *
 * It was written against sqlite-wasm's own `Database`, which is what the extension's archive worker runs over OPFS.
 * The phone keeps the same archive — same schema, same tables, same FTS index — over `expo-sqlite`, whose API is a
 * different shape, so naming the surface is what lets the SQL be shared rather than copied. A copy would be two
 * schemas that happen to agree today.
 *
 * It is deliberately the SYNCHRONOUS subset: every statement here runs inside `transaction`, and a driver whose calls
 * returned promises could not be sequenced inside one without rewriting all of this around async. `expo-sqlite` has
 * sync variants (`execSync`, `getAllSync`, `runSync`), so this costs the phone nothing.
 *
 * `sqlite-wasm`'s `Database` satisfies it structurally, so the extension passes its handle unchanged.
 */
export interface ArchiveDb {
    exec(sql: string | { sql: string; bind?: SqlValue[] }): unknown;
    selectValue(sql: string, bind?: SqlValue[]): SqlValue | undefined;
    selectValues(sql: string, bind?: SqlValue[]): SqlValue[];
    selectObjects(sql: string, bind?: SqlValue[]): Record<string, SqlValue>[];
    transaction<T>(fn: (db: never) => T): T;
    prepare(sql: string): ArchiveStmt;
}

/** One prepared statement, bound and stepped per row — the write path's hot loop. */
export interface ArchiveStmt {
    bind(values: SqlValue[]): ArchiveStmt;
    stepReset(): ArchiveStmt;
    finalize(): unknown;
}

/**
 * sqlite-wasm's `Database` as the surface above.
 *
 * A forwarding object rather than a cast, because the two disagree in one place that matters: this module calls
 * `exec({ sql, bind })`, which sqlite-wasm takes at run time but types as a different overload from `exec(sql)`. A
 * cast would paper over that and over anything else that drifts; forwarding states the mapping once, where a change
 * on either side fails to compile instead of failing in the archive.
 */
export function wasmDb(db: Database): ArchiveDb {
    return {
        exec: (sql) => (typeof sql === "string" ? db.exec(sql) : db.exec(sql.sql, { bind: sql.bind as never })),
        selectValue: (sql, bind) => db.selectValue(sql, bind as never) as SqlValue | undefined,
        selectValues: (sql, bind) => db.selectValues(sql, bind as never) as SqlValue[],
        selectObjects: (sql, bind) => db.selectObjects(sql, bind as never) as Record<string, SqlValue>[],
        transaction: (fn) => db.transaction(fn as never) as never,
        prepare: (sql) => db.prepare(sql) as unknown as ArchiveStmt,
    };
}

/** The schema this module writes. A newer one is migrated to in `migrate`; an older build refuses a newer file. */
export const ARCHIVE_SCHEMA = 1;

/** What an image is replaced by inside an archived event. Not a data URL, so nothing renders it by accident. */
const IMG_MARK = "wml-archive-img:";

/** How much of one event's text is indexed for search. Enough for any prompt or answer; a tool's megabyte of output
 *  is searchable by its start, which is where a person's memory of it usually is. */
const TEXT_PER_EVENT = 8_000;

/** Create or upgrade the schema in `schema` (the main database, or an attached month file). Safe to call on every
 *  open. */
export function migrate(db: ArchiveDb, schema = "main"): void {
    const S = schema;
    db.exec(`
        CREATE TABLE IF NOT EXISTS ${S}.meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS ${S}.sessions (
            hash TEXT PRIMARY KEY, runtime TEXT NOT NULL, kind TEXT NOT NULL,
            title TEXT, task TEXT, model TEXT,
            created_ts INTEGER NOT NULL, last_ts INTEGER NOT NULL, archived_ts INTEGER NOT NULL,
            events INTEGER NOT NULL, bytes INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
            summary TEXT NOT NULL, history TEXT, split TEXT
        );
        CREATE INDEX IF NOT EXISTS ${S}.sessions_last_ts ON sessions(last_ts DESC);
        CREATE TABLE IF NOT EXISTS ${S}.events (
            hash TEXT NOT NULL, pos INTEGER NOT NULL, kind TEXT NOT NULL, ts INTEGER, body TEXT NOT NULL,
            PRIMARY KEY (hash, pos)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS ${S}.images (sha TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS ${S}.image_refs (hash TEXT NOT NULL, sha TEXT NOT NULL, PRIMARY KEY (hash, sha)) WITHOUT ROWID;
        CREATE VIRTUAL TABLE IF NOT EXISTS ${S}.event_text USING fts5(hash UNINDEXED, pos UNINDEXED, text);
        CREATE TABLE IF NOT EXISTS ${S}.dirty_months (month TEXT PRIMARY KEY) WITHOUT ROWID;
    `);
    // What this archive removed ON PURPOSE (a delete, an un-archive), so a merge from the folder does not bring it
    // back (docs/dev/backup.md, "merge before write"). A month file carries its own month's entries (part 3b), so a
    // delete reaches the other machine; `ARCHIVE_SCHEMA` is not bumped, because an older reader names the tables it
    // copies and ignores this one.
    // What each month file looked like when this archive last wrote or merged it (part 3b): a sync merges a file whose
    // size or time differs. The archive's own bookkeeping, so main only; an archive from before has none, which reads as
    // "changed" and merges every file once.
    if (S === "main") db.exec("CREATE TABLE IF NOT EXISTS main.folder_files (month TEXT NOT NULL, form TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL, PRIMARY KEY (month, form)) WITHOUT ROWID");
    db.exec(`CREATE TABLE IF NOT EXISTS ${S}.removed (hash TEXT PRIMARY KEY, month TEXT NOT NULL, ts INTEGER NOT NULL) WITHOUT ROWID`);
    // A session's own folder on disk (session-folder.ts), so a session archived and brought back mounts the folder it
    // had (FILE_ATTACHMENTS.md, "One folder per session"). A table of its own and not a column: rows travel between
    // the archive and its month files as `SELECT *`, so a column would break an older file read here and a newer file
    // read by an older build. `ARCHIVE_SCHEMA` is not bumped, as for `removed`.
    db.exec(`CREATE TABLE IF NOT EXISTS ${S}.session_folder (hash TEXT PRIMARY KEY, root TEXT NOT NULL, name TEXT NOT NULL) WITHOUT ROWID`);
    const have = Number(db.selectValue(`SELECT value FROM ${S}.meta WHERE key = 'schema'`) ?? 0);
    if (have > ARCHIVE_SCHEMA) throw new Error(`this archive was written by a newer version (schema ${have}); update the extension to read it`);
    db.exec({ sql: `INSERT OR REPLACE INTO ${S}.meta(key, value) VALUES ('schema', ?)`, bind: [String(ARCHIVE_SCHEMA)] });
}

/** A session on its way into the archive: what the live store holds for it. */
export interface ArchiveInput {
    summary: SessionSummary;
    events: MlDebugEvent[];
    /**
     * Each event's position in the session's HISTORY, parallel to `events`; the index is used where one is absent.
     *
     * `pos` in this database is a history position, not an offset into whatever array was handed over. For a session
     * filed whole from its first event the two are the same number, which is why nothing had to say so until now —
     * but a client keeping a WINDOW of a long session holds events that start part-way in, and an index would claim
     * they were the session's first. It is the same quantity `MlDebugEvent`'s envelope calls `pos` and the same one
     * `session.backfill` pages by, so a copy can say where it begins and be paged back from there.
     */
    positions?: (number | undefined)[];
    history?: SessionHistory | null;
    split?: SessionBytes;
    bytes: number;
    /** the session's own folder on disk, from its live row (`StoredSessionRow.folder`); absent when it has none */
    folder?: SessionFolder | null;
}

/** A session prepared for writing: images pulled out, events rewritten, text extracted. */
export interface PreparedSession {
    input: ArchiveInput;
    bodies: string[];
    texts: string[];
    images: Map<string, { mime: string; data: Uint8Array }>;
}

/** SHA-256 of a string, as lowercase hex. */
async function sha256(s: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A data URL's bytes, or null when it is not a base64 image. */
function decodeImage(url: string): { mime: string; data: Uint8Array } | null {
    const m = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(url);
    if (!m) return null;
    const bin = atob(url.slice(m[0].length));
    const data = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
    return { mime: m[1].toLowerCase(), data };
}

/**
 * Pull images out of the events and extract their text. Asynchronous only for the hashing, so the write that follows
 * can be one synchronous transaction.
 */
export async function prepareSession(input: ArchiveInput): Promise<PreparedSession> {
    const images = new Map<string, { mime: string; data: Uint8Array }>();
    const bodies: string[] = [];
    const texts: string[] = [];
    for (const ev of input.events) {
        const found: string[] = [];
        const text: string[] = [];
        let textLen = 0;
        // Collect first (hashing is async), then rewrite with the hashes known.
        const collect = (v: unknown, depth: number): void => {
            if (depth > 16 || v == null) return;
            if (typeof v === "string") {
                if (v.startsWith("data:image/")) found.push(v);
                else if (textLen < TEXT_PER_EVENT && v.length > 1) { text.push(v); textLen += v.length; }
                return;
            }
            if (typeof v !== "object") return;
            for (const x of Array.isArray(v) ? v : Object.values(v as Record<string, unknown>)) collect(x, depth + 1);
        };
        collect(ev, 0);
        const shas = new Map<string, string>();
        for (const url of found) {
            if (shas.has(url)) continue;
            const decoded = decodeImage(url);
            if (!decoded) continue;
            const sha = await sha256(url);
            shas.set(url, sha);
            if (!images.has(sha)) images.set(sha, decoded);
        }
        bodies.push(JSON.stringify(ev, (_k, v) => (typeof v === "string" && shas.has(v) ? IMG_MARK + shas.get(v) : v)));
        texts.push(text.join(" ").slice(0, TEXT_PER_EVENT));
    }
    return { input, bodies, texts, images };
}

/** One event's position in the session's history: what the caller said, or its index when it said nothing. */
export const posAt = (p: PreparedSession, i: number): number => p.input.positions?.[i] ?? i;

/**
 * Add events to a session ALREADY in the archive, without rewriting what is there.
 *
 * `writeSession` deletes every event row and reinserts them, which is right for filing a finished session and wrong
 * for a client keeping a live one: the phone saves a few hundred milliseconds after each change, and rewriting the
 * whole history each time is the O(session)-per-save that made its JSON copy expensive in the first place.
 *
 * Positions are the history's, so an event that arrives twice (a replayed ring, a reconnect) lands on the row it
 * already had instead of being appended again. Returns how many rows the session now holds.
 */
export function appendEvents(db: ArchiveDb, p: PreparedSession): number {
    const hash = p.input.summary.id.hash;
    return db.transaction(() => {
        const d = db as unknown as ArchiveDb;
        for (const [sha, img] of p.images) {
            d.exec({ sql: "INSERT OR IGNORE INTO images(sha, mime, data) VALUES (?, ?, ?)", bind: [sha, img.mime, img.data] });
            d.exec({ sql: "INSERT OR IGNORE INTO image_refs(hash, sha) VALUES (?, ?)", bind: [hash, sha] });
        }
        const ev = d.prepare("INSERT OR REPLACE INTO events(hash, pos, kind, ts, body) VALUES (?, ?, ?, ?, ?)");
        try {
            p.bodies.forEach((body, i) => {
                const e = p.input.events[i];
                const pos = posAt(p, i);
                ev.bind([hash, pos, e.kind, typeof e.ts === "number" ? e.ts : null, body]).stepReset();
                if (p.texts[i]) {
                    // FTS5 has no upsert: the old row for this position goes first, or a replayed event is indexed twice.
                    d.exec({ sql: "DELETE FROM event_text WHERE hash = ? AND pos = ?", bind: [hash, pos] });
                    d.exec({ sql: "INSERT INTO event_text(hash, pos, text) VALUES (?, ?, ?)", bind: [hash, pos, p.texts[i]] });
                }
            });
        } finally { ev.finalize(); }
        // The month it WAS in is dirty too, exactly as a rewrite marks it: a live session whose activity crosses a
        // month boundary leaves the old month's file holding a stale copy of it.
        const was = d.selectValue("SELECT last_ts FROM sessions WHERE hash = ?", [hash]);
        if (was != null) markDirty(d, Number(was));
        const n = Number(d.selectValue("SELECT COUNT(*) FROM events WHERE hash = ?", [hash]) ?? 0);
        d.exec({ sql: "UPDATE sessions SET events = ?, last_ts = MAX(last_ts, ?), summary = ? WHERE hash = ?",
            bind: [n, p.input.summary.lastTs, JSON.stringify(p.input.summary), hash] });
        markDirty(d, p.input.summary.lastTs);
        return n;
    });
}

/**
 * Write a prepared session, replacing whatever the archive held for it. One transaction: a session is in the archive
 * whole or not at all, which is what lets the live store forget it only after this returns.
 */
export function writeSession(db: ArchiveDb, p: PreparedSession, archivedTs: number): void {
    const s = p.input.summary;
    const hash = s.id.hash;
    db.transaction(() => {
        // The month it was in, if it moved (a resumed session re-archived later), is dirty too: its file still has it.
        const was = db.selectValue("SELECT last_ts FROM sessions WHERE hash = ?", [hash]);
        if (was != null) markDirty(db, Number(was));
        markDirty(db, s.lastTs);
        db.exec({ sql: "DELETE FROM removed WHERE hash = ?", bind: [hash] });   // archived again: no longer removed
        db.exec({ sql: "DELETE FROM events WHERE hash = ?", bind: [hash] });
        db.exec({ sql: "DELETE FROM event_text WHERE hash = ?", bind: [hash] });
        db.exec({ sql: "DELETE FROM image_refs WHERE hash = ?", bind: [hash] });
        db.exec({ sql: "DELETE FROM session_folder WHERE hash = ?", bind: [hash] });
        const folder = p.input.folder;
        if (folderRecordFits(hash, folder)) {
            // One folder, one session. This record comes from the live store, so a row another hash holds for the same
            // folder (only a file can have put one there) gives way to it.
            db.exec({ sql: "DELETE FROM session_folder WHERE root = ? AND name = ? AND hash != ?", bind: [folder.root, folder.name, hash] });
            db.exec({ sql: "INSERT INTO session_folder(hash, root, name) VALUES (?, ?, ?)", bind: [hash, folder.root, folder.name] });
        }
        db.exec({
            sql: `INSERT OR REPLACE INTO sessions(hash, runtime, kind, title, task, model, created_ts, last_ts, archived_ts, events, bytes, pinned, summary, history, split)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            bind: [hash, s.id.runtime, s.kind, s.title ?? null, s.task ?? null, s.model ?? null, s.createdTs, s.lastTs, archivedTs,
                p.bodies.length, p.input.bytes, s.pinned ? 1 : 0, JSON.stringify(s),
                p.input.history ? JSON.stringify(p.input.history) : null, p.input.split ? JSON.stringify(p.input.split) : null],
        });
        const ev = db.prepare("INSERT INTO events(hash, pos, kind, ts, body) VALUES (?, ?, ?, ?, ?)");
        const tx = db.prepare("INSERT INTO event_text(hash, pos, text) VALUES (?, ?, ?)");
        try {
            p.bodies.forEach((body, i) => {
                const e = p.input.events[i];
                const pos = posAt(p, i);
                ev.bind([hash, pos, e.kind, typeof e.ts === "number" ? e.ts : null, body]).stepReset();
                if (p.texts[i]) tx.bind([hash, pos, p.texts[i]]).stepReset();
            });
        } finally { ev.finalize(); tx.finalize(); }
        for (const [sha, img] of p.images) {
            db.exec({ sql: "INSERT OR IGNORE INTO images(sha, mime, data) VALUES (?, ?, ?)", bind: [sha, img.mime, img.data] });
            db.exec({ sql: "INSERT OR IGNORE INTO image_refs(hash, sha) VALUES (?, ?)", bind: [hash, sha] });
        }
    });
}

/** One archived session's row, as a list shows it. */
export interface ArchivedRow {
    summary: SessionSummary;
    archivedTs: number;
    bytes: number;
    events: number;
    /** on a search: the matched text with the match in «guillemets», plain text */
    snippet?: string;
}

/**
 * Archived sessions, newest activity first, a page at a time: those whose last activity is before `before` (exclusive),
 * so a client pages by handing back the last row's `lastTs`. `query` searches every event's text with FTS5 syntax
 * quoted into a phrase, so a person's words are never parsed as operators.
 */
export function listArchived(db: ArchiveDb, o: { before?: number; limit?: number; query?: string } = {}): ArchivedRow[] {
    const limit = Math.min(Math.max(1, o.limit ?? 40), 200);
    const before = o.before ?? Number.MAX_SAFE_INTEGER;
    const q = o.query?.trim();
    const phrase = q ? `"${q.replace(/"/g, '""')}"` : "";
    const rows = q
        ? db.selectObjects(
            // The snippet is the first matching event's, the match marked; one per session, so a session that says
            // the phrase fifty times is one row, not fifty.
            `SELECT summary, archived_ts, bytes, events,
                    (SELECT snippet(event_text, 2, '«', '»', '…', 12) FROM event_text WHERE event_text MATCH ? AND hash = sessions.hash LIMIT 1) AS snip
             FROM sessions
             WHERE last_ts < ? AND hash IN (SELECT hash FROM event_text WHERE event_text MATCH ?)
             ORDER BY last_ts DESC LIMIT ?`, [phrase, before, phrase, limit])
        : db.selectObjects("SELECT summary, archived_ts, bytes, events FROM sessions WHERE last_ts < ? ORDER BY last_ts DESC LIMIT ?", [before, limit]);
    return rows.map((r) => ({
        summary: JSON.parse(String(r.summary)), archivedTs: Number(r.archived_ts), bytes: Number(r.bytes), events: Number(r.events),
        ...(r.snip ? { snippet: String(r.snip) } : {}),
    }));
}

/** Base64 of bytes, in chunks: a screenshot is too large for one spread into `String.fromCharCode`. */
function toBase64(data: Uint8Array): string {
    let bin = "";
    for (let i = 0; i < data.length; i += 0x8000) bin += String.fromCharCode(...data.subarray(i, i + 0x8000));
    return btoa(bin);
}

/**
 * An archived session read back: its row, its events with images restored, what it would be continued from, and its
 * own folder on disk. The folder is handed back only when {@link folderRecordFits} takes it for this session and no
 * other archived session holds the same folder: a month file or a backup is read from outside, and a record naming
 * another session's folder would mount that one.
 */
export function readArchived(db: ArchiveDb, hash: string): { summary: SessionSummary; events: MlDebugEvent[]; positions: number[]; history: SessionHistory | null; folder: SessionFolder | null } | null {
    const row = db.selectObjects("SELECT summary, history FROM sessions WHERE hash = ?", [hash])[0];
    if (!row) return null;
    const images = new Map<string, string>();
    for (const img of db.selectObjects("SELECT i.sha, i.mime, i.data FROM image_refs r JOIN images i ON i.sha = r.sha WHERE r.hash = ?", [hash])) {
        images.set(String(img.sha), `data:${img.mime};base64,${toBase64(img.data as Uint8Array)}`);
    }
    const rows = db.selectObjects("SELECT pos, body FROM events WHERE hash = ? ORDER BY pos", [hash]);
    const events = rows.map((r) =>
        JSON.parse(String(r.body), (_k, v) => (typeof v === "string" && v.startsWith(IMG_MARK) ? images.get(v.slice(IMG_MARK.length)) ?? v : v)) as MlDebugEvent);
    // The positions come back too: a copy holding a WINDOW of a long session needs to say where its first event sits
    // in the history, and that number is what pages the rest back.
    const f = db.selectObjects("SELECT root, name FROM session_folder WHERE hash = ?", [hash])[0];
    // One folder, one session: a record another hash also holds is refused, and the session makes its own next name.
    const shared = f && Number(db.selectValue("SELECT count(*) FROM session_folder WHERE root = ? AND name = ? AND hash != ?", [f.root as string, f.name as string, hash])) > 0;
    const folder = f && !shared && folderRecordFits(hash, f) ? { root: f.root as string, name: f.name as string } : null;
    return { summary: JSON.parse(String(row.summary)), events, positions: rows.map((r) => Number(r.pos)), history: row.history ? JSON.parse(String(row.history)) : null, folder };
}

/** Remove a session from the archive, and any image no other session still references. Its month's folder file is then
 *  dirty, so the next sync rewrites it without the session: a delete reaches the folder too. The hash goes into
 *  `removed`, which every import from the folder skips. Used for a delete and an un-archive alike: either way the
 *  archive must not take the session back from an older copy. */
export function removeArchived(db: ArchiveDb, hash: string, now = Date.now()): boolean {
    let removed = false;
    db.transaction(() => {
        const was = db.selectValue("SELECT last_ts FROM sessions WHERE hash = ?", [hash]);
        removed = was != null;
        if (removed) {
            markDirty(db, Number(was));
            // Remembered, or the next sync's merge reads it back from the month file that still holds it.
            db.exec({ sql: "INSERT OR REPLACE INTO removed(hash, month, ts) VALUES (?, ?, ?)", bind: [hash, monthOf(Number(was)), now] });
        }
        dropSessionRows(db, hash);
    });
    return removed;
}

/** Delete a session's rows (events, text, image references) and any image no session references now. */
function dropSessionRows(db: ArchiveDb, hash: string): void {
    for (const t of ["sessions", "events", "event_text", "image_refs", "session_folder"]) db.exec({ sql: `DELETE FROM ${t} WHERE hash = ?`, bind: [hash] });
    db.exec("DELETE FROM images WHERE sha NOT IN (SELECT sha FROM image_refs)");
}

/**
 * How long a `removed` entry is kept and written into a month file: 180 days. An entry only has to outlive the time
 * between two machines syncing the folder, and a file that carried every delete forever would grow without bound. The
 * price is stated in docs/dev/backup.md: a machine offline for longer than this, still holding the session, brings it
 * back at its next sync.
 */
export const REMOVED_TTL_MS = 180 * 24 * 60 * 60 * 1000;

/**
 * Forget the `removed` entries older than `REMOVED_TTL_MS`, and mark their months dirty so a month file still carrying
 * one is rewritten without it (and removed when nothing else is left in it).
 * @returns how many entries were dropped
 */
export function expireRemoved(db: ArchiveDb, now = Date.now()): number {
    const cutoff = now - REMOVED_TTL_MS;
    let n = 0;
    db.transaction(() => {
        for (const m of db.selectValues("SELECT DISTINCT month FROM removed WHERE ts < ?", [cutoff])) db.exec({ sql: "INSERT OR IGNORE INTO dirty_months(month) VALUES (?)", bind: [m] });
        n = Number(db.selectValue("SELECT count(*) FROM removed WHERE ts < ?", [cutoff]));
        db.exec({ sql: "DELETE FROM removed WHERE ts < ?", bind: [cutoff] });
    });
    return n;
}

/** How big the archive is, for the Storage page. */
export function archiveStats(db: ArchiveDb): { sessions: number; events: number; bytes: number; images: number; imageBytes: number } {
    const s = db.selectObjects("SELECT count(*) AS n, coalesce(sum(events), 0) AS e, coalesce(sum(bytes), 0) AS b FROM sessions")[0];
    const i = db.selectObjects("SELECT count(*) AS n, coalesce(sum(length(data)), 0) AS b FROM images")[0];
    return { sessions: Number(s.n), events: Number(s.e), bytes: Number(s.b), images: Number(i.n), imageBytes: Number(i.b) };
}

/** The folder file a session belongs to: the UTC month of its last activity, `YYYY-MM`. */
export function monthOf(ts: number): string {
    return new Date(ts).toISOString().slice(0, 7);
}

/** The first and one-past-last epoch ms of a `YYYY-MM` month, UTC. */
export function monthRange(month: string): [number, number] {
    const [y, m] = month.split("-").map(Number);
    return [Date.UTC(y, m - 1, 1), Date.UTC(y, m, 1)];
}

function markDirty(db: ArchiveDb, ts: number): void {
    db.exec({ sql: "INSERT OR IGNORE INTO dirty_months(month) VALUES (?)", bind: [monthOf(ts)] });
}

// --- re-encoding the archive's PNG screenshots as lossless WebP (the backfill, sw-image-compact.ts) ---

/** The table of PNGs the encoder chose to keep (not opaque, or no smaller as WebP), so a backfill does not try them
 *  again. Created on first use rather than in `migrate`: it belongs to this archive, never to a month file. */
function ensureKept(db: ArchiveDb): void {
    db.exec("CREATE TABLE IF NOT EXISTS main.image_kept (sha TEXT PRIMARY KEY) WITHOUT ROWID");
}

/** How many PNG images wait to be re-encoded. */
export function pngPending(db: ArchiveDb): number {
    ensureKept(db);
    return Number(db.selectValue("SELECT count(*) FROM images WHERE mime = 'image/png' AND sha NOT IN (SELECT sha FROM image_kept)") ?? 0);
}

/** Up to `limit` PNG images still to re-encode, smallest first (many done before one huge one), as data URLs. */
export function pngBatch(db: ArchiveDb, limit: number): { sha: string; url: string }[] {
    ensureKept(db);
    return db.selectObjects("SELECT sha, data FROM images WHERE mime = 'image/png' AND sha NOT IN (SELECT sha FROM image_kept) ORDER BY length(data), sha LIMIT ?", [limit])
        .map((r) => ({ sha: String(r.sha), url: `data:image/png;base64,${toBase64(r.data as Uint8Array)}` }));
}

/**
 * Put the re-encoded images in place of their PNGs, in one transaction. An image is keyed by the hash of what was
 * first stored, never re-checked, so every event pointing at it reads the WebP from now on; an import of an older
 * month file cannot bring the PNG back, since it never overwrites an image the archive has. `url: null` means keep the
 * PNG. Every month holding a session that shows a replaced image is marked dirty, so the folder's files follow.
 * @returns what was replaced and kept, the bytes before and after, and how many PNGs still wait
 */
export function replacePngs(db: ArchiveDb, items: { sha: string; url: string | null }[]): { replaced: number; kept: number; bytesBefore: number; bytesAfter: number; pending: number } {
    ensureKept(db);
    let replaced = 0, kept = 0, bytesBefore = 0, bytesAfter = 0;
    db.transaction(() => {
        for (const { sha, url } of items) {
            const before = Number(db.selectValue("SELECT length(data) FROM images WHERE sha = ? AND mime = 'image/png'", [sha]) ?? -1);
            if (before < 0) continue; // gone, or already replaced
            const img = url ? decodeImage(url) : null;
            if (!img || img.mime !== "image/webp" || img.data.byteLength >= before) {
                db.exec({ sql: "INSERT OR IGNORE INTO image_kept(sha) VALUES (?)", bind: [sha] });
                kept++;
                continue;
            }
            db.exec({ sql: "UPDATE images SET mime = ?, data = ? WHERE sha = ?", bind: [img.mime, img.data, sha] });
            for (const ts of db.selectValues("SELECT DISTINCT s.last_ts FROM image_refs r JOIN sessions s ON s.hash = r.hash WHERE r.sha = ?", [sha])) markDirty(db, Number(ts));
            replaced++; bytesBefore += before; bytesAfter += img.data.byteLength;
        }
    });
    return { replaced, kept, bytesBefore, bytesAfter, pending: pngPending(db) };
}

/** Months whose folder file no longer matches the archive, oldest first. */
export function dirtyMonths(db: ArchiveDb): string[] {
    return db.selectValues("SELECT month FROM dirty_months ORDER BY month").map(String);
}

/** A month's file was written: it matches again. */
export function markClean(db: ArchiveDb, month: string): void {
    db.exec({ sql: "DELETE FROM dirty_months WHERE month = ?", bind: [month] });
}

/** Every month that has sessions or `removed` entries (a month file may hold only those), for a first sync to a newly
 *  picked folder and for a change of form. */
export function allMonths(db: ArchiveDb): string[] {
    return [...new Set([...db.selectValues("SELECT last_ts FROM sessions").map((t) => monthOf(Number(t))), ...db.selectValues("SELECT DISTINCT month FROM removed").map(String)])].sort();
}

/**
 * Fill the database attached as `into` (empty, already migrated) with one month's sessions: their rows, events, text
 * and the images they reference, and the month's `removed` entries younger than `REMOVED_TTL_MS` at `now`. What the
 * folder's `YYYY-MM.sqlite` holds, so the file opens on its own in any SQLite tool and can be imported back.
 */
export function copyMonth(db: ArchiveDb, into: string, month: string, now = Date.now()): number {
    const [from, to] = monthRange(month);
    db.transaction(() => {
        db.exec({ sql: `INSERT INTO ${into}.sessions SELECT * FROM main.sessions WHERE last_ts >= ? AND last_ts < ?`, bind: [from, to] });
        db.exec(`INSERT INTO ${into}.events SELECT e.* FROM main.events e JOIN ${into}.sessions s ON s.hash = e.hash`);
        db.exec(`INSERT INTO ${into}.event_text(hash, pos, text) SELECT t.hash, t.pos, t.text FROM main.event_text t JOIN ${into}.sessions s ON s.hash = t.hash`);
        db.exec(`INSERT INTO ${into}.image_refs SELECT r.* FROM main.image_refs r JOIN ${into}.sessions s ON s.hash = r.hash`);
        db.exec(`INSERT OR IGNORE INTO ${into}.images SELECT i.* FROM main.images i WHERE i.sha IN (SELECT sha FROM ${into}.image_refs)`);
        db.exec(`INSERT INTO ${into}.session_folder(hash, root, name) SELECT f.hash, f.root, f.name FROM main.session_folder f JOIN ${into}.sessions s ON s.hash = f.hash`);
        db.exec({ sql: `INSERT INTO ${into}.removed SELECT * FROM main.removed WHERE month = ? AND ts >= ?`, bind: [month, now - REMOVED_TTL_MS] });
    });
    return Number(db.selectValue(`SELECT count(*) FROM ${into}.sessions`));
}

/**
 * Copy what the database attached as `from` (a backup, or a folder month file) holds into the live archive, skipping
 * any session it already has and any it removed on purpose (`removed`, whatever the entry's time): a restore into a
 * fresh profile, and harmless to run twice. The file's own `removed` entries are not read. Imported months are not
 * marked dirty, since the folder already matches them. Refuses a file from a newer schema.
 *
 * A restore needs this hard rule and not `mergeFrom`'s: the preview (`inspectBackup`) counts what it would add by the
 * same rule, and a live session a backup carries has an `archived_ts` of "now", newer than the entry of the un-archive
 * that put it live, which would bring it back into the archive as a duplicate.
 */
export function importFrom(db: ArchiveDb, from: string, only?: readonly string[]): number {
    let added = 0;
    db.transaction(() => { added = importSessions(db, from, only, false).added; });
    return added;
}

/** What a merge from a month file did. */
export interface MergeResult {
    /** sessions taken into the archive */
    added: number;
    /** sessions removed because the file carries a newer delete of them */
    deleted: number;
    /** `removed` entries added or replaced, plus local entries dropped for a newer session: the merge changed those */
    entries: number;
}

/**
 * Merge a folder month file (attached as `from`) into the archive, with its deletes (docs/dev/backup.md, 3b), in ONE
 * transaction. First the file's `removed` entries: one is added (or replaces an older one), and a session the archive
 * holds that was archived before the entry's time is removed as `removeArchived` does, the entry keeping the FILE's
 * time. A session archived at or after the entry was archived again after the delete: it stays, and the entry is not
 * added. Then the sessions the archive lacks: one with a local entry no older than its `archived_ts` stays deleted, one
 * archived after the entry is imported and the entry dropped. A file from before 3b has no `removed` table and merges as
 * it always did. Imported months are not marked dirty; a removal marks its month.
 * @throws a file from a newer schema
 */
export function mergeFrom(db: ArchiveDb, from: string): MergeResult {
    let r: MergeResult = { added: 0, deleted: 0, entries: 0 };
    db.transaction(() => {
        let deleted = 0, entries = 0;
        const has = Number(db.selectValue(`SELECT count(*) FROM ${from}.sqlite_master WHERE type = 'table' AND name = 'removed'`)) > 0;
        if (has) {
            for (const e of db.selectObjects(`SELECT hash, month, ts FROM ${from}.removed`)) {
                const ts = Number(e.ts);
                // A hostile or damaged file: an entry that is not a hash, a month and a time is not read.
                if (typeof e.hash !== "string" || typeof e.month !== "string" || !/^\d{4}-\d{2}$/.test(e.month) || !Number.isFinite(ts)) continue;
                const held = db.selectObjects("SELECT last_ts, archived_ts FROM main.sessions WHERE hash = ?", [e.hash])[0];
                if (held && Number(held.archived_ts) >= ts) continue;   // archived again after the delete: it stays
                const mine = db.selectValue("SELECT ts FROM main.removed WHERE hash = ?", [e.hash]);
                if (mine == null || Number(mine) < ts) db.exec({ sql: "INSERT OR REPLACE INTO main.removed(hash, month, ts) VALUES (?, ?, ?)", bind: [e.hash, e.month, ts] }), entries++;
                if (held) {
                    markDirty(db, Number(held.last_ts));
                    dropSessionRows(db, e.hash);
                    deleted++;
                }
            }
        }
        const imp = importSessions(db, from, undefined, true);
        r = { added: imp.added, deleted, entries: entries + imp.dropped };
    });
    return r;
}

/** `importFrom`'s and `mergeFrom`'s copy, inside the caller's transaction. `travel` is the merge's rule for a local
 *  `removed` entry (compare its time with the file's `archived_ts`, and drop it when the session is newer) against the
 *  restore's (any entry blocks). */
function importSessions(db: ArchiveDb, from: string, only: readonly string[] | undefined, travel: boolean): { added: number; dropped: number } {
    const theirs = Number(db.selectValue(`SELECT value FROM ${from}.meta WHERE key = 'schema'`) ?? 0);
    if (theirs > ARCHIVE_SCHEMA) throw new Error(`that archive file was written by a newer version (schema ${theirs})`);
    if (only) {
        db.exec("CREATE TEMP TABLE import_only (hash TEXT PRIMARY KEY) WITHOUT ROWID");
        for (const h of only) db.exec({ sql: "INSERT OR IGNORE INTO temp.import_only(hash) VALUES (?)", bind: [h] });
    }
    const blocked = travel
        ? "NOT EXISTS (SELECT 1 FROM main.removed r WHERE r.hash = s.hash AND r.ts >= s.archived_ts)"
        : "s.hash NOT IN (SELECT hash FROM main.removed)";
    const fresh = `SELECT s.hash FROM ${from}.sessions s WHERE s.hash NOT IN (SELECT hash FROM main.sessions) AND ${blocked}${only ? " AND s.hash IN (SELECT hash FROM temp.import_only)" : ""}`;
    db.exec(`CREATE TEMP TABLE import_new AS ${fresh}`);
    const added = Number(db.selectValue("SELECT count(*) FROM temp.import_new"));
    db.exec(`INSERT INTO main.sessions SELECT * FROM ${from}.sessions WHERE hash IN (SELECT hash FROM temp.import_new)`);
    db.exec(`INSERT INTO main.events SELECT * FROM ${from}.events WHERE hash IN (SELECT hash FROM temp.import_new)`);
    db.exec(`INSERT INTO main.event_text(hash, pos, text) SELECT hash, pos, text FROM ${from}.event_text WHERE hash IN (SELECT hash FROM temp.import_new)`);
    db.exec(`INSERT OR IGNORE INTO main.image_refs SELECT * FROM ${from}.image_refs WHERE hash IN (SELECT hash FROM temp.import_new)`);
    // Only the images the imported sessions reference: a file's unreferenced blobs are not this archive's to hold.
    db.exec(`INSERT OR IGNORE INTO main.images SELECT * FROM ${from}.images WHERE sha IN (SELECT sha FROM ${from}.image_refs WHERE hash IN (SELECT hash FROM temp.import_new))`);
    // A session's folder, from a file that has the table (one written before it has none: the session comes in with no
    // folder, as it was). Copied as stored, except a folder another session here already holds (one folder, one
    // session); `readArchived` decides whether the rest is this session's.
    const folders = Number(db.selectValue(`SELECT count(*) FROM ${from}.sqlite_master WHERE type = 'table' AND name = 'session_folder'`)) > 0;
    if (folders) db.exec(`INSERT OR REPLACE INTO main.session_folder(hash, root, name) SELECT f.hash, f.root, f.name FROM ${from}.session_folder f
        WHERE f.hash IN (SELECT hash FROM temp.import_new) AND NOT EXISTS (SELECT 1 FROM main.session_folder m WHERE m.root = f.root AND m.name = f.name AND m.hash != f.hash)`);
    // What came in was archived after its entry (a blocking entry would have kept it out): the delete is superseded.
    let dropped = 0;
    if (travel) {
        dropped = Number(db.selectValue("SELECT count(*) FROM main.removed WHERE hash IN (SELECT hash FROM temp.import_new)"));
        db.exec("DELETE FROM main.removed WHERE hash IN (SELECT hash FROM temp.import_new)");
    }
    db.exec("DROP TABLE temp.import_new");
    if (only) db.exec("DROP TABLE temp.import_only");
    return { added, dropped };
}

/** "SQLite format 3\0", the first 16 bytes of every SQLite database file. */
const SQLITE_MAGIC = [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00];

/** One month as a standalone SQLite file's bytes: built in an attached in-memory database and serialized, so no
 *  temporary file is involved. The memory it costs is one month's archive. */
export function exportMonth(sqlite3: Sqlite3Static, raw: Database, month: string, now = Date.now()): { bytes: Uint8Array; sessions: number; removed: number } {
    const db = wasmDb(raw);
    db.exec("ATTACH DATABASE ':memory:' AS snap");
    try {
        migrate(db, "snap");
        db.exec("DELETE FROM snap.dirty_months");
        const sessions = copyMonth(db, "snap", month, now);
        return { bytes: sqlite3.capi.sqlite3_js_db_export(raw.pointer!, "snap"), sessions, removed: Number(db.selectValue("SELECT count(*) FROM snap.removed")) };
    } finally { db.exec("DETACH DATABASE snap"); }
}

/**
 * Run `fn` over a SQLite file's bytes attached read-only as an in-memory database (`schema`), then detach it. The header
 * is checked first: SQLite accepts any bytes into `deserialize` and fails only at the first read, which then leaves an
 * attachment it will not detach. Shared by the import and by a backup's inspection, so both refuse the same files.
 */
export function withAttachedBytes<T>(sqlite3: Sqlite3Static, raw: Database, bytes: Uint8Array, fn: (db: ArchiveDb, schema: string) => T, schema = "imp"): T {
    const db = wasmDb(raw);
    if (bytes.byteLength < 100 || !SQLITE_MAGIC.every((b, i) => bytes[i] === b)) throw new Error("not an archive file");
    db.exec(`ATTACH DATABASE ':memory:' AS ${schema}`);
    try {
        const p = sqlite3.wasm.allocFromTypedArray(bytes);
        const rc = sqlite3.capi.sqlite3_deserialize(raw.pointer!, schema, p, bytes.byteLength, bytes.byteLength,
            sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE | sqlite3.capi.SQLITE_DESERIALIZE_READONLY);
        if (rc !== 0) { sqlite3.wasm.dealloc(p); throw new Error(`not an archive file (sqlite error ${rc})`); }
        return fn(db, schema);
    } finally { db.exec(`DETACH DATABASE ${schema}`); }
}

/** Import a month file's bytes (a folder snapshot) into the live archive; returns how many sessions were new. */
export function importBytes(sqlite3: Sqlite3Static, raw: Database, bytes: Uint8Array, only?: readonly string[]): number {
    return withAttachedBytes(sqlite3, raw, bytes, (db, schema) => importFrom(db, schema, only));
}

/** Merge a month file's bytes (a folder snapshot) into the live archive with its deletes (`mergeFrom`). */
export function mergeBytes(sqlite3: Sqlite3Static, raw: Database, bytes: Uint8Array): MergeResult {
    return withAttachedBytes(sqlite3, raw, bytes, (db, schema) => mergeFrom(db, schema));
}

/** What a month file looked like: the size and modification time the folder reported. */
export interface FileStat { size: number; lastModified: number }

/** What the archive last saw of a month's files, by form. */
export function folderFilesGet(db: ArchiveDb, month: string): Record<string, FileStat> {
    const out: Record<string, FileStat> = {};
    for (const r of db.selectObjects("SELECT form, size, mtime FROM folder_files WHERE month = ?", [month])) out[String(r.form)] = { size: Number(r.size), lastModified: Number(r.mtime) };
    return out;
}

/** Every month the archive remembers files of. */
export function folderFilesMonths(db: ArchiveDb): string[] {
    return db.selectValues("SELECT DISTINCT month FROM folder_files").map(String);
}

/** Remember what a month's files look like now, replacing what was remembered (an empty record forgets the month). */
export function folderFilesSet(db: ArchiveDb, month: string, files: Record<string, FileStat>): void {
    db.transaction(() => {
        db.exec({ sql: "DELETE FROM folder_files WHERE month = ?", bind: [month] });
        for (const [form, f] of Object.entries(files)) db.exec({ sql: "INSERT INTO folder_files(month, form, size, mtime) VALUES (?, ?, ?, ?)", bind: [month, form, f.size, f.lastModified] });
    });
}

/** Mark a month's folder file as no longer matching the archive. */
export function markMonthDirty(db: ArchiveDb, month: string): void {
    db.exec({ sql: "INSERT OR IGNORE INTO dirty_months(month) VALUES (?)", bind: [month] });
}

/** Every month with sessions or entries is dirty: a folder was just picked (or re-picked), and holds none of them yet. */
export function markAllDirty(db: ArchiveDb): void {
    for (const m of allMonths(db)) db.exec({ sql: "INSERT OR IGNORE INTO dirty_months(month) VALUES (?)", bind: [m] });
}

/** A value kept in `meta` (the last sync, for Settings). */
export function metaGet(db: ArchiveDb, key: string): string | null {
    const v = db.selectValue("SELECT value FROM meta WHERE key = ?", [key]);
    return v == null ? null : String(v);
}

/** Keep a value in `meta`, replacing the old one. */
export function metaSet(db: ArchiveDb, key: string, value: string): void {
    db.exec({ sql: "INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", bind: [key, value] });
}
