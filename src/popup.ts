// Settings popup: reads/writes the extension config (chrome.storage.sync), the
// model picker, Save & Test, VRAM readout, and the theme. Talks to background.ts
// via chrome.runtime for privileged work.
import type { MlConfig, Theme } from "./contract/contract-config";
import type { LoadedModel } from "./contract/contract-server";
import { formatBytes } from "./resource/resource-model";
import { DEFAULT_CONFIG, fmtCtx } from "./contract/contract-config";
import { generatesText } from "./contract/contract-server";
import { browserInfo, extensionDetailsUrl } from "./util";   // browser-correct internal scheme + details-page URL
import { originOf, type SiteDecision, type SiteEdit, type SiteLevels } from "./site-access";
import { requestAge, type WaitingRequest, type RequestDecision } from "./site-requests";

// The popup is a QUICK LAUNCHER: connection (the bare minimum to work) + the two
// always-handy toggles (theme, debug panel). Everything else — OCR/utility/grounding/
// model-filter/auto-approve — lives in the workbench Settings. All fields here are
// text/select inputs read via .value; there are no number/checkbox fields anymore.
const FIELDS: (keyof MlConfig)[] = ["chatUrl", "apiKey", "model", "apiFormat", "defaultModelVision", "theme", "debugMode"];

// Every referenced element is an <input>/<select> (or close enough for the props
// we touch: value/checked/textContent/className/style/replaceChildren).
const $ = (id: string) => document.getElementById(id) as HTMLInputElement;
const statusEl = () => $("status");

// --- theme: light/dark/auto → a data-theme attribute the CSS variables key on ---
const themeMedia = window.matchMedia("(prefers-color-scheme: dark)");
const resolveTheme = (pref: Theme): "dark" | "light" =>
    (pref === "light" || pref === "dark") ? pref : (themeMedia.matches ? "dark" : "light");
const applyTheme = (pref: Theme) => { document.documentElement.dataset.theme = resolveTheme(pref); };
// Re-resolve on OS change while in "auto".
themeMedia.addEventListener("change", () => {
    if (($("theme").value || "auto") === "auto") applyTheme("auto");
});

function setStatus(text: string, kind?: string) {
    statusEl().textContent = text;
    statusEl().className = kind || "";
}

function readForm(): Record<string, string> {
    const config: Record<string, string> = {};
    for (const field of FIELDS) config[field] = $(field).value.trim();
    return config;
}

async function loadForm() {
    const config = await chrome.storage.sync.get(DEFAULT_CONFIG) as MlConfig;
    for (const field of FIELDS) $(field).value = config[field] as string;
    // Agent-HUD prefs (siblings of the debug panel) — mirrored from Settings → Appearance.
    $("agentHud").value = config.agentHud;
    $("cardCorner").value = config.cardCorner;
    $("agentHudInDevtools").checked = !!config.agentHudInDevtools;
    applyTheme(config.theme);
    // Connection block: expanded (and flagged) when unconfigured — it's the first thing
    // to do; collapsed once a URL is set.
    (document.getElementById("conn") as HTMLDetailsElement).open = !config.chatUrl.trim();
    // The settings live behind the header's gear; with no connection yet there is nothing else to do, so show them.
    if (!config.chatUrl.trim()) showConfig(true);
    updateConnSummary();
}

/** Show or hide the settings (connection, permissions, appearance) behind the header's gear. */
function showConfig(on: boolean) {
    document.getElementById("config")!.hidden = !on;
    $("openConfig").setAttribute("aria-expanded", String(on));
}

// The <summary> of the connection block reflects its state: a call-to-action when unset,
// a green host readout once configured (so a glance tells you it's wired up).
function updateConnSummary() {
    const url = $("chatUrl").value.trim();
    const el = document.getElementById("connStatus")!;
    // The gear says so too while the settings are hidden: there is something there still to do.
    document.getElementById("configPending")!.hidden = !!url;
    if (!url) { el.innerHTML = `<span class="todo">① Set up your connection</span>`; return; }
    let host = url;
    try { host = new URL(url).host || url; } catch { /* keep the raw string */ }
    el.textContent = "Connection ";
    const ok = document.createElement("span");
    ok.className = "ok"; ok.textContent = `✓ ${host}`;
    el.append(ok);
}

async function save() {
    await chrome.storage.sync.set(readForm());
    setStatus("Saved.", "ok");
}

