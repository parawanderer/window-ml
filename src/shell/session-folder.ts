// session-folder.ts — a session's own folder under a workspace's `window-ml-files/`: its name, made once and recorded,
// and the `mount` that makes it or mounts it again.

// docs/spec/FILE_ATTACHMENTS.md, "One folder per session" and H16. The name is fixed when the folder is made and the
// session's record, never the name, says which folder is a session's: a directory of that name the record does not
// name is never adopted (the host answers `Exists`, and the next suffix is tried). The worker's wiring (the record's
// two homes, the scrub, the note and the run log) is sw-session-folder.ts; this module is pure over what it is given.

import { HostError, type HostClient, type HostHello, type HostMount } from "./host-protocol";

/** Where a session's folder is: the workspace it was made in, and its name under that workspace's `window-ml-files/`. */
export interface SessionFolder { root: string; name: string }

/** The directory under a workspace that holds one folder per session. */
export const SESSIONS_DIR = "window-ml-files";

/** The highest suffix tried on `Exists` before the mount fails: `-2` to `-20`. */
export const FOLDER_SUFFIX_MAX = 20;

/** Whether this host makes and mounts a session's own folder (`mount`'s `create`, `FolderGone`): `hello.sessionFolders`
 *  is exactly `true`. Never probed by calling. */
export function hostMakesSessionFolders(hello: Pick<HostHello, "sessionFolders"> | null | undefined): boolean {
    return hello?.sessionFolders === true;
}

/**
 * The title's part of a folder name: lowercased, every run outside `a-z0-9` one `-`, trimmed of `-`, and cut to 32
 * characters at a `-` where one falls inside them (else at 32).
 * @param title the session's title, already known to hold no registered value
 * @returns the slug, or "" when nothing of the title is left
 */
export function folderSlug(title: string): string {
    const s = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    if (s.length <= 32) return s;
    if (s[32] === "-") return s.slice(0, 32);
    const cut = s.slice(0, 32), at = cut.lastIndexOf("-");
    return (at > 0 ? cut.slice(0, at) : cut).replace(/-+$/, "");
}

/**
 * The id's part of a folder name. The id is the session's hash, which `shortHash` mints as lowercase hex, so this is
 * its first six characters; an id that is not hex (HASH_RE admits `[A-Za-z0-9_-]`, and a page may name one) is
 * lowercased and stripped to `[a-z0-9]` first. Two ids that collapse to one part end in different folders by the
 * suffix rule.
 * @param hash the session's id
 * @returns one to six of `[a-z0-9]`, or "" when nothing is left
 */
export function folderId6(hash: string): string {
    return hash.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 6);
}

/**
 * A session's folder name before any suffix: `<date>-<slug>-<id6>`, each part after the date omitted with its `-` when
 * empty.
 * @param createdTs the session's creation, epoch ms; the date is that day in local time
 * @param slug {@link folderSlug} of the scrubbed title, or ""
 * @param hash the session's id
 */
export function folderBaseName(createdTs: number, slug: string, hash: string): string {
    const d = new Date(createdTs);
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    return [date, slug, folderId6(hash)].filter(Boolean).join("-");
}

/** The longest folder name {@link folderRecordFits} takes: a date, a 32-character slug, six id characters, a suffix. */
const FOLDER_NAME_MAX = 64;

/** The longest workspace path {@link folderRecordFits} takes. */
const FOLDER_ROOT_MAX = 1024;

/**
 * Whether a folder record read back from outside the live store (an archive row, a folder month file, a backup) can
 * be this session's, as {@link folderBaseName} and the suffix rule make one.
 *
 * - `root` is an absolute path (`/…`, or a drive's `C:\…`) of at most 1024 characters, with no control character.
 * - `name` is `<date>-…-<id6>`, alone or with a suffix from `-2` to `-20` ({@link FOLDER_SUFFIX_MAX}). `<id6>` is this
 *   session's {@link folderId6}, `[a-z0-9-]` only, at most 64 characters.
 *
 * The host checks a name's shape, but it cannot tell whose folder a name is: a record naming another session's folder
 * would mount that folder as this session's `/files`. A session whose id has no `[a-z0-9]` has no id part to check, so
 * its record never fits and its next mount makes a new folder.
 * @param hash the session's id, of any type: a hand-edited file's summary can carry a number, which fits nothing
 * @param f the record as read, of any type
 */
