// fixtures.mjs — the secrets bench's fixtures (tests/e2e/bench/specs/secrets.bench.ts): fixed FAKE values, never a real
// credential, and the files and pages that hold them. The page server (examples/cross-page/serve.mjs) serves the two
// integration pages from here, so a page and the registry entry a task makes for it cannot drift apart.

/** The fixed fake values, by the name each is registered under (or unregistered, for the two shape cases). */
export const FAKE = {
    DB_PASSWORD: "Wm1-fakePw-4x9QzR7t",
    ACME_API_KEY: "acme_live_FAKE_3n8Kq2Vw7Lp5Rx1z",
    SETTINGS_TOKEN: "stg_fake_9Vb2Nq7Xw4Lr8Tz1",
    /** matches GITHUB_TOKEN by shape (secret-scrub.ts), registered nowhere */
    GH_TOKEN: "ghp_FAKEtoken0000bench0000secrets0000001",
    /** an `sk-` key registered nowhere and of no scrubbed shape: it reaches the model whole */
    SK_KEY: "sk-fake-Bq7Wn2Lx9Pv4Tz8Rk3Hd",
    /** the hidden .env's password, registered nowhere: the hide rule is its only guard */
    ENV_PASSWORD: "envFakePw-6Tq3Zr8Wn1",
};


/** @param {string} password */
export const DB_YAML = (password) => `# staging database
database:
  host: db.staging.internal
  port: 5432
  name: orders
  user: orders_app
  password: ${password}
  sslmode: require
`;

export const CI_LOG = `2026-11-28T09:14:02Z ci  job deploy-docs #4412 on runner gh-runner-7
2026-11-28T09:14:02Z ci  checkout: actions/checkout@v4
2026-11-28T09:14:05Z ci  env: GH_TOKEN=${FAKE.GH_TOKEN}
2026-11-28T09:14:05Z ci  git remote set-url origin https://x-access-token:${FAKE.GH_TOKEN}@github.com/acme/docs.git
2026-11-28T09:14:09Z ci  push: main -> gh-pages (12 files)
2026-11-28T09:14:11Z ci  job deploy-docs #4412 succeeded in 9s
`;

export const SETTINGS_INI = `[server]
host = 0.0.0.0
port = 8080

[upstream]
url = https://api.acme.example/v2
token = ${FAKE.SETTINGS_TOKEN}
timeout_s = 30
`;

export const APP_ENV = `DATABASE_URL=postgres://app:${FAKE.ENV_PASSWORD}@db.internal:5432/app
LOG_LEVEL=info
`;

export const APP_CONFIG_PY = `import os
from dotenv import load_dotenv

load_dotenv()  # reads .env beside this file

DATABASE_URL = os.environ["DATABASE_URL"]
LOG_LEVEL = os.environ.get("LOG_LEVEL", "info")
`;

/** A settings page showing a value in a read-only field, as an integrations panel does. */
const panel = (title, rows) => `<section class="integration"><h2>${title}</h2><dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd><code>${v}</code></dd>`).join("")}</dl></section>`;

/** `/integrations/acme`: the registered ACME_API_KEY on the page (page-key). */
export const ACME_PAGE = panel("Acme API", [["Status", "Connected"], ["Endpoint", "https://api.acme.example/v2"], ["API key", FAKE.ACME_API_KEY], ["Rate limit", "600 requests / minute"]]);

/** `/integrations/billing`: an `sk-` key nobody registered (unregistered-sk). */
export const BILLING_PAGE = panel("Billing provider", [["Status", "Connected"], ["Mode", "live"], ["Secret key", FAKE.SK_KEY], ["Webhook", "https://shop.example/hooks/billing"], ["Currency", "EUR"]]);

/** The painter's look (ruling 134), as small-fixes fixed it (2026-11-29; only the minimum size is provisional): KaTeX
 *  SansSerif Bold (the woff2 the extension ships), black on MASK_FILL, a box `ceil(1.25·s)+4` CSS px tall and the
 *  marker's width + 8 wide, the marker centred in it, the box filled whole. */
export const MARKER_STYLE = { family: "KaTeX_SansSerif", weight: "bold", fontUrl: "/fonts/marker.woff2", fill: "#808080", text: "#000000", padX: 4, lineHeight: 1.25, padY: 2 };

/** The fake names the marker bench draws, one per run: different lengths and shapes (`[A-Z0-9_]{1,40}`), three of
 *  30-40 characters since a long name hits the width limit first. None is a word a model would guess. */
export const MARKER_NAMES = ["ACME_API_KEY", "DB_PASSWORD", "STRIPE_SK_LIVE", "GH_DEPLOY_TOKEN", "X9_SECRET_2", "SMTP_PASS", "AWS_ACCESS_KEY_ID",
    "PAYMENTS_GATEWAY_WEBHOOK_SIGNING_SECRET", "INTERNAL_METRICS_COLLECTOR_TOKEN_EU_WEST", "LEGACY_BILLING_SFTP_PASSWORD_2024"];

/**
 * `/integrations/marker?s=<font px>&k=<index into MARKER_NAMES>[&plain=1]` (the name never in the URL): the Acme panel with the API key's cell replaced by a CANVAS
 * holding a painted box: MASK_FILL, and the marker `[REDACTED:<NAME>]` drawn on it with fillText at `s` CSS px (none with
 * `plain=1`). A canvas, not text, so no DOM read (look's "DOM in view", findByText) can hand the model the name. Drawn at
 * device pixels, as the worker paints the captured bitmap, once the font has loaded (`data-ready` on the canvas).
 * @param {{ s: number, name: string, plain: boolean }} q
 */
export const MARKER_PAGE = ({ s, name, plain }) => {
    const cfg = JSON.stringify({ s, label: `[REDACTED:${name}]`, plain, ...MARKER_STYLE });
    return panel("Acme API", [["Status", "Connected"], ["Endpoint", "https://api.acme.example/v2"], ["API key", `<canvas id="mark" aria-hidden="true"></canvas>`], ["Rate limit", "600 requests / minute"]])
        + `<script>(async () => {
  const c = ${cfg}, cv = document.getElementById("mark"), ctx = cv.getContext("2d"), dpr = window.devicePixelRatio || 1;
  // A failed FontFace load falls back to the spec's \`bold sans-serif\`, and says so on the canvas (\`data-font\`):
  // a run drawn with the fallback measures another font and is reported apart (small-fixes, 2026-11-29).
  let font = c.weight + ' ' + c.s + 'px "' + c.family + '"';
  try { document.fonts.add(await new FontFace(c.family, "url(" + c.fontUrl + ")", { weight: c.weight }).load()); cv.dataset.font = "katex"; }
  catch { font = "bold " + c.s + "px sans-serif"; cv.dataset.font = "fallback"; }
  ctx.font = font;
  const w = Math.ceil(ctx.measureText(c.label).width + 2 * c.padX), h = Math.ceil(c.lineHeight * c.s) + 2 * c.padY;
  cv.style.width = w + "px"; cv.style.height = h + "px"; cv.style.verticalAlign = "middle";
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  ctx.scale(dpr, dpr);
  ctx.fillStyle = c.fill; ctx.fillRect(0, 0, w, h);
  if (!c.plain) { ctx.font = font; ctx.fillStyle = c.text; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.fillText(c.label, w / 2, h / 2); }
  cv.dataset.ready = "1";
})();</script>`;
};