// Model-list fetching lives in background.ts (listAvailableModels); the
// current form values are passed as overrides so Load works before saving.
function loadModels() {
    const { chatUrl, apiKey } = readForm();
    setStatus("Loading models…", "busy");

    chrome.runtime.sendMessage(
        // `kinds: true` also reports capabilities so EMBEDDING models stay out of the chat picker — they
        // appear in the list as soon as they are pulled, and choosing one fails at request time with
        // nothing to explain why.
        { type: "LIST_MODELS", payload: { chatUrl, apiKey, kinds: true } },
        (response: any) => {
            if (chrome.runtime.lastError) {
                setStatus(`Failed to load models: ${chrome.runtime.lastError.message}`, "err");
                return;
            }
            if (response && response.error) {
                setStatus(`Failed to load models: ${response.error}`, "err");
                return;
            }

            // Requires `completion` rather than excluding `embedding`: an embedding model can advertise
            // other capabilities too (qwen3-embedding reports tools + thinking). Unknown passes, so a model
            // we could not interrogate is never hidden.
            const kinds: Record<string, string[] | null> = response.kinds || {};
            const models: string[] = (response.data as string[]).filter(m => generatesText(kinds[m] ?? null));
            const list = $("modelList");
            list.replaceChildren(...models.map(id => {
                const opt = document.createElement("option");
                opt.value = id;
                return opt;
            }));

            if (!$("model").value) $("model").value = models[0];
            setStatus(`${models.length} model(s) loaded — pick one in the Model field.`, "ok");
        }
    );
}

// Reflect config changes made while the popup is open (e.g. ml.setModel()).
chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    for (const field of FIELDS) {
        if (changes[field] && changes[field].newValue !== undefined) {
            $(field).value = changes[field].newValue as string;
            if (field === "apiKey") showApiKey(false);   // a key changed elsewhere is hidden again, as SecretInput does
        }
    }
    if (changes.theme && changes.theme.newValue !== undefined) applyTheme(changes.theme.newValue as Theme);
    if (changes.chatUrl && changes.chatUrl.newValue !== undefined) updateConnSummary();
});

async function saveAndTest() {
    await chrome.storage.sync.set(readForm());
    setStatus("Saved. Testing chat endpoint…", "busy");

    chrome.runtime.sendMessage(
        { type: "FETCH_LLM", payload: { messages: [{ role: "user", content: "Reply with exactly: OK" }] } },
        (response: any) => {
            if (chrome.runtime.lastError) {
                setStatus(`Test failed: ${chrome.runtime.lastError.message}`, "err");
            } else if (response && response.error) {
                setStatus(`Test failed: ${response.error}`, "err");
            } else {
                setStatus(`Test OK — extracted response:\n${response.data}`, "ok");
            }
        }
    );
}

async function freeVram() {
    await chrome.storage.sync.set(readForm());
    setStatus("Unloading models…", "busy");

    chrome.runtime.sendMessage({ type: "OLLAMA_UNLOAD", payload: {} }, async (response: any) => {
        if (chrome.runtime.lastError) {
            setStatus(`Unload failed: ${chrome.runtime.lastError.message}`, "err");
        } else if (response && response.error) {
            setStatus(`Unload failed: ${response.error}`, "err");
        } else if (!response.data.length) {
            setStatus("Nothing was loaded.", "ok");
        } else {
            setStatus(`Unloaded: ${response.data.join(", ")}`, "ok");
        }
        // Eviction is async on the server: right after the unload returns,
        // /api/ps often still lists the model. Poll a few times until VRAM
        // actually drops (or we give up) so the readout reflects reality.
        let models = await refreshVram();
        for (let i = 0; i < 4 && models && models.length; i++) {
            await new Promise(r => setTimeout(r, 500));
            models = await refreshVram();
        }
    });
}

// The panic button: abort every in-flight background agent run and purge any persisted snapshot, so a
// runaway with no visible surface (e.g. a resumed run whose card never mounted) can always be killed.
function stopAllRuns() {
    setStatus("Stopping agent runs…", "busy");
    chrome.runtime.sendMessage({ type: "CANCEL_ALL_RUNS" }, (response: any) => {
        if (chrome.runtime.lastError) { setStatus(`Failed: ${chrome.runtime.lastError.message}`, "err"); return; }
        const n = (response && response.data && response.data.cancelled) || 0;
        setStatus(n ? `Stopped ${n} agent run${n === 1 ? "" : "s"}.` : "No agent runs were active.", "ok");
    });
}

// ---- Google Sheets host access (python_exec `sheet`) ----
// The background CSV fetch needs docs.google.com host permission, which "On click" site
// access withholds (activeTab covers content scripts, not the SW fetch). Request it — plus
// the hosts the export can redirect to (login / large-file viewer) — in one click, from the
// user gesture. These are all within the manifest's <all_urls>, so request() can re-grant them.
const SHEETS_ORIGINS = ["https://docs.google.com/*", "https://accounts.google.com/*", "https://*.googleusercontent.com/*"];