export function folderRecordFits(hash: unknown, f: unknown): f is SessionFolder {
    const r = f as Partial<SessionFolder> | null | undefined;
    if (typeof hash !== "string" || !r || typeof r.root !== "string" || typeof r.name !== "string") return false;
    const { root, name } = r;
    // eslint-disable-next-line no-control-regex
    if (root.length > FOLDER_ROOT_MAX || /[\u0000-\u001f\u007f]/.test(root) || !(root.startsWith("/") || /^[A-Za-z]:[\\/]/.test(root))) return false;
    const id = folderId6(hash);
    if (!id || name.length > FOLDER_NAME_MAX || !/^\d{4}-\d{2}-\d{2}(-[a-z0-9]+)+$/.test(name)) return false;
    if (name.endsWith(`-${id}`)) return true;
    const m = /-(\d+)$/.exec(name);
    const n = m ? Number(m[1]) : NaN;
    return !!m && String(n) === m[1] && n >= 2 && n <= FOLDER_SUFFIX_MAX && name.slice(0, -m[0].length).endsWith(`-${id}`);
}

/** What {@link mountSessionFolder} needs from the worker. */
export interface SessionFolderDeps {
    /** the session's recorded folder, or null when it has none */
    get(): Promise<SessionFolder | null>;
    /** record the folder the host made */
    set(folder: SessionFolder): Promise<void>;
    /** the base name for a new folder: {@link folderBaseName} over the session's creation, scrubbed title and id */
    baseName(): Promise<string>;
}

/** What a session-folder mount did, for the caller to say and log. */
export interface SessionFolderMount {
    /** the host's mount; null when none was asked for (a run a page started) */
    mount: HostMount | null;
    /** the session's folder this mount serves as `/files`; null when the mount carries none */
    folder: SessionFolder | null;
    /** made by this call: the first mount, or after `gone` */
    made?: true;
    /** the recorded folder was missing (`FolderGone`), so a new one was made */
    gone?: SessionFolder;
    /** a folder is recorded in another workspace, so this mount carries none and `/files` stays the browser copy */
    elsewhere?: SessionFolder;
    /** no folder: the host does not make them (no `hello.sessionFolders`), or the mount or the workspace is read-only */
    plain?: true;
    /** a run a page started, or whose id a page supplied: nothing was mounted, and no record read or written */
    pageStarted?: true;
}

/**
 * Mount a workspace for a session, with the session's own folder as its uploads when the host makes them. With no
 * record and a read-write mount, the folder is made (`create`), taking the next suffix on `Exists` up to
 * {@link FOLDER_SUFFIX_MAX}, and the name the host answered with is recorded. With a record in this workspace, it is
 * mounted again; `FolderGone` makes a new one. With a record in another workspace, the workspace is mounted with no
 * uploads. Every other refusal passes through.
 * @param host the host's client
 * @param hello the host's hello
 * @param a the session, the workspace's absolute path and the mode
 * @param deps the record and the name
 * @throws HostError from the host; `Exists` past the last suffix as `Exists` naming the names tried
 */
