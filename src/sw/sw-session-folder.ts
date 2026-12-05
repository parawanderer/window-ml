// sw-session-folder.ts — the worker's binding of a session's own folder (session-folder.ts): its record on the saved
// row or in session storage, its name from the scrubbed title, and its notes and run-log records.

// Nothing a page sends reaches here: the one caller is the worker's own mount of a workspace.

import type { HostClient, HostHello } from "../shell/host-protocol";
import { sessionFolders, type SessionFolderMount } from "../shell/session-folder";
import type { SessionFolder } from "../archive/folder-record";
import { defineState } from "../state-registry";
import { recordRunLog } from "./sw-run-log";
import { forModel } from "./sw-scrub";
import { ingestSessionEvent, sessionServer, sessionStore } from "./sw-sessions";

/** The worker's one instance. */
const folders = sessionFolders({
    store: sessionStore,
    kept: {
        get: async (key) => (await chrome.storage.session.get(key))[key],
        set: (key, v) => chrome.storage.session.set({ [key]: v }),
        remove: (key) => chrome.storage.session.remove(key),
    },
    session: (hash) => sessionServer.index.get(hash) ?? undefined,
    scrubCuts: async (text) => (await forModel(text)).changed,
    note: (hash, text) => { ingestSessionEvent({ kind: "agent-note", id: hash, ts: Date.now(), save: false, session: { hash, turn: 0 }, text }, { trusted: true, hosts: false }); },
    log: (hash, kind, path) => recordRunLog(hash, { subsystem: "session", kind, ...(kind === "folder-gone" ? { level: "warn" as const } : {}), detail: { path } }),
    now: Date.now,
});

defineState({
    id: "session.folder", scope: "session", realm: "worker", audience: "human", lostOn: ["browser-restart"],
    describe: "The session's own folder under a workspace's window-ml-files/: its name, fixed when made, and the workspace it is in. Kept on the saved session's row; an unsaved session's is kept until the browser closes, and its next mount after that makes a new folder.",
    read: ({ runId }) => (runId ? folders.get(runId) : undefined),
});

/** A session's recorded folder, or null. */
export const sessionFolder = (hash: string): Promise<SessionFolder | null> => folders.get(hash);

/**
 * Mount a workspace for a session with its own folder as `/files` (session-folder.ts `sessionFolders`). `startedBy` is
 * required, and is the worker's own fact about the run (`runStartedBy`): a run a page started, or whose id a page
 * supplied, mounts nothing and reads no record.
 */
export const mountForSession = (host: Pick<HostClient, "mount">, hello: Pick<HostHello, "sessionFolders"> | null | undefined, a: { session: string; workspace: string; mode: "rw" | "ro"; startedBy: "person" | "page" }): Promise<SessionFolderMount> => folders.mount(host, hello, a);