function reflectSheetsAccess(granted: boolean) {
    const btn = $("sheetsAccess"), hint = document.getElementById("sheetsHint")!;
    // Summary reflects state at a glance (green ✓ when all granted, like the connection block);
    // the block collapses when everything's granted and opens when a grant is still needed.
    const status = document.getElementById("permsStatus")!;
    const perms = document.getElementById("perms") as HTMLDetailsElement;
    status.textContent = "Permissions ";
    const tag = document.createElement("span");
    tag.className = granted ? "ok" : "todo";
    tag.textContent = granted ? "✓ Google Sheets" : "Google Sheets access off";
    status.append(tag);
    perms.open = !granted;
    if (granted) {
        btn.textContent = "Enabled ✓"; (btn as unknown as HTMLButtonElement).disabled = true;
        hint.innerHTML = `<span class="ok">Google Sheets access granted.</span>`;
    } else {
        btn.textContent = "Enable"; (btn as unknown as HTMLButtonElement).disabled = false;
        hint.innerHTML = `Lets <code>python_exec</code> load a Google Sheet (the <code>sheet</code> arg) as a pandas DataFrame — needs host access to docs.google.com.`;
    }
}

async function refreshSheetsAccess() {
    try { reflectSheetsAccess(await chrome.permissions.contains({ origins: SHEETS_ORIGINS })); }
    catch { document.getElementById("sheetsSection")?.remove(); /* API missing → hide it */ }
}

async function enableSheetsAccess() {
    try {
        const granted = await chrome.permissions.request({ origins: SHEETS_ORIGINS });
        reflectSheetsAccess(granted);
        setStatus(granted ? "Google Sheets access granted." : "Access not granted — you can also allow it via the browser's Extensions manager (Site access → On all sites).", granted ? "ok" : "err");
    } catch (e: any) {
        setStatus(`Couldn't request access: ${e?.message || e}. Allow it manually: Extensions manager → this extension → Site access → On all sites.`, "err");
    }
}

// ---- Incognito access (private rendered fetch) ----
// A `rendered: true` fetch without credentials renders in an INCOGNITO tab (no session). That needs the
// extension's "Allow in Incognito" toggle, which — unlike host permissions — CANNOT be requested via any API
// (it's a user-only setting). So all we can do is DEEP-LINK to the browser's extension-details page where the
// switch lives, using the browser-correct internal scheme (chrome:// on Chrome, brave:///edge:// on forks —
// the wrong scheme is a dead link).
const extensionsDetailsUrl = (): string => {
    try { return extensionDetailsUrl(browserInfo(), chrome.runtime.id); } catch { return `chrome://extensions/?id=${chrome.runtime.id}`; }
};
function reflectIncognitoAccess(allowed: boolean) {
    const btn = $("incognitoAccess") as unknown as HTMLButtonElement, hint = document.getElementById("incognitoHint")!;
    if (allowed) {
        btn.textContent = "Enabled ✓"; btn.disabled = true;
        hint.innerHTML = `<span class="ok">Incognito access on — a private (no-session) <code>rendered</code> fetch works.</span>`;
    } else {
        btn.textContent = "Open settings"; btn.disabled = false;
        hint.innerHTML = `Lets a <code>rendered:true</code> fetch load a page's JS PRIVATELY (incognito, no session). The browser only lets YOU turn this on — click to open the settings page, then flip “Allow in Incognito”.`;
    }
}
async function refreshIncognitoAccess() {
    try {
        // isAllowedIncognitoAccess is callback-style; wrap it so a missing API (very old builds) hides the row.
        if (!chrome.extension?.isAllowedIncognitoAccess) throw new Error("no incognito API");
        chrome.extension.isAllowedIncognitoAccess((a: boolean) => reflectIncognitoAccess(!!a));
    } catch { document.getElementById("incognitoSection")?.remove(); }
}
async function openIncognitoSettings() {
    try { await chrome.tabs.create({ url: extensionsDetailsUrl() }); window.close(); }
    catch (e: any) { setStatus(`Couldn't open the extensions page (${e?.message || e}). Open ${extensionsDetailsUrl()} manually and turn on “Allow in Incognito”.`, "err"); }
}

