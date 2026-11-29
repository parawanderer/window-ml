// sw-fake-key.ts — the master key the per-session fakes in `/files` bytes are derived under, and each session's forms with their fakes, kept in worker memory (rulings 100 and 101, SECRET_HANDLES.md).

import { defineState } from "../state-registry";
import { deriveFakes, namedForms, sessionFakeKey, type FakedForm } from "../secret-fake";
import { onRegistryChanged, registryEntriesNow, registryReady } from "./sw-secret-registry";
import { SECRET_KEYS, secretFieldsNow } from "./sw-scrub";

/** The `chrome.storage.local` key the master key lives under, as 64 hex digits: never sync, never in a backup, an
 *  export or anything the model reads. Lost with the profile or the extension's storage, which turns every earlier fake
 *  into text that restores nothing. */
export const FAKE_KEY_STORAGE = "ml_fake_key";

/** The master key, read or made once. */
let master: Promise<Uint8Array> | null = null;   // state: cache — the stored key (`secrets.fake-key`), read once
/** Each session's forms with their fakes, by session hash: derived once, dropped whenever the registry or a secret
 *  setting changes, since either can add a form. At most {@link FAKES_KEPT}, the oldest dropped first. */
const bySession = new Map<string, Promise<FakedForm[]>>();   // state: cache — rebuilt from the key, the config and the registry

/** How many sessions' fakes are kept: a page-started cell's key is one too, so the map is bounded. */
const FAKES_KEPT = 64;

defineState({
    id: "secrets.fake-key", scope: "browser", realm: "worker", audience: "never", lostOn: [],
    describe: "The key the stand-ins for secrets in a session's /files bytes (RDCT…) are derived under: one per browser profile, never synced, backed up or shown. Without it a fake read earlier restores nothing when written back.",
});

/**
 * The master key: the stored one, or 32 random bytes stored now.
 * @returns the key's bytes
 */
function masterKey(): Promise<Uint8Array> {
    master ??= (async () => {
        const got = await chrome.storage.local.get(FAKE_KEY_STORAGE);
        let hex = typeof got?.[FAKE_KEY_STORAGE] === "string" ? got[FAKE_KEY_STORAGE] as string : "";
        if (!/^[0-9a-f]{64}$/.test(hex)) {
            hex = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
            await chrome.storage.local.set({ [FAKE_KEY_STORAGE]: hex });
        }
        return new Uint8Array(hex.match(/../g)!.map((h) => parseInt(h, 16)));
    })().catch((e) => { master = null; throw e; });
    return master;
}

/**
 * A session's forms with their fakes, in the stable order. Plaintext: for the offscreen document and the worker's own
 * masks only. A caller with no session (a page-started cell) passes a key of its own in a namespace no session hash
 * takes (`page:<handle>`), so its fakes are its own.
 * @param session the session's hash, or such a key
 * @returns the forms
 * @throws when the key, the config or the registry cannot be read
 */
export function sessionFakeForms(session: string): Promise<FakedForm[]> {
    let p = bySession.get(session);
    if (!p) {
        p = (async () => {
            await registryReady();
            const forms = namedForms(await secretFieldsNow(), registryEntriesNow());
            return deriveFakes(await sessionFakeKey(await masterKey(), session), forms);
        })();
        p.catch(() => bySession.delete(session));
        bySession.set(session, p);
        while (bySession.size > FAKES_KEPT) bySession.delete(bySession.keys().next().value!);
    }
    return p;
}

/** Forget every session's fakes; the next read derives them again. */
function forget(): void { bySession.clear(); }

// Guarded: a module imported outside the worker (a test, a page bundle) has no `chrome` at import.
if (typeof chrome !== "undefined") {
    onRegistryChanged(forget);
    chrome.storage?.onChanged?.addListener((changes, area) => {
        if (area === "sync" && SECRET_KEYS.some((k) => k in changes)) forget();
        if (area === "local" && FAKE_KEY_STORAGE in changes) { master = null; forget(); }
    });
}

/** Tests: forget the key and every session's fakes. */
export function _forgetFakeKeyForTest(): void { master = null; forget(); }
