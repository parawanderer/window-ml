// THE CHAT PAGE'S WEB ENTRY: a plain page with no extension, built to `dist-web/` (docs/spec/CHAT_PAGE.md §Two places).
// It opens on the fake host's demo world, because the host a phone will really use, `HubHost`, is slice 6; until then
// this build is for developing the core and testing it at phone width. The build fails if `chrome` reaches this bundle
// (scripts/build-web.mjs), which is what keeps the core portable.
import { render } from "preact";
import { installServices } from "../sidebar/services";
import { installTooltipLayer } from "../sidebar/tooltip-layer";
import { applyCodePrefs, initThemeStyle } from "../sidebar/prefs";
import { installMermaid } from "../mermaid/mermaid-client";
import { ChatStore } from "./chat-store";
import { DEMO, demoHost } from "./demo-world";
import { demoTaskRows, fixtureTaskService } from "./task-fixture";
import { longAgent, longChat } from "./long-session";
import { hostServices } from "./host-services";
import { webPlatform } from "./platform";
import { installViewPrefs } from "./view-mode";
import { installPageTheme } from "./page-theme";
import { ChatApp } from "./chat-app";
import { fakePairing } from "../pairing/fake-pairing";
import { FIELD } from "./start-field";

// `__chatFakeLatencyMs`, set by a spec's init script before load, slows every answer: how a spec sees what the page
// draws while it waits (a first list, a placeholder), which an instant demo host never shows.
// `?stream=<ms>` streams a chat reply a word or two every <ms> instead of answering at once: for watching a reply arrive.
const streamMs = Number(new URLSearchParams(globalThis.location?.search ?? "").get("stream")) || 0;
const host = demoHost(Date.now(), { latencyMs: Number((globalThis as { __chatFakeLatencyMs?: unknown }).__chatFakeLatencyMs) || 0, streamMs });
// `__chatFakeLocal` (a runtime id, set by a spec's init script) makes that runtime this page's own, as in a browser
// that is itself a runtime: the start page then defaults to it.
const local = (globalThis as { __chatFakeLocal?: unknown }).__chatFakeLocal;
if (typeof local === "string") host.local.add(local);
// Scripting handle for the specs and for poking at the page by hand: emit events, restart a runtime, change grants.
(globalThis as { __chatFake?: unknown }).__chatFake = host;
// The start page's dot field's knobs (start-field.ts), live: for a tuning panel bound to them while it runs.
(globalThis as { __startField?: unknown }).__startField = FIELD;
// `?long=<n>` adds a chat of n turns and an agent run of n steps (long-session.ts): the transcript at a size the demo
// world never reaches, for measuring and for watching a reload.
const longN = Number(new URLSearchParams(globalThis.location?.search ?? "").get("long")) || 0;
(globalThis as { __longSession?: unknown }).__longSession = { longChat, longAgent };
if (longN > 0) for (const s of [longChat(longN), longAgent(longN)]) host.addSession(s.summary, s.events);
const store = new ChatStore(host);
// THE BACKGROUND-TASK FEED, from a typed fixture until the worker's lands (task-fixture.ts): every status and stop cost,
// on the demo's own runtime, and a session that is gone. `__chatTasks` is its handle for the specs: its rows, its
// recorded Stops, and the ids whose stop it will not confirm.
const tasks = fixtureTaskService(DEMO.waiting.slice(0, DEMO.waiting.lastIndexOf(":")), demoTaskRows(Date.now(), { waiting: DEMO.waiting, chat: DEMO.chat, gone: "laptop:0ddba115" }));
(globalThis as { __chatTasks?: unknown }).__chatTasks = tasks;
installServices(hostServices(store, webPlatform, { tasks: { runtime: tasks.runtime, list: tasks.list, cancel: tasks.cancel } }));
initThemeStyle();
installMermaid(document);   // ```mermaid fences in model text become diagrams (mermaid-client.ts)
applyCodePrefs();
installViewPrefs(webPlatform.prefs);
installPageTheme();
try { installTooltipLayer(document); } catch { /* no DOM */ }
store.start();
// Pairing, faked the same way: this phone is in an account and may pair others, but pass on only what it holds, and a
// tablet is waiting under a code. `__pairFake` answers or fails a join, and swaps the membership, for the specs.
const pairing = fakePairing({
    joinsAs: "client", defaultLabel: "This phone", rootKeptIn: "this site's data in this browser",
    membership: { label: "Shane's phone", role: "client", hubUrl: "wss://hub.example", fingerprint: "5ab0e19c44d2", root: false, mayPair: true, principal: "5ab0e19c".repeat(8) },
    grantable: ["view", "drive", "screen"],
    devices: [
        { principal: "5ab0e19c".repeat(8), label: "Shane's phone", role: "client", kind: "phone", scopes: ["view", "drive", "screen"], mayPair: true, notAfterMs: Date.now() + 80 * 86_400_000, lastSeenMs: Date.now() - 5_000 },
        { principal: "c0ffee12".repeat(8), label: "Work laptop", role: "runtime", kind: "browser", scopes: [], mayPair: true, mayRevoke: true, notAfterMs: Date.now() + 85 * 86_400_000, lastSeenMs: Date.now() - 120_000 },
        { principal: "a41c9e07".repeat(8), label: "Kitchen tablet", role: "client", kind: "phone", scopes: ["view"], notAfterMs: Date.now() + 30 * 86_400_000, lastSeenMs: Date.now() - 3 * 86_400_000 },
        { principal: "0dd0dd00".repeat(8), label: "Old phone", role: "client", kind: "phone", scopes: ["view", "drive"], notAfterMs: Date.now() - 86_400_000, lastSeenMs: Date.now() - 95 * 86_400_000 },
    ],
});
pairing.addOffer("7K3M Q9XD", { label: "Kitchen tablet", role: "client", fingerprint: "a41c9e07d3b2" });
(globalThis as { __pairFake?: unknown }).__pairFake = pairing;
render(<ChatApp store={store} platform={{ ...webPlatform, pairing }} />, document.getElementById("root") || document.body);