// ---- per-site host access (agent fetch_url) ----
// The background's fetch_url reads a URL via the SW fetch, which "On click" site access WITHHOLDS for
// third-party hosts. The approval card grants a host in-gesture when you approve a fetch to a new site; this
// block is the MANAGEMENT view — see which sites are granted and revoke any. Excludes <all_urls> (the
// manifest-wide grant that "On all sites" gives — shown as a single note, not a removable chip).
function hostPatternFrom(input: string): string | null {
    const d = normDomain(input);
    return d ? `https://${d}/*` : null;
}
function hostLabelOf(origin: string): string {
    return origin.replace(/^https?:\/\//, "").replace(/\/\*?$/, "");
}
function renderHostList(origins: string[]) {
    const list = document.getElementById("hostList");
    if (!list) return;
    list.replaceChildren();
    if (origins.includes("<all_urls>")) {
        const e = document.createElement("div"); e.className = "hint";
        e.innerHTML = `Access to <b>all sites</b> is granted (browser Site access → “On all sites”), so every fetch is allowed.`;
        list.append(e); return;
    }
    const hosts = origins.filter(o => o !== "<all_urls>");
    if (!hosts.length) {
        const e = document.createElement("div"); e.className = "hint";
        e.textContent = "No sites granted yet — the agent asks the first time it fetches each new one.";
        list.append(e); return;
    }
    for (const origin of hosts) {
        const chip = document.createElement("span"); chip.className = "perm-chip";
        const host = document.createElement("span"); host.className = "perm-host"; host.textContent = hostLabelOf(origin);
        const x = document.createElement("button"); x.className = "perm-x"; x.textContent = "✕"; x.title = `Revoke ${hostLabelOf(origin)}`;
        x.addEventListener("click", async () => { try { await chrome.permissions.remove({ origins: [origin] }); } catch { /* ignore */ } refreshHostAccess(); });
        chip.append(host, x); list.append(chip);
    }
}
async function refreshHostAccess() {
    try {
        const all = await chrome.permissions.getAll();
        renderHostList((all.origins || []).filter(o => !SHEETS_ORIGINS.includes(o)));   // Sheets has its own row above
    } catch { document.getElementById("hostSep")?.remove(); document.getElementById("hostLabel")?.remove(); document.getElementById("hostList")?.remove(); }
}
async function addHost() {
    const input = $("hostDomain");
    const pat = hostPatternFrom(input.value);
    if (!pat) { setStatus("Enter a valid hostname, e.g. raw.githubusercontent.com", "err"); return; }
    try {
        const granted = await chrome.permissions.request({ origins: [pat] });
        setStatus(granted ? `Granted ${hostLabelOf(pat)}.` : "Not granted.", granted ? "ok" : "err");
        if (granted) input.value = "";
        refreshHostAccess();
    } catch (e: any) { setStatus(`Couldn't request access: ${e?.message || e}.`, "err"); }
}

// A typed host for the host-access grant: normalised to a bare hostname (strip scheme, path and port), or null.
function normDomain(input: string): string | null {
    let s = input.trim().toLowerCase();
    if (!s) return null;
    try { if (/^[a-z]+:\/\//.test(s)) s = new URL(s).hostname; } catch { /* bare host */ }
    s = s.replace(/^\/+/, "").split("/")[0].split(/[?#:]/)[0];
    return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(s) ? s : null;
}

// Renders per-model VRAM usage from Ollama's /api/ps (used only — Ollama's API
// doesn't report total GPU capacity, so there's no denominator to show).
function renderVram(models: LoadedModel[]) {
    if (!models.length) {
        $("vram").textContent = "Nothing loaded.";
        return;
    }
    // Exact bytes through the one formatter — the sidebar and the popup must not show the same box on two
    // different rulers (and GPU memory is BINARY: a 96GB card is 94.97 GiB, not 101.97 GB).
    const usedBytes = models.reduce((sum, m) => sum + (m.vramBytes ?? 0), 0);
    // Show the loaded context too — Ollama preallocates KV cache for the whole window,
    // so it's a big part of why a model costs what it costs.
    const list = models.map(m => `• ${m.model}${m.contextLength ? ` (${fmtCtx(m.contextLength)} ctx)` : ""} — ${formatBytes(m.vramBytes)}`).join("\n");
    $("vram").textContent = `${formatBytes(usedBytes)} in use\n${list}`;
}

// Resolves to the loaded-model list (so callers can poll after an unload), or
// null when there's no Ollama backend to report on.
function refreshVram(): Promise<LoadedModel[] | null> {
    return new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: "OLLAMA_PS", payload: {} }, (response: any) => {
            // No Ollama backend (e.g. a cloud-only setup) — hide the section
            // entirely rather than showing an error for something that doesn't apply.
            if (chrome.runtime.lastError || (response && response.error)) {
                $("vramSection").style.display = "none";
                resolve(null);
                return;
            }
            $("vramSection").style.display = "block";
            const models: LoadedModel[] = response.data || [];
            renderVram(models);
            resolve(models);
        });
    });
}

// Theme + debug panel are one-glance toggles → persist immediately on change (no Save
// needed). The connection fields still gather under Save / Save & Test.
$("theme").addEventListener("change", () => { applyTheme($("theme").value as Theme); chrome.storage.sync.set({ theme: $("theme").value }); });
$("debugMode").addEventListener("change", () => chrome.storage.sync.set({ debugMode: $("debugMode").value }));
$("agentHud").addEventListener("change", () => chrome.storage.sync.set({ agentHud: $("agentHud").value }));
$("cardCorner").addEventListener("change", () => chrome.storage.sync.set({ cardCorner: $("cardCorner").value }));
$("agentHudInDevtools").addEventListener("change", () => chrome.storage.sync.set({ agentHudInDevtools: $("agentHudInDevtools").checked }));
$("chatUrl").addEventListener("input", updateConnSummary);
// The API key's eye (SecretInput's, secret-input.tsx): shows or hides what is typed; the two glyphs are Heroicons eye / eye-slash.
const EYE_PATHS = {
    show: ["M2.036 12.322a1.012 1.012 0 0 1 0-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.963-7.178Z", "M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z"],
    hide: ["M3.98 8.223A10.477 10.477 0 0 0 2.036 11.68a1.012 1.012 0 0 0 0 .639C3.423 16.49 7.36 19.5 12 19.5c.993 0 1.953-.138 2.863-.395M6.228 6.228A10.451 10.451 0 0 1 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639a10.522 10.522 0 0 1-4.293 5.774M6.228 6.228 3 3m3.228 3.228 3.65 3.65m7.894 7.894L21 21m-3.228-3.228-3.65-3.65m0 0a3 3 0 1 0-4.243-4.243m4.243 4.243L9.88 9.88"],
};
/** Show the API key as text, or hide it again, and draw the eye to match. */
function showApiKey(shown: boolean): void {
    $("apiKey").type = shown ? "text" : "password";
    const eye = $("apiKeyEye");
    eye.setAttribute("aria-pressed", String(shown));
    eye.setAttribute("aria-label", `${shown ? "Hide" : "Show"} what is typed`);
    const svg = eye.querySelector("svg")!;
    svg.replaceChildren(...EYE_PATHS[shown ? "hide" : "show"].map((d) => {
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("d", d);
        return path;
    }));
}
$("apiKeyEye").addEventListener("click", () => showApiKey($("apiKey").type === "password"));
$("save").addEventListener("click", save);
$("unload").addEventListener("click", freeVram);
$("stopAllRuns").addEventListener("click", stopAllRuns);
$("openConfig").addEventListener("click", () => showConfig($("openConfig").getAttribute("aria-expanded") !== "true"));
/** Open the chat page, or focus it where it is already open (the worker does it: OPEN_CHAT_PAGE, sw-open-chat.ts);
 *  `address` (`settings/extension/backup`) names a view to show there. */
function openChat(address = ""): void {
    try {
        chrome.runtime.sendMessage({ type: "OPEN_CHAT_PAGE", payload: { address } }, (resp: { data?: boolean } | undefined) => {
            if (!chrome.runtime.lastError && resp?.data) window.close();
        });
    } catch { /* no runtime channel; the popup stays open so the click can be repeated */ }
}
$("openChat").addEventListener("click", () => openChat());
// The extension's own page in the browser (pin, disable, incognito): the link a right-click on the toolbar icon gives, one click
// from the popup. Its address is the browser's own scheme (`brave://`, `edge://`), the one "Allow in Incognito" already opens.
$("openExtensions").addEventListener("click", async () => {
    try { await chrome.tabs.create({ url: extensionsDetailsUrl() }); window.close(); }
    catch (e: any) { setStatus(`Couldn't open the extensions page (${e?.message || e}). Open ${extensionsDetailsUrl()} yourself.`, "err"); }
});
// Backup and restore live in the chat page's Settings → Extension: a popup closes the moment a file chooser takes focus.
$("openBackup").addEventListener("click", () => openChat("settings/extension/backup"));
$("test").addEventListener("click", saveAndTest);
$("refreshVram").addEventListener("click", refreshVram);
$("sheetsAccess").addEventListener("click", enableSheetsAccess);
$("incognitoAccess").addEventListener("click", openIncognitoSettings);
$("hostAdd").addEventListener("click", addHost);
$("hostDomain").addEventListener("keydown", (e) => { if ((e as KeyboardEvent).key === "Enter") { e.preventDefault(); addHost(); } });

// --- this site: may the current tab's page use window.ml? (docs/spec/SITE_ACCESS.md) --------------------------
// The current tab's origin only; the full list is in DevTools Settings. Edits go through the worker (SITE_ACCESS), which
// is what the router's gate reads on every message, so a change applies to the page's next call with no reload.
const SITE_STATE: Record<SiteDecision, string> = {
    always: "is allowed to use window.ml.",
    session: "is allowed to use window.ml until the browser restarts.",
    denied: "is denied: its calls are refused.",
    unknown: "is not allowed to use window.ml. Its calls are refused.",
};
/** The agents line under the site's state, by its agent level. */
const AGENTS_LINE: Record<SiteLevels["agents"], string> = {
    off: "Agents: it may not start agents.",
    ask: "Agents: it may start agents, and each start asks you.",
    always: "Agents: it starts agents without asking.",
    denied: "Agents: denied. It cannot ask again.",
};
/** The agents buttons, by agent level: each sets the level it names (SITE_ACCESS_SLICE3.md 1.3). */
const AGENT_BUTTONS: Record<SiteLevels["agents"], { label: string; level: SiteLevels["agents"] }[]> = {
    off: [{ label: "Let it start agents", level: "ask" }],
    ask: [{ label: "Always allow agents", level: "always" }, { label: "No agents", level: "off" }],
    always: [{ label: "Ask each time", level: "ask" }, { label: "No agents", level: "off" }],
    denied: [{ label: "Stop denying", level: "off" }],
};
let siteOrigin: string | null = null;
let siteTabId: number | null = null;   // state: ui (the tab the popup opened over, for its waiting start asks)
let siteNow: SiteDecision | null = null;   // what the lists said last, which decides what "Revoke" undoes
let sitePresenceNow: string | null = null;   // state: ui (full | ask | hidden, as the worker said last)
let siteMarkedNow = false;   // state: ui (whether the person marked this origin visible, as opposed to "Let sites ask for access" doing it)
let siteLevelsNow: SiteLevels | null = null;   // state: ui (what the worker said last about this tab's site)
function siteAccess(payload: { origin?: string; edit?: SiteEdit }): Promise<SiteDecision | null> {
    return new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: "SITE_ACCESS", payload }, (res: { data?: { decision?: SiteDecision; implied?: boolean; levels?: SiteLevels; presence?: string; lists?: { visible?: string[] } } } | undefined) => {
            void chrome.runtime.lastError;
            sitePresenceNow = res?.data?.presence ?? null;
            siteMarkedNow = !!payload.origin && (res?.data?.lists?.visible ?? []).includes(payload.origin);
            siteLevelsNow = res?.data?.levels ?? null;
            resolve(res?.data?.decision ?? null);
        });
    });
}
function renderSite(decision: SiteDecision | null) {
    siteNow = decision;
    if (!siteOrigin || !decision) { $("siteAccess").hidden = true; return; }
    $("siteAccess").hidden = false;
    $("siteOrigin").textContent = siteOrigin;   // the origin as the browser reports it, never a title the page set
    const self = siteLevelsNow?.selfApprove === true;
    const asking = decision === "unknown" && sitePresenceNow === "ask";
    $("siteState").textContent = self
        ? "is allowed, and approves its own actions (DevTools Settings → Permissions)."
        : asking ? "can see window.ml and ask for access, but cannot use it." : SITE_STATE[decision];
    // Presence (docs/spec/SITE_PRESENCE.md), for an origin that is neither allowed nor denied only. A site that asks
    // because "Let sites ask for access" is on is not marked, so there is nothing for Hide to undo.
    $("siteLetAsk").hidden = decision !== "unknown" || asking;
    $("siteHide").hidden = !asking || !siteMarkedNow;
    const allowed = decision === "always" || decision === "session";
    // The agent level, only while the site may use window.ml at all.
    const agents = $("siteAgents");
    agents.hidden = !allowed || !siteLevelsNow;
    agents.textContent = !siteLevelsNow ? "" : self
        ? "Agents: it approves its own actions (DevTools Settings → Permissions)."
        : AGENTS_LINE[siteLevelsNow.agents];
    // Its buttons, by level; none while the site approves its own actions (that is set in DevTools Settings only).
    const buttons = $("siteAgentButtons");
    const level = siteLevelsNow?.agents;
    buttons.hidden = agents.hidden || self || !level;
    buttons.replaceChildren(...(buttons.hidden || !level ? [] : AGENT_BUTTONS[level].map(({ label, level: to }) => {
        const b = document.createElement("button");
        b.textContent = label;
        b.addEventListener("click", () => editSite((origin) => ({ op: "agents", origin, level: to })));
        return b;
    })));
    $("siteAllowSession").hidden = decision === "session";
    $("siteAllowAlways").hidden = decision === "always";
    $("siteDeny").hidden = decision === "denied";
    // Revoke takes every grant away, self-approval included, so it is offered for an approval self-approval implies too.
    $("siteRevoke").hidden = !allowed && decision !== "denied";
    $("siteRevoke").textContent = decision === "denied" ? "Stop denying" : "Revoke";
}
async function loadSite() {
    try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        siteOrigin = originOf(tab?.url);
        siteTabId = tab?.id ?? null;
    } catch { siteOrigin = null; siteTabId = null; }
    renderSite(siteOrigin ? await siteAccess({ origin: siteOrigin }) : null);
    await loadWaiting();
}

