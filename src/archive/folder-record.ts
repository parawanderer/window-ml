// folder-record.ts — a session's folder record as the archive keeps it, and the rule for whether one read back from
// outside the live store can be that session's. Pure and import-free: the phone's bundle reaches it through db.ts
// (mobile/metro.config.js watches src/archive/, not src/shell/, whose session-folder.ts makes and mounts the folder).

/** Where a session's folder is: the workspace it was made in, and its name under that workspace's `window-ml-files/`. */
export interface SessionFolder { root: string; name: string }

/** The highest suffix tried on `Exists` before the mount fails: `-2` to `-20`. */
export const FOLDER_SUFFIX_MAX = 20;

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
