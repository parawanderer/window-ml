// sitting.mjs — the pre-flight of a confirmatory sweep run in SITTINGS (spec `preflight`): before a sitting starts, what
// it will run against is read and checked against the sweep's earlier sittings, and the sitting is refused when anything
// a comparison across sittings rests on has moved. Recorded per sitting in <sweep>/sittings.jsonl, one line each.
//
// What must not move between sittings: the commit (the first sitting's; the tree clean), each model's weights (Ollama's
// digest) and its served sampling defaults (the Modelfile parameters, and Open WebUI's own per-model params when it sets
// any), and the bytes of every file the spec names (the arm texts). A sitting records them; a later sitting with a model
// an earlier one ran is compared with the earlier record. Nothing here holds the server's address.

import { createHash } from "node:crypto";
import { readFile, appendFile } from "node:fs/promises";
import path from "node:path";

/** The sittings file of a sweep. */
export const SITTINGS_FILE = "sittings.jsonl";

/**
 * What the server serves for `model`: Ollama's digest of its weights, its Modelfile parameters (`/api/show`), and the
 * params Open WebUI adds to it (`/api/models`), each null when the server does not say. Read through Open WebUI's
 * `/ollama` passthrough first, then the origin itself (Ollama directly), as lanes.mjs reads `/api/fits`.
 * @param {{ chatUrl: string, key?: string }} backend
 * @param {string} model
 */
export async function servedModel(backend, model, fetchImpl = fetch) {
    const origin = new URL(backend.chatUrl).origin;
    const headers = { "content-type": "application/json", ...(backend.key ? { authorization: `Bearer ${backend.key}` } : {}) };
    const json = async (url, init = {}) => {
        try {
            const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000), ...init });
            return res.ok ? await res.json() : null;
        } catch { return null; }   // not JSON (a SPA's HTML for an unknown route) or no answer
    };
    const short = (m) => String(m ?? "").replace(/:latest$/, "");
    let digest = null, parameters = null;
    for (const base of [`${origin}/ollama`, origin]) {
        const tags = await json(`${base}/api/tags`);
        if (!Array.isArray(tags?.models)) continue;
        digest = tags.models.find((m) => short(m.name ?? m.model) === short(model))?.digest ?? null;
        const show = await json(`${base}/api/show`, { method: "POST", body: JSON.stringify({ model }) });
        parameters = typeof show?.parameters === "string" ? show.parameters.trim() : show ? "" : null;
        break;
    }
    const models = await json(`${origin}/api/models`);
    const entry = Array.isArray(models?.data) ? models.data.find((m) => short(m.id) === short(model)) : null;
    const owuiParams = entry ? (entry.info?.params ?? {}) : null;
    return { digest, parameters, owuiParams };
}

/** The sha256 of a text. */
export const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** The sha256 of each file the spec names, by its path relative to the repository. */
export async function fileShas(root, files = []) {
    const out = {};
    for (const f of files) out[f] = createHash("sha256").update(await readFile(path.join(root, f))).digest("hex");
    return out;
}

/** Every earlier sitting of a sweep, oldest first. */
export async function readSittings(sweepDir) {
    let text = "";
    try { text = await readFile(path.join(sweepDir, SITTINGS_FILE), "utf8"); } catch { return []; }
    return text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** Append this sitting's record. */
export async function recordSitting(sweepDir, sitting) {
    await appendFile(path.join(sweepDir, SITTINGS_FILE), JSON.stringify(sitting) + "\n");
}

/**
 * Why this sitting may not start, from the sweep's earlier sittings; empty when it may. `now` is `{ commit, dirty,
 * models: { [model]: servedModel(...) }, files: { [path]: sha }, texts: { [name]: sha } }`.
 * @param {object[]} prior
 * @param {{ commit: string, dirty: boolean, models: Record<string, any>, files?: Record<string, string>, texts?: Record<string, string> }} now
 * @returns {string[]}
 */
export function sittingIssues(prior, now) {
    const out = [];
    if (now.dirty) out.push("the tree has uncommitted changes: a sitting runs a commit, nothing else");
    const first = prior[0];
    if (first && first.commit !== now.commit) out.push(`the first sitting ran commit ${first.commit}; this tree is at ${now.commit}`);
    for (const [model, s] of Object.entries(now.models)) {
        if (!s?.digest) out.push(`${model}: the server does not give its digest, so a change of weights could not be seen`);
        if (s?.parameters == null) out.push(`${model}: the server does not give its served parameters (/api/show)`);
        const before = [...prior].reverse().find((p) => p.models?.[model]);
        if (!before) continue;
        const b = before.models[model];
        if (b.digest !== s?.digest) out.push(`${model}: digest ${b.digest} in the sitting of ${before.started}, ${s?.digest} now`);
        if (b.parameters !== s?.parameters) out.push(`${model}: served parameters changed since the sitting of ${before.started}`);
        if (JSON.stringify(b.owuiParams ?? null) !== JSON.stringify(s?.owuiParams ?? null)) out.push(`${model}: Open WebUI's params changed since the sitting of ${before.started}`);
    }
    for (const kind of ["files", "texts"]) {
        for (const [f, sha] of Object.entries(first?.[kind] ?? {})) {
            if (now[kind]?.[f] !== sha) out.push(`${f}: sha256 ${sha.slice(0, 12)} in the first sitting, ${String(now[kind]?.[f] ?? "absent").slice(0, 12)} now`);
        }
    }
    return out;
}
