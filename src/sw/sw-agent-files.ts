// sw-agent-files.ts — the service worker's side of the files a session's runs keep under `/files/agent/`: deleting them
// with their session, and declaring them to the state inspector. The offscreen document writes them (agent-files.ts).

import { AgentFiles, type AgentOp } from "../session/agent-files";
import { recordHousekeeping } from "./sw-housekeeping";
import { defineState } from "../state-registry";

let files: AgentFiles | null = null;   // state: plumbing — a handle to the ml-agent-files database, declared as session.files
const agentFiles = (): AgentFiles => files ??= new AgentFiles();

defineState({
    id: "session.files", scope: "session", realm: "worker", audience: "human", lostOn: [],
    describe: "The files this session's runs wrote under /files/agent/ (path, kind, size), and the writes discarded before they landed (path, time). Deleted with the session; kept when it is archived.",
    read: async ({ runId }) => {
        if (!runId) return undefined;
        const [nodes, lost] = await Promise.all([agentFiles().all(runId), agentFiles().lost(runId)]);
        if (!nodes.length && !lost.length) return undefined;
        return { files: nodes.map((n) => ({ path: `agent/${n.path}`, kind: n.kind, size: n.size })), lost: lost.map((l) => ({ path: l.path, at: l.at })) };
    },
});

/**
 * Delete every file a session's runs wrote, and its discard notes: the session was deleted (by the person, or by the
 * store's eviction with nothing archived). Never at a run's end, and not when the session is archived. A failure is a
 * housekeeping record, never a thrown error: the session's delete goes on without it.
 * @param hash the session
 */
export async function forgetAgentFiles(hash: string): Promise<void> {
    try {
        const n = await agentFiles().forgetSession(hash);
        if (n) recordHousekeeping({ subsystem: "files", kind: "delete", key: hash, detail: { nodes: n } });
    } catch (e) {
        recordHousekeeping({ subsystem: "files", kind: "delete-failed", key: hash, detail: { error: String((e as Error)?.message ?? e) } });
    }
}

/**
 * TEST-ONLY: put files in a session's `/files/agent/` before its run's first model call, as if an earlier run had written
 * them, in ONE commit (one IndexedDB transaction). Reached only through `__mlStartUserRunForTest`'s `agentFiles` (the
 * SW realm, which no page and no content script reaches): the bench's secrets tasks need a file at rest there holding a
 * registered value, or a hidden `.env`, which no attachment and no console seed can place without a setup step in the
 * model's history.
 * @param session the run's session hash
 * @param files text by path, each path `agent/<relative path>`; the folders it names are made
 * @throws when a path is outside `agent/` (absolute, empty, `.`/`..` segments, or not under `agent/`), or the commit refuses
 */
export async function seedAgentFilesForTest(session: string, files: Record<string, string>): Promise<void> {
    const ops: AgentOp[] = [];
    const dirs = new Set<string>();
    for (const [given, text] of Object.entries(files)) {
        const rel = given.startsWith("agent/") ? given.slice("agent/".length) : null;
        const segs = rel?.split("/") ?? [];
        if (!rel || segs.some((s) => s === "" || s === "." || s === "..")) throw new Error(`agentFiles: ${JSON.stringify(given)} is not a path under agent/`);
        for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join("/"));
        ops.push({ op: "put", path: rel, data: new Blob([text]) });
    }
    const mkdirs: AgentOp[] = [...dirs].sort((a, b) => a.split("/").length - b.split("/").length).map((path) => ({ op: "mkdir", path }));
    await agentFiles().commit(session, [...mkdirs, ...ops]);
}
