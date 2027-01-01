# Environment variables

Every knob is optional — chat-recall runs with sane defaults. This is the single
reference for the `CHAT_RECALL_*` variables, plus the server's auth and billing
ones (grep the source for the authoritative behavior; defaults below are current
at time of writing).

## Collector / sync (the `chat-recall` CLI + `chat-recall-watch` daemon)

| Variable | Default | What it does |
|---|---|---|
| `CHAT_RECALL_UPLOAD_TIMEOUT_MS` | `90000` | Per-request abort timeout for conversation uploads. |
| `CHAT_RECALL_FULL_BUILD_MAX_MB` | `24` | Transcripts larger than this aren't fully materialized on a FULL sync — only the newest tail ships (prevents OOM on huge sessions). The ceiling is now applied to the EXPORT size, before the container copy, so a huge session costs one read, not three copies. |
| `CHAT_RECALL_TOMBSTONES` | `report` | What the collector does with a session whose source is gone. After a complete walk it asks the backend of each ledger session that the walk did not visit whether the source exists. `report` logs the count and the first five ids and sends nothing. `act` sends the tombstones. `off` does nothing. A backend that is not available (a folder that is not mounted) never counts as a deletion, and a batch of more than 50 sessions that is also more than 5% of the ledger is not sent. A value that does not parse keeps `report`. See [SYNC.md](SYNC.md). |
| `CHAT_RECALL_APPEND_BATCH_MAX` | `10` | Appended sessions the collector names in one request. One request makes the server work on every session it names, so the count bounds the memory of that request. A value that is not a positive whole number keeps `10`. See [SYNC-INCREMENTAL.md](SYNC-INCREMENTAL.md). |
| `CHAT_RECALL_LEDGER_RECONCILE` | `act` | What the collector does with a ledger row whose session the server does not list. It compares the ledger with the server once a day, and at the first sync after a login. `act` clears at most 2,000 rows per run, newest session first, so the next walks send them. `report` logs the count and the first five ids and changes nothing. `off` does nothing. A value that does not parse keeps `act`. See [SYNC.md](SYNC.md). |
| `CHAT_RECALL_SYNC_WALK_MAX` | `2000` | Sessions one walk may push. A walk orders unacked sessions first, so a cap never starves the tail of the backlog. A value that does not parse falls back to the default, so it cannot disable the bound. See [SYNC.md](SYNC.md). |
| `CHAT_RECALL_WATCH_RSS_MAX_MB` | `896` | Absolute memory bound of the watch daemon, in MiB. A walk or a code pass that reaches it pauses and the next tick continues. The systemd unit throttles at `MemoryHigh=1G`. A value that does not parse falls back to the default. |
| `CHAT_RECALL_WATCH_GROWTH_MAX_MB` | `256` | Memory that one walk or one code pass may add above the size it started at, in MiB. Each pass builds at least one session or workspace before it can pause, so an idle daemon above the absolute bound of an earlier release still makes progress. A value that does not parse falls back to the default. |
| `CHAT_RECALL_SCAN_WORKER_HEAP_MB` | `128` | Heap ceiling of one scan worker, in MiB. A worker isolate keeps the pages it touched until it ends, so the pool retires a worker after its task and starts a fresh worker. A task that needs more than the ceiling dies on it, and the pool runs that task inline, so the total memory stays under the bound of the unit. |
| `CHAT_RECALL_SCAN_TASKS_PER_WORKER` | `1` | How many tasks one scan worker serves before it retires. `1` holds the least memory. A larger value trades memory for the time of a worker start. |
| `CHAT_RECALL_TAIL_APPEND` | on | Set `0` to disable incremental tail-append and force FULL syncs (emergency off-switch for the offset-continuity path). |
| `CHAT_RECALL_EXTERNAL_SCANNERS` | **off** | Set `1` to enable the external secret detectors (gitleaks/trufflehog). Off by default: they are third-party subprocesses that need pre-redaction text materialized on disk, and coverage would vary per device. Built-in regex redaction + findings and tenant rules run for everyone regardless. |
| `CHAT_RECALL_SCAN_SECRETS` | on | Set `0` to skip the external secret scanners even when they're enabled above (e.g. to keep a huge backfill fast). |
| `CHAT_RECALL_BATCHSCAN_MAX_MB` | `64` | Cap on pre-redaction text the external-detector batch scan keeps on disk at once. The batch dir is scanned and deleted each time it crosses this, bounding what a SIGKILL/OOM can strand in `/tmp`. |
| `CHAT_RECALL_INCLUDE_FUZZY` | off | Set `1` to keep low-precision detector findings (generic-api-key, URI, …) instead of dropping them. |
| `CHAT_RECALL_SYNC_TRACE` | off | Set `1` to print per-phase progress + heap/RSS to stderr — how walk OOMs get localized. |
| `CHAT_RECALL_REDACT_INDEX` | — | Index-time redaction toggle (sync-path redaction is always on regardless). |
| `CHAT_RECALL_AUTO_UPDATE` | on (self-host) | Controls the daemon's checksum-pinned same-origin self-update. |
| `CHAT_RECALL_WATCH_WINDOW_DAYS` | `14` | How recently a transcript must have been written for the daemon to put a file watcher on it. chokidar takes one watch descriptor per matched file, and a finished transcript never changes, so watching every session ever written cost 14,000 descriptors and 900 MB of heap on a machine with 13,929 of them. Sessions older than the window still sync — the 15-minute heartbeat does a full ledger walk — they just are not detected the instant they change. |
| `CHAT_RECALL_OIDC_ISSUER` | — | Fallback OIDC issuer for `chat-recall login` SSO when the server doesn't advertise one and `--issuer` isn't passed. |
| `CHAT_RECALL_SECRET_STORE` | auto | Where `chat-recall login` keeps the device token. `auto`: the OS keyring, else `~/.chat-recall/tokens/` (mode 0600). `sealkeep`: sealkeep first, then the keyring, then the file; each process that needs the token starts again under `sealkeep run`, which takes about a second. `file`: the file only, for a container, a CI job or a test. |
| `CHAT_RECALL_MCP_REGISTRATION` | auto | Set `own` to stop `chat-recall login` and `init` from running the AI tools' own programs (`claude mcp add` and the like). `init` still writes its own entries. |