export async function mountSessionFolder(host: Pick<HostClient, "mount">, hello: Pick<HostHello, "sessionFolders"> | null | undefined, a: { session: string; workspace: string; mode: "rw" | "ro" }, deps: SessionFolderDeps): Promise<SessionFolderMount> {
    const plain = async (): Promise<HostMount> => host.mount({ session: a.session, path: a.workspace, mode: a.mode });
    if (!hostMakesSessionFolders(hello)) return { mount: await plain(), folder: null, plain: true };
    const recorded = await deps.get();
    if (recorded && recorded.root !== a.workspace) return { mount: await plain(), folder: null, elsewhere: recorded };
    if (recorded) {
        try {
            return { mount: await host.mount({ session: a.session, path: a.workspace, mode: a.mode, uploads: uploadsOf(recorded.name) }), folder: recorded };
        } catch (e) {
            // A read-only remount that would have to remake a missing `attached/` or `agent/` is `EROFS`: no folder
            // this time, the record stays, and a read-write mount remakes them.
            if (e instanceof HostError && e.code === "EROFS" && a.mode === "ro") return { mount: await plain(), folder: null, plain: true };
            if (!(e instanceof HostError && e.code === "FolderGone")) throw e;
            // A read-only mount cannot make the new one (`EROFS`): mount with no folder, and the record stays, so a
            // later read-write mount makes it.
            if (a.mode === "ro") return { mount: await plain(), folder: null, gone: recorded, plain: true };
            return { ...(await create(host, a, deps)), gone: recorded };
        }
    }
    if (a.mode === "ro") return { mount: await plain(), folder: null, plain: true };
    return create(host, a, deps);
}

/** `window-ml-files/<name>`, the form `mount`'s `uploads` takes. */
const uploadsOf = (name: string): string => `${SESSIONS_DIR}/${name}`;

/** Make the folder under the first free name and record the one the host answered with. */
async function create(host: Pick<HostClient, "mount">, a: { session: string; workspace: string; mode: "rw" | "ro" }, deps: SessionFolderDeps): Promise<SessionFolderMount> {
    const base = await deps.baseName();
    for (let n = 1; n <= FOLDER_SUFFIX_MAX; n++) {
        const name = n === 1 ? base : `${base}-${n}`;
        let mount: HostMount;
        try { mount = await host.mount({ session: a.session, path: a.workspace, mode: a.mode, uploads: uploadsOf(name), create: true }); }
        catch (e) {
            if (e instanceof HostError && e.code === "Exists") continue;
            // A workspace the host holds read-only has no session folder: `/files` stays the browser copy there, and
            // nothing is recorded, so a later read-write mount makes one.
            if (e instanceof HostError && e.code === "EROFS") return { mount: await host.mount({ session: a.session, path: a.workspace, mode: a.mode }), folder: null, plain: true };
            throw e;
        }
        // The host's answer, never the name tried: what is recorded is the folder that was made.
        const made = typeof mount.uploads === "string" && mount.uploads.startsWith(`${SESSIONS_DIR}/`) ? mount.uploads.slice(SESSIONS_DIR.length + 1) : name;
        const folder = { root: a.workspace, name: made };
        await deps.set(folder);
        return { mount, folder, made: true };
    }
    throw new HostError("Exists", `No free folder name for this session under ${a.workspace}/${SESSIONS_DIR} (tried ${base} to ${base}-${FOLDER_SUFFIX_MAX}).`);
}

/** What a session's folder is recorded in and said through, as the worker binds it (sw-session-folder.ts). */
export interface SessionFolderWorld {
    /** the saved-session store: its row's folder, and whether it took one (false: not saved there) */
    store: { folder(hash: string): Promise<SessionFolder | null>; setFolder(hash: string, f: SessionFolder): Promise<boolean> } | null;
    /** where an unsaved session's folder is kept (`chrome.storage.session`) */
    kept: { get(key: string): Promise<unknown>; set(key: string, v: SessionFolder): Promise<void>; remove(key: string): Promise<void> };
    /** the session's title and creation, from the index */
    session(hash: string): { title?: string; createdTs?: number } | undefined;
    /** whether the registry scrub cuts anything from a text (true, too, when it cannot say) */
    scrubCuts(text: string): Promise<boolean>;
    /** one line in the session's step list */
    note(hash: string, text: string): void;
    /** one run-log record */
    log(hash: string, kind: "folder-made" | "folder-gone", path: string): void;
    now(): number;
}

/** The storage key of an unsaved session's folder. */
export const FOLDER_KEY = (hash: string): string => `ml_session_folder:${hash}`;

