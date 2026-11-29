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