### Auto code-intelligence (collector)

| Variable | Default | What it does |
|---|---|---|
| `CHAT_RECALL_CODE_INDEX` | on | Set `0` to disable automatic codeindex discovery/indexing. |
| `CHAT_RECALL_CODE_INDEX_MINUTES` | `180` | How often the code-index pass runs, and how long a repository waits after its index failed. |
| `CHAT_RECALL_CODE_INDEX_HEAP_MB` | `512` | Heap ceiling of the child process that indexes one repository, in MiB. A value that does not parse falls back to the default. See [SYNC-INCREMENTAL.md](SYNC-INCREMENTAL.md#the-code-index-runs-in-a-child-process). |
| `CHAT_RECALL_CODE_INDEX_MAX` | `50` | Max workspaces indexed per pass. |
| `CHAT_RECALL_CODE_INDEX_DAYS` | `120` | Recent-activity window for discovering workspaces. |
| `CHAT_RECALL_WITH_CODEINDEX` | — | Force-download the codeindex companion during `init`. |

## Path overrides

Point the collector at non-standard tool locations (useful for fixtures/tests):

| Variable | Overrides |
|---|---|
| `CHAT_RECALL_CLAUDE_HOME` | `~/.claude` |
| `CHAT_RECALL_CODEX_HOME` | `~/.codex` |
| `CHAT_RECALL_AGY_HOME` | the agy tool home |
| `CHAT_RECALL_CURSOR_HOME` | `~/.cursor` (the `cursor-agent` CLI store) |
| `CHAT_RECALL_CURSOR_IDE_HOME` | `~/.config/Cursor` (the DESKTOP app — note the capital C; `~/.config/cursor` is the CLI's auth dir) |
| `CHAT_RECALL_HERMES_HOME` | `~/.hermes`, or `%LOCALAPPDATA%\hermes` on Windows; `HERMES_HOME` when it is set. Named profiles in its `profiles/` folder are read too. |
| `CHAT_RECALL_PI_HOME` | `~/.pi/agent` (Pi's agent dir); `PI_CODING_AGENT_DIR` when it is set. |
| `CHAT_RECALL_PI_SESSION_DIR` | `<agent dir>/sessions`, unless `PI_CODING_AGENT_SESSION_DIR` or an absolute `sessionDir` in `<agent dir>/settings.json` names another folder. |
| `CHAT_RECALL_OPENCODE_DB` | `~/.local/share/opencode/opencode.db` (full file path) |
| `CHAT_RECALL_DATA_DIR` | `~/.chat-recall` (ledger, shadow archive, credentials) |

## Server / storage (self-host)

Set on the **server** container, not the CLI. See the quick-start header of
`docker-compose.yml` for the canonical set.

| Variable | What it does |
|---|---|
| `CHAT_RECALL_STORAGE` | `postgres` (product) — required; the server fails closed rather than guessing a backend. (`sqlite` exists for unit tests only, not a user-facing mode.) |
| `CHAT_RECALL_DATABASE_URL` / `..._URL_RO` | Postgres connection string(s) for bring-your-own-Postgres. |
| `CHAT_RECALL_DDL_DATABASE_URL` | The address that reaches Postgres directly, with no transaction pooler. The schema step at the start, the index builds and the lock of the repair pass use it, and so do the locks of the summary workers when `REDIS_URL` is not set. `MIGRATE_DATABASE_URL` and then `DATABASE_URL_DIRECT` count when it is unset. With none of them, the normal address. |
| `REDIS_URL` | A Redis or a Dragonfly that all replicas share. It holds the rate limits, the limits of the sign-in routes, the summary leases and the vectors of recent searches. Unset is correct for one replica: the process holds the limits and the vectors, and the summary leases are locks of Postgres. With two or more replicas and no `REDIS_URL`, each replica permits the full limit. |
| `NATS_URL` | The NATS server that takes the events of the collectors, on the subjects `events.chat-recall.<kind>`. A JetStream stream must take `events.>`, and a consumer must write its events to ClickHouse. Set it together with `CLICKHOUSE_URL`. Unset means that the device page shows only the last state of each device. |
| `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`, `CLICKHOUSE_DATABASE` | The HTTP address and the login of the ClickHouse that holds the table `events`. The device page and `/metrics` count the events there. |
| `RATE_LIMIT_STORE` | `shared` (default) uses `REDIS_URL`, or the process when it is unset. `memory` always uses the process. `off` stops the limits. |
| `OIDC_ISSUER` | The server's OIDC issuer — advertised to CLIs via `/api/capabilities` for SSO login. |
| `ADMIN_KEY`, `AUTH_PROVIDER` | Admin key and auth mode (`none` for a single-tenant local box). The key also opens `GET /health` `build` (the revision stamp of the running image) and the operator account route below. |
| `DEMO_EMAIL` | The address of the read-only demo account. Unset means the demo is off: `GET /demo` answers `404`, and the write guard does nothing. When it is set, `GET /demo` starts a 2-hour session for that account and answers `302` to `/?view=home`. That session may read, may search and may sign out. Every other write answers `403` with `{"demo":true}`. |
| `DEMO_TENANT` | The workspace that the demo account shows. Set it when that account is a member of more than one. |
| `SECRET_RESCAN` | `0` disables the daily re-scan of ALREADY-STORED (redacted) text with today's rules. That pass is the only thing that can notice a secret a client's redactor missed — it is in the DB in cleartext at that point — so leave it on unless you have a reason. |
| `SECRET_RESCAN_LIMIT` | Sessions per re-scan run (default `2000`, freshest first). |
| `SECRET_RESCAN_EXCLUDE_TENANTS` | Comma-separated tenants to skip (default `synccheck`). |
| `CHAT_RECALL_INGEST_MAX_BODY_BYTES` | Largest decompressed body the append route accepts, in bytes (default `16 * 1024 * 1024`). A larger body gets `413` with `{"code":"body_too_large"}`. |
| `CHAT_RECALL_INGEST_MAX_CONVERSATIONS` | Sessions one `POST /api/sync` may name (default `100`). A larger request gets `413` with `{"code":"too_many_conversations"}` and nothing is written. |
| `CHAT_RECALL_TOMBSTONE_MAX_SHARE` | Largest share of a tenant's stored sessions that one tombstone batch may hold (default `0.05`). A batch of more than 50 sessions above the share gets `409` with `{"code":"tombstone_batch_too_large"}` and nothing is deleted. A value that is not a number from 0 to 1 keeps the default. See [SYNC.md](SYNC.md). |
| `CHAT_RECALL_INGEST_MAX_INFLIGHT` | Appends one pod may hold at the same time (default `2`). When the count is reached the route answers `429` with `Retry-After: 2`. |
| `CHAT_RECALL_INGEST_MAX_INFLIGHT_BYTES` | Total body bytes one pod may hold at the same time (default `8 * 1024 * 1024`). One body larger than this budget runs alone, so two large bodies never overlap. |
| `RAW_ARCHIVE_S3_BUCKET` | Keeps the gzipped session archive in an S3-compatible bucket instead of the `raw_sessions.gz` column. Unset (the default) stores it in Postgres, which is what a self-host with no bucket does. On the hosted database that column was 1232 MB of 3564 MB, all of it TOAST, and only one read path touches it. |
| `RAW_ARCHIVE_S3_ENDPOINT` | S3 endpoint, e.g. `https://s3.example.com`. Required with the bucket. |
| `RAW_ARCHIVE_S3_ACCESS_KEY_ID` / `..._SECRET_ACCESS_KEY` | Credentials. Give them an identity scoped to this bucket: object storage has no row-level security, so the only thing keeping one tenant's archive from another is that the key is reachable only through a `raw_sessions` row, which is behind the tenant and author policies. |
| `RAW_ARCHIVE_S3_REGION` | Region for the signature (default `us-east-1`). |

Existing archives keep working when the bucket is turned on: a row with bytes in
`gz` and no key is read from the column, and one with a key is read from the
bucket, so both shapes coexist. Move them with
`npx tsx scripts/backfill-raw-to-object-store.ts`, which is safe to stop and
re-run and verifies every object before clearing a row.

The same bucket holds cached conversation bodies (`content_cache`), which were
about 1 GB of a 3 GB hosted database. With a bucket configured, a new body is a
gzipped object and the row keeps the key, its digest and its size; rows written
before, and every row on a deployment with no bucket, keep the body in
`content_json`, and the read path accepts both shapes. Move existing bodies with
`npx tsx scripts/backfill-content-to-object-store.ts` (same flags and the same
verify-before-clearing rule). A sync commits a body up to 4 MB in the column first and
moves it to the bucket after its answer. When the bucket does not answer, the body stays
in the column, and a job of the worker moves it later (every 10 minutes).

Other server-internal flags (`CHAT_RECALL_EDITION`, `_ROLE`, `_SERVER_MODE`,
`_TENANT`, `_FEATURE_*`, `_VECTOR_PARTITIONS`, `_TELEMETRY`) tune SaaS/edition
behavior; consult the server source before setting them.

## Metrics (`/metrics`)

| Variable | Default | What it does |
|---|---|---|
| `METRICS_TOKEN` | unset | Bearer token for `GET /metrics` (and `/metrics/rl-cost`). Unset exposes the endpoint to anyone who can reach the port; set it in any deployment a stranger can reach. |
| `REPORT_TOKEN` | unset | Bearer token of 32 characters or more for `GET /api/report/v1/<question>`: the accounts, the messages and the collector events of all workspaces, for the dashboard of the operator. Unset, each route answers 404. |
| `REQUEST_COST_SAMPLE_RATE` | `1` | The part of the requests, from 0 to 1, that `GET /metrics/rl-cost` and the `chatrecall_request_cost_*` histograms count. `/metrics/rl-cost` reads the newest 20,000 samples of the replica that answers, and `since` is the time of the oldest one. Prometheus holds the history of all replicas. |
| `DASHBOARD_REFRESH_MS` | `60000` | How often the background refresher recomputes the per-tenant capacity counts (sessions, chunks, raw sessions, secret findings) and fleet health. A scrape serves the last snapshot and runs no COUNT, so this is the ONLY place those counts run — lower it and every API pod runs one count pass per tenant at that rate, over the read pool. Minimum 5000. |
| `BACKLOG_REFRESH_MS` | `120000` | How often the pending-vector and pending-summary backlog counts are recomputed for the scraper. A scrape serves the last value. Minimum 5000. |
| `PENDING_VECTORS_CAP` | `20000` | Per-tenant ceiling on the pending-vector count. The count stops at this many index entries, so the backlog check stays timed and bounded however large the queue grows; the gauge is exact below the ceiling and the `chatrecall_pending_vectors_capped` gauge reads 1 when it hit it. Minimum 100. |

## Billing (Stripe)

Set on the **server**. Billing is entirely optional: with `STRIPE_SECRET_KEY`
absent the server boots with billing off, and a self-host box never needs any of
these. Stripe owns the amounts — the server reads prices back from Stripe, so a
price change in the dashboard needs no deploy.

Required to sell anything:

| Variable | What it does |
|---|---|
| `STRIPE_SECRET_KEY` | Secret API key (`sk_live_…` / `sk_test_…`). Its presence is what turns billing on. |
| `STRIPE_WEBHOOK_SECRET` | Endpoint signing secret (`whsec_…`). The webhook verifies over the raw bytes; without this it rejects every event. |
| `BILLING_PLANS` | JSON array of the plans this deployment sells: `[{"key":"solo-monthly","label":"Solo","priceId":"price_…","seats":"fixed"}]`. `seats` is `fixed` (quantity 1) or `per_seat` (with optional `minSeats`/`maxSeats`). A plan with `contact` and no `priceId` is contact-only: checkout refuses it and returns the address. Malformed JSON degrades to the legacy single plan below — it never crashes the server. |
| `STRIPE_PRICE_ID` | The pre-catalogue single plan. Used only when `BILLING_PLANS` is unset or unparsable. Keep it for an existing one-plan deployment; prefer `BILLING_PLANS` for anything new. |

Redirects. Set `PUBLIC_URL` and the three below are derived from it; set one
explicitly to send a return somewhere else:

| Variable | What it does |
|---|---|
| `STRIPE_SUCCESS_URL` | Where checkout returns after a successful subscribe. |
| `STRIPE_CANCEL_URL` | Where checkout returns when the buyer backs out. |
| `STRIPE_PORTAL_RETURN_URL` | Where the customer portal returns. |

Optional:

| Variable | Default | What it does |
|---|---|---|
| `STRIPE_PRODUCT_TAG` | `chat-recall` | Which product this deployment sells. **Set it if one Stripe account sells more than one product.** Stripe fans an event out to every endpoint subscribed to that event type — it does not route by product — so another product's `customer.subscription.updated` arrives here too. The tag is stamped on every checkout and checked on every event, so buying product B cannot grant a paid entitlement here. |
| `STRIPE_AUTOMATIC_TAX` | **off** | Set `1` to let Stripe Tax calculate VAT/sales tax at checkout and collect the buyer's VAT id. **Warning: enable this only after Stripe Tax settings report `status: active` and every live price carries a tax behavior.** `automatic_tax` needs a tax behavior on each line, so turning it on too early fails every checkout on the account — a revenue outage, not a degraded experience. VAT id collection is part of the same switch on purpose: tax calculation without it charges consumer VAT on B2B sales that should have been reverse-charged. |
| `STRIPE_TRIAL_DAYS` | `7` | Length of the no-card trial. |