// --- waiting for you: what asks the person on this tab (SITE_ACCESS_SLICE3.md 1.3) ---------------------------------
/** A start ask on this tab, as the worker lists it. */
interface WaitingAsk { requestId: string; origin: string; since: number }
/** Ask the worker for this tab's start asks, or (with `show`) to open that ask's card on the page. */
function startAsks(payload: { tabId: number; show?: string }): Promise<{ asks: WaitingAsk[]; shown?: boolean }> {
    return new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: "START_ASKS", payload }, (res: { data?: { asks?: WaitingAsk[]; shown?: boolean } } | undefined) => {
            void chrome.runtime.lastError;
            resolve({ asks: res?.data?.asks ?? [], ...(res?.data?.shown != null ? { shown: res.data.shown } : {}) });
        });
    });
}
/** Ask the worker for the sites asking for access, or (with `decision`) answer one. */
function accessRequests(payload: { origin?: string; decision?: RequestDecision } = {}): Promise<WaitingRequest[]> {
    return new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: "ACCESS_REQUESTS", payload }, (res: { data?: { requests?: WaitingRequest[] } } | undefined) => {
            void chrome.runtime.lastError;
            resolve(res?.data?.requests ?? []);
        });
    });
}
let waitingAsks: WaitingAsk[] = [];   // state: ui (what the block drew last)
let waitingRequests: WaitingRequest[] = [];   // state: ui
/** A button with its label and tooltip. */
function button(label: string, title: string | null, onClick: () => void): HTMLButtonElement {
    const b = document.createElement("button");
    b.textContent = label;
    if (title) b.title = title;
    b.addEventListener("click", onClick);
    return b;
}
/** Answer a request, then redraw the block and the site's state (an answer may have changed the site's levels). */
async function decide(origin: string, decision: RequestDecision): Promise<void> {
    waitingRequests = await accessRequests({ origin, decision });
    renderWaiting();
    if (siteOrigin) renderSite(await siteAccess({ origin: siteOrigin }));
}
/** One site asking for access (SITE_ACCESS_SLICE3.md 1.3): the origin as the browser reported it, never a title the
 *  page set; its reason only as a quote of its own words. */