/** A stored folder, or null for anything else. */
function folderOf(v: unknown): SessionFolder | null {
    const f = v as Partial<SessionFolder> | null | undefined;
    return f && typeof f.root === "string" && typeof f.name === "string" && f.root && f.name ? { root: f.root, name: f.name } : null;
}

/**
 * A session's folder as the worker keeps it. A saved session's record is its row; an unsaved one's is kept in session
 * storage, so it outlives the worker and dies with the browser. The row wins, and takes the kept value once the session
 * is saved. The text a person reads names paths raw: the worker does not know the host's home.
 * @param w the store, the storage and the rest
 */
export function sessionFolders(w: SessionFolderWorld) {
    /** Sessions told this life that their folder is in another workspace, so the note is said once. */
    const toldElsewhere = new Set<string>(); // state: cache — a second note after an eviction is the cost

    async function get(hash: string): Promise<SessionFolder | null> {
        const row = await w.store?.folder(hash);
        if (row) return row;
        let kept: SessionFolder | null = null;
        try { kept = folderOf(await w.kept.get(FOLDER_KEY(hash))); } catch { /* none kept */ }
        if (kept && await w.store?.setFolder(hash, kept)) {
            try { await w.kept.remove(FOLDER_KEY(hash)); } catch { /* the row wins either way */ }
        }
        return kept;
    }

    async function set(hash: string, f: SessionFolder): Promise<void> {
        if (await w.store?.setFolder(hash, f)) return;
        await w.kept.set(FOLDER_KEY(hash), f);
    }

    async function baseName(hash: string): Promise<string> {
        const s = w.session(hash);
        const title = s?.title ?? "";
        // A scrub that cannot say is a cut: the slug is left out rather than risk a registered value in a path.
        const cut = title ? await w.scrubCuts(title).catch(() => true) : true;
        const slug = title && !cut ? folderSlug(title) : "";
        return folderBaseName(s?.createdTs ?? w.now(), slug, hash);
    }

    return {
        /** the session's recorded folder, or null */
        get,
        /**
         * Mount a workspace for a session with its own folder as `/files` ({@link mountSessionFolder}), saying a folder
         * that was gone and a folder in another workspace as one line each on the session, and a folder made or gone as
         * a run-log record with the raw path.
         * @param host the host's client
         * @param hello the host's hello
         * @param a the session, the workspace's absolute path, the mode, and who started the run: the worker's own fact
         *  (sw-runs.ts `runStartedBy`), never anything a page sent
         */
        async mount(host: Pick<HostClient, "mount">, hello: Pick<HostHello, "sessionFolders"> | null | undefined, a: { session: string; workspace: string; mode: "rw" | "ro"; startedBy: "person" | "page" }): Promise<SessionFolderMount> {
            // The record is keyed by the session id, and a page can name an id: a run a page started gets nothing of a
            // folder, and the host is not asked. Anything but "person" counts as a page.
            if (a.startedBy !== "person") return { mount: null, folder: null, pageStarted: true };
            const hash = a.session;
            const r = await mountSessionFolder(host, hello, a, { get: () => get(hash), set: (f) => set(hash, f), baseName: () => baseName(hash) });
            const at = (f: SessionFolder): string => `${f.root}/${SESSIONS_DIR}/${f.name}`;
            if (r.gone) {
                w.log(hash, "folder-gone", at(r.gone));
                w.note(hash, `This session's folder ${r.gone.name} is gone from ${r.gone.root}/${SESSIONS_DIR}; ${r.folder ? "a new one was made." : "a new one is made at the next read-write mount."}`);
            }
            if (r.made && r.folder) w.log(hash, "folder-made", at(r.folder));
            if (r.elsewhere && !toldElsewhere.has(hash)) {
                toldElsewhere.add(hash);
                w.note(hash, `This session's folder is ${at(r.elsewhere)}; in ${a.workspace}, /files is the browser copy, not a folder on disk.`);
            }
            return r;
        },
    };
}