function requestRow(r: WaitingRequest): HTMLElement {
    const row = document.createElement("div");
    row.className = "req-row";
    const line = document.createElement("div");
    line.className = "hint";
    const origin = document.createElement("code");
    origin.textContent = r.origin;
    const allowed = r.kind === "access" && r.allowed === true;
    if (r.kind === "selfApprove") line.append(origin, " asks to approve its own actions.");
    else line.append(origin, r.agents ? " asks to use window.ml and to start agents." : " asks to use window.ml.");
    row.append(line);
    if (r.reason) {
        const says = document.createElement("div");
        says.className = "site-says";
        says.textContent = `The site says: “${r.reason}”`;   // textContent: the site's words never become markup
        row.append(says);
    }
    let agentsBox: HTMLInputElement | null = null;
    if (r.kind === "access" && r.agents && !allowed) {
        const label = document.createElement("label");
        label.className = "req-check";
        agentsBox = document.createElement("input");
        agentsBox.type = "checkbox";   // unticked (Q12): the most a site can ask for is never one click away
        label.append(agentsBox, " Let it start agents too. Each start asks you.");
        row.append(label);
    }
    const buttons = document.createElement("div");
    buttons.className = "row req-buttons";
    const deny = (): void => { void decide(r.origin, { kind: r.kind as "access", answer: "deny" }); };
    if (r.kind === "selfApprove") {
        buttons.append(button("Review…", null, () => openSelfApproval(r)));
    } else if (allowed) {
        // A site that may already use window.ml, asking for agents: the "This site" block's button for the level.
        buttons.append(button("Let it start agents", null, () => { void decide(r.origin, { kind: "access", answer: "agents" }); }),
            button("Deny", "Refuse it, and stop it asking. Undo in DevTools Settings → Permissions.", deny));
    } else {
        const allow = (answer: "session" | "always") => () => { void decide(r.origin, { kind: "access", answer, agents: agentsBox?.checked === true }); };
        buttons.append(button("Allow this session", "Allowed until the browser restarts", allow("session")),
            button("Always allow", null, allow("always")),
            button("Deny", "Refuse it, and stop it asking. Undo in DevTools Settings → Permissions.", deny));
    }
    const age = document.createElement("div");
    age.className = "hint req-age";
    age.textContent = requestAge(r.at);
    row.append(buttons, age);
    return row;
}
/** The self-approval confirmation (1.6): never one click from the entry, and Allow is held for a second. */
function openSelfApproval(r: WaitingRequest): void {
    const dlg = $("selfApproveDialog");
    $("selfApproveOrigin").textContent = `${r.origin} wants to approve its own actions.`;
    const says = $("selfApproveSays");
    says.hidden = !r.reason;
    says.textContent = r.reason ? `The site says: “${r.reason}”` : "";
    const allow = $("selfApproveAllow");
    allow.disabled = true;
    setTimeout(() => { allow.disabled = false; }, 1000);
    const close = (): void => { dlg.hidden = true; allow.onclick = null; $("selfApproveDeny").onclick = null; };
    allow.onclick = () => { close(); void decide(r.origin, { kind: "selfApprove", answer: "allow" }); };
    $("selfApproveDeny").onclick = () => { close(); void decide(r.origin, { kind: "selfApprove", answer: "deny" }); };
    dlg.hidden = false;
}
/** Draw the block: the sites asking for access, then this tab's start asks with Show; hidden when nothing waits. */
function renderWaiting(asks: WaitingAsk[] = waitingAsks, requests: WaitingRequest[] = waitingRequests): void {
    waitingAsks = asks; waitingRequests = requests;
    $("waiting").hidden = asks.length + requests.length + panelWaitsNow.length === 0;
    $("waitingList").replaceChildren(...requests.map(requestRow), ...panelWaitsNow.map(panelRow), ...asks.map((a) => {
        const row = document.createElement("div");
        row.className = "wait-row";
        const line = document.createElement("div");
        line.className = "hint";
        const origin = document.createElement("code");
        origin.textContent = a.origin;   // the origin the browser reported, never a title the page set
        line.append("An agent start from ", origin, " is waiting on this tab.");
        const show = document.createElement("button");
        show.textContent = "Show";
        show.title = "Open the card: on the page, or in the side panel on a site that can't use window.ml";
        show.addEventListener("click", async () => {
            if (siteTabId == null) return;
            // A hidden page's card is its side panel (SITE_PRESENCE.md step 4): opened here, inside the click, before any
            // await; it fails on a visible page, which has no panel, and the worker then shows the card on the page.
            void chrome.sidePanel?.open?.({ tabId: siteTabId }).catch(() => { /* a visible page: no panel */ });
            const r = await startAsks({ tabId: siteTabId, show: a.requestId });
            if (r.shown) window.close();   // the card is on the page now: get out of its way
            else renderWaiting(r.asks);    // answered or expired meanwhile
        });
        row.append(line, show);
        return row;
    }));
}
/** A tab whose closed side panel has something waiting, as the worker lists it. */
interface PanelWait { tabId: number; origin: string; waiting: number }
/** Ask the worker which tabs' closed side panels have something waiting. */
function panelWaitList(): Promise<PanelWait[]> {
    return new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: "PANEL_WAITS" }, (res: { data?: { tabs?: PanelWait[] } } | undefined) => {
            void chrome.runtime.lastError;
            resolve(res?.data?.tabs ?? []);
        });
    });
}
/** One "Open panel" row: the tab named by its origin, and the click that opens its side panel and brings it forward. */
function panelRow(w: PanelWait): HTMLElement {
    const row = document.createElement("div");
    row.className = "wait-row";
    const line = document.createElement("div");
    line.className = "hint";
    const origin = document.createElement("code");
    origin.textContent = w.origin;   // the origin the browser reported, never a title the page set
    line.append("window.ml is waiting for you in the side panel of ", origin, ".");
    const open = button("Open panel", "Open window.ml's side panel on that tab", () => {
        // Inside the click, before any await: the browser opens a side panel only on a gesture.
        void chrome.sidePanel?.open?.({ tabId: w.tabId }).then(() => { void chrome.tabs.update(w.tabId, { active: true }).finally(() => window.close()); }, () => { void loadWaiting(); });
    });
    row.append(line, open);
    return row;
}
let panelWaitsNow: PanelWait[] = [];   // state: ui (what the block drew last)
async function loadWaiting(): Promise<void> {
    const [asks, requests, panels] = await Promise.all([siteTabId == null ? { asks: [] } : startAsks({ tabId: siteTabId }), accessRequests(), panelWaitList()]);
    panelWaitsNow = panels;
    renderWaiting(asks.asks, requests);
}
async function editSite(edit: (origin: string) => SiteEdit) {
    if (!siteOrigin) return;
    renderSite(await siteAccess({ origin: siteOrigin, edit: edit(siteOrigin) }));
}
$("siteAllowSession").addEventListener("click", () => editSite((origin) => ({ op: "allow", origin, scope: "session" })));
$("siteAllowAlways").addEventListener("click", () => editSite((origin) => ({ op: "allow", origin, scope: "always" })));
$("siteLetAsk").addEventListener("click", () => editSite((origin) => ({ op: "visible", origin, on: true })));
$("siteHide").addEventListener("click", () => editSite((origin) => ({ op: "visible", origin, on: false })));
$("siteDeny").addEventListener("click", () => editSite((origin) => ({ op: "deny", origin })));
$("siteRevoke").addEventListener("click", () => editSite((origin) => siteNow === "denied" ? { op: "undeny", origin } : { op: "revoke", origin }));

// Populate the form, then auto-fetch the model list (no Load button — the
// datalist just fills in). refreshVram in parallel.
loadForm().then(loadModels);
refreshVram();
refreshSheetsAccess();
refreshIncognitoAccess();
refreshHostAccess();
loadSite();
